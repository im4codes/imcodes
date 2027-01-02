import {
  MACHINE_CONTROL_MODES,
  MACHINE_KVM_FEATURES,
  type MachineControlMode,
  type MachineKvmFeature,
} from '../../shared/controlled-node-capabilities.js';
import { parseMcpAskUserInput } from '../../shared/ask-question-normalize.js';
import { isIncognitoSessionName } from '../../shared/session-incognito-context.js';
import { isKnownTestSessionLike } from '../../shared/test-session-guard.js';
import { isMemoryScope, isSharedProjectionScope, MEMORY_RETIREMENT_ALLOW, MEMORY_RETIREMENT_ALREADY_DELETED } from '../../shared/memory-scope.js';
import { SHARED_MACHINE_AUTHORITY_HEADER } from '../../shared/shared-machine-authority.js';
import { SESSION_INCOGNITO_MEMORY_DISABLED } from '../../shared/session-incognito-types.js';
import { TASK_PAIR_DECISION_LIMITS, validateTaskPairDecisionDetails, type TaskPairDecisionDetails } from '../../shared/task-pair-decision.js';
import { splitCliArgs } from '../cli/cloud-docs.js';
import { SEARCH_MEMORY_SOURCE_LIST } from '../../shared/knowledge-mounts.js';
import type { CloudDocsToolDeps } from './cloud-docs-mcp-deps.js';
import {
  PORT_FORWARD_LIMITS,
  PORT_FORWARD_TRANSPORTS,
  PORT_FORWARD_TRANSPORT_PREFS,
  validatePortForwardHost,
  validatePortForwardNodeRef,
  validatePortForwardPort,
  validatePortForwardTransportPref,
  validatePortForwardTtlSeconds,
  type PortForwardTransportPref,
  type PortForwardTunnelSummary,
} from '../../shared/port-forward.js';
import { readSessionTextMessages, readSessionSummaries, readSessionToolEvents, resolveHistorySession, canReadSessionHistory } from './session-history.js';
import { SESSION_TEXT_HISTORY_DEFAULT_LIMIT, SESSION_TEXT_HISTORY_MAX_LIMIT, SESSION_HISTORY_KINDS } from '../../shared/session-history.js';
import { pausePair, resumePair, initialPairWait, validatePairDependencies } from './task-pairs/suspension.js';
import {
  appendPreferenceToProjectIdentity,
  ensureLegacyPreferencesMigratedInBackground,
} from './preference-identity-bridge.js';
import { validateExplicitBaseCommit } from './task-pairs/dependency-base.js';
import {
  TASK_PAIR_AUTO_RESUME_SECONDS_DEFAULT,
  TASK_PAIR_MAX_AUTO_RESUME_SECONDS,
  TASK_PAIR_MAX_DEPENDENCIES,
  TASK_PAIR_PAUSE_MODES,
  taskPairHoldsExecutionSlot,
} from '../../shared/task-pair-suspension.js';
import { TASK_PAIR_TITLE_ACCESS_MAX_USERS, TASK_PAIR_TITLE_ACCESS_MAX_USER_CHARS, type TaskPairTitleTurn } from '../../shared/task-pair-title-access.js';
import {
  ENTERPRISE_DELEGATION_ATTR_DISPATCH_ID,
  ENTERPRISE_DELEGATION_ATTR_SOURCE,
  ENTERPRISE_DELEGATION_TRUSTED_SOURCE,
  buildEnterpriseDelegationIdempotencyKey,
  isReservedEnterpriseDelegationKey,
} from '../../shared/enterprise-delegation.js';
import { installMcpErrorResultBoundary } from './mcp-error-result-boundary.js';
import { withPairsLegacyTools } from './task-pairs/legacy-tools.js';
import { SEND_COMMAND_FIELD } from '../../shared/send-command-mode.js';
import { CROSS_PROJECT_FORCE_DESCRIPTION, CROSS_PROJECT_FORCE_FIELD } from '../../shared/cross-project-send.js';
import {
  COLLAB_ATTACHMENT_RELAY_LIMITS,
  COLLAB_ERRORS,
  COLLAB_LIMITS,
  COLLAB_SEND_OUTCOMES,
  buildCollabServerQuotaSummary,
  collabUtf8ByteLength,
  extractProjectBasename,
  isValidCollabHistoryKind,
  type CollabQuotaObservationInput,
  type CollabSelfServerSummary,
  type CollabServerQuotaSummary,
  type CollabTargetServer,
} from '../../shared/cross-server-collab.js';
import { loadDaemonCredential } from './machine-mcp-deps.js';
import type { sendFileToMachine as clientSendFileToMachine } from './machine-file-client.js';
import {
  buildLocalMessageWithFiles,
  createConcurrencyLimiter,
  hasPotentialLocalAttachmentRefs,
  relayCollabSendAttachments,
} from './collab-attachment-relay.js';
import {
  CollabClientError,
  collabCreateSession as clientCollabCreateSession,
  collabGetSessionHistory as clientCollabGetSessionHistory,
  collabGetTask as clientCollabGetTask,
  collabListTargets as clientCollabListTargets,
  collabListTasks as clientCollabListTasks,
  collabRenameSession as clientCollabRenameSession,
  collabSendMessage as clientCollabSendMessage,
  type CollabClientDeps,
  type CollabListTargetsResponse,
} from './collab-client.js';
import {
  QUICK_COLLAB_ERRORS,
  QUICK_COLLAB_LIMITS,
} from '../../shared/quick-collab-agents.js';
import { validateQuickCollabAddApprovalReason } from '../../shared/quick-collab-approvals.js';
import {
  QuickCollabClientError,
  quickCollabMcpList as clientQuickCollabList,
  quickCollabMcpAdd as clientQuickCollabAdd,
  quickCollabMcpRemove as clientQuickCollabRemove,
  quickCollabMcpSend as clientQuickCollabSend,
  type QuickCollabDaemonDeps,
} from './quick-collab.js';
import {
  ADVISORY_COUNCIL_ACTIONS,
  ADVISORY_COUNCIL_ANCHOR_MAX_CHARS,
  ADVISORY_COUNCIL_INDIVIDUAL_IDENTITY_MAX_CHARS,
  ADVISORY_COUNCIL_SHARED_IDENTITY_MAX_CHARS,
  ADVISORY_COUNCIL_MAX_ADVISORS,
  ADVISORY_COUNCIL_MAX_TIMEOUT_SEC,
  ADVISORY_COUNCIL_MIN_TIMEOUT_SEC,
  ADVISORY_COUNCIL_REVIEW_KINDS,
  ADVISORY_COUNCIL_SUMMARY_MAX_CHARS,
  ADVISORY_DRIFT_WATCHDOG_MODE_LIST,
  type AdvisoryCouncilReviewKind,
} from '../../shared/advisory-council.js';
import { mapAdvisoryCouncilErrorReason, normalizeAdvisoryCouncilMcpInput } from './advisory-council-mcp.js';
import type { AdvisoryCouncilManageInput, AdvisoryCouncilManageResult } from './advisory-council-provision.js';
import {
  QUICK_COLLAB_VOTE_ACTIONS,
  QUICK_COLLAB_VOTE_ERRORS,
  QUICK_COLLAB_VOTE_LIMITS,
  QUICK_COLLAB_VOTE_VISIBILITIES,
  type QuickCollabVoteVisibility,
} from '../../shared/quick-collab-votes.js';
import { executeQuickCollabVoteMcp } from './quick-collab-vote-mcp.js';
import {
  SESSION_CREATE_ERROR,
  SESSION_CREATE_KINDS,
  SESSION_LABEL_MAX_CHARS,
  SESSION_RENAME_ERROR,
  normalizeSessionLabelInput,
  type SessionCreateRequest,
  type SessionCreateResult,
  type SessionRenameRequest,
  type SessionRenameResult,
} from '../../shared/session-mcp-control.js';
import {
  SESSION_PIN_ERROR,
  isSubSessionPinned,
  normalizeSubSessionPinInput,
  type SubSessionPinInput,
  type SubSessionPinResponse,
} from '../../shared/subsession-pin.js';
import { isSessionAgentType } from '../../shared/agent-types.js';
import { isSubSessionName } from '../../shared/session-scope.js';
import { emitTaskPairDaemonEvent, taskPairService } from './task-pairs/service.js';
import { refreshPairIdentityForParticipants } from './task-pairs/pair-identity-refresh.js';
import { isPairsEngineProject, isTaskPairsAvailable, projectBrainSession, projectOfSession, resolveTaskPairMaxConcurrency, taskPairSupervisionStatus } from './task-pairs/engine.js';
import { taskPairAutomation } from './task-pairs/scheduler.js';
import { brainHasConfiguredPools, describeExecutionSelection, isSessionBusy } from './task-pairs/pool.js';
import { getCachedNonDeveloperMode } from './supervisor-defaults-cache.js';
import {
  getDaemonSharedHostConfirmedState,
  resolveBoundHostIdentityRestricted,
} from './cli-control-state.js';
import { computeExecutionPoolRecommendations, PAIR_CREATE_EXECUTION_POOL_RECOMMENDATION_GUIDANCE } from './execution-pool-mcp-tools.js';
import { loadModelTierKnowledge } from './model-tier-knowledge.js';
import { probeExecutionPoolSdks } from './sdk-execution-pool-probe.js';
import type { ExecutionPoolRecommendationPreset, LearnedModelTierRecord } from '../../shared/supervision-execution-pool.js';
import { discardCreatedPairSessions, ensurePairSessions, type PairSessionCreateSpec } from './task-pairs/session-creation.js';
import { defaultHasBoundRuntime, pairSessionNotLiveReason } from './supervision-auto-provision.js';
import { runExclusive } from '../util/keyed-mutex.js';
import logger from '../util/logger.js';
import { randomUUID } from 'node:crypto';
import { hasAuditedPairChecklistItem, parseTaskPairChecklist, taskPairChecklistCounts, updateTaskPairChecklist } from '../../shared/task-pair-checklist.js';
import { isTerminalTaskPairStatus, projectTaskPairLastVerdict, TASK_PAIR_CREATE_REQUIRED_MESSAGE, TASK_PAIR_MANUAL_MODE_NOTE, TASK_PAIR_MCP_DELIVERY_EVENT, TASK_PAIR_MCP_DISPATCH_EVENT, TASK_PAIR_NO_AUDITOR, TASK_PAIR_PARTICIPANT_STATUSES, TASK_PAIR_RESOURCE_CLAIM_ACTIONS, TASK_PAIR_RESOURCE_DEFAULT_TTL_MS, TASK_PAIR_RESOURCE_MAX_TTL_MS, TASK_PAIR_RESOURCE_MIN_TTL_MS, TASK_PAIR_RESOURCE_MODES, TASK_PAIR_WORKSPACE_NONE, TASK_PAIR_WORKSPACE_REQUESTS, isTaskPairWorkspaceRequest, taskPairDeliveryRound, taskPairRoleOf, type TaskPairWorkspaceRequest } from '../../shared/task-pair.js';
import { TASK_PAIR_WORKSPACE_PICK_GUIDANCE, taskPairWorkspaceCreateNote } from '../../shared/task-pair-workspace.js';
import { Cron } from 'croner';
import { z } from 'zod';
import {
  checkAgentShortIntervalJustification,
  sampleCronOccurrences,
  validateCronScheduleWithSampler,
} from '../../shared/cron-interval.js';
import type { CapabilityMcpToolDeps } from './capability-mcp-tools.js';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import type { CallToolResult, ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import {
  MEMORY_FEATURE_FLAGS,
  MEMORY_FEATURE_FLAGS_BY_NAME,
  memoryFeatureFlagEnvKey,
  resolveEffectiveMemoryFeatureFlags,
  type MemoryFeatureFlag,
  type MemoryFeatureFlagValues,
} from '../../shared/feature-flags.js';
import {
  MEMORY_MCP_DISABLED_FLAGS,
  MEMORY_MCP_TOOL_CONTRACTS,
  MEMORY_MCP_TOOL_NAME_LIST,
  MEMORY_MCP_PAIR_CLOSE_ACTIONS,
  RETIRED_SUPERVISION_MCP_TOOL_NAMES,
  MEMORY_MCP_TOOL_NAMES,
  buildMcpDisabledResult,
  buildMcpErrorResult,
  MEMORY_MCP_CAPS,
  MEMORY_MCP_SEND_DELIVERY_MODES,
  pickAllowedMcpArgs,
  advertisedMcpToolNames,
  type MemoryMcpSendDeliveryMode,
  type MemoryMcpToolName,
} from '../../shared/memory-mcp-contracts.js';
import { isMcpRateLimitError, MCP_ERROR_REASONS, type MCPErrorReason } from '../../shared/memory-mcp-errors.js';
import {
  NODE_ROLE,
  ENROLLMENT_OSES,
  REMOTE_EXEC_OUTCOMES,
  REMOTE_EXEC_MIN_TIMEOUT_MS,
  REMOTE_EXEC_SHELLS,
  REMOTE_EXEC_MAX_COMMAND_BYTES,
  REMOTE_EXEC_MAX_OUTPUT_BYTES,
  REMOTE_EXEC_MAX_ERROR_BYTES,
  REMOTE_EXEC_MAX_TIMEOUT_MS,
  REMOTE_EXEC_WORKLOAD_STATES,
  MACHINE_LIST_MAX_ITEMS,
  MACHINE_EXTERNAL_MCP_GROUP_MAX_ID_LENGTH,
  MACHINE_EXTERNAL_MCP_GROUP_MAX_ITEMS,
  MACHINE_EXTERNAL_MCP_GROUP_MAX_SUMMARY_LENGTH,
  resolveMachineListMaxItems,
  isValidExecWorkloadTarget,
  type ExecWorkloadSummary,
  type MachineExternalMcpGroupSummary,
  defaultRemoteExecShellForOs,
  utf8ByteLength,
  type NodeRole,
  type EnrollmentOs,
  type RemoteExecShell,
  type RemoteExecOutcome,
  type RemoteExecOutputChunk,
} from '../../shared/remote-exec.js';
import {
  COMPUTER_USE_DOC_TOPICS,
  COMPUTER_USE_TOOLS,
  COMPUTER_USE_UNLOCK_SCREEN_TOOL,
  COMPUTER_USE_OUTCOMES,
  COMPUTER_USE_MIN_TIMEOUT_MS,
  COMPUTER_USE_MULTI_MACHINE_DEFAULT_CONCURRENCY,
  COMPUTER_USE_MULTI_MACHINE_MAX_CONCURRENCY,
  COMPUTER_USE_MULTI_MACHINE_MAX_TARGETS,
  COMPUTER_USE_SHELL_SESSION1_MAX_TIMEOUT_MS,
  COMPUTER_USE_MAX_ARGUMENT_BYTES,
  COMPUTER_USE_MAX_TEXT_BYTES,
  COMPUTER_USE_MAX_IMAGE_BASE64_BYTES,
  COMPUTER_USE_MAX_ERROR_BYTES,
  COMPUTER_USE_IMAGE_MIME_TYPES,
  UI_TREE_BLOCKLIST_ACTION_LIST,
  applyUiTreeBlocklistMutation,
  computerUseDocs,
  computerUseMaxTimeoutMs,
  isUiTreeBatchPreflightCandidate,
  validateComputerUseArguments,
  type ComputerUseDocTopic,
  type ComputerUseToolName,
  type ComputerUseOutcome,
  type ComputerUseResult,
  type UiTreeBlocklistAction,
} from '../../shared/computer-use.js';
import { FILE_TRANSFER_LIMITS, FILE_TRANSFER_PATH_MAX_BYTES } from '../../shared/transport/file-transfer.js';
import { MACHINE_FILE_TRANSFER_TRANSPORT, type MachineFileTransferTransport } from '../../shared/machine-direct-file-transfer.js';
import { isLocalComputerUseAlias, isValidMachineTarget, LOCAL_COMPUTER_USE_TARGETS, MACHINE_DISPLAY_NAME_MAX, normalizeMachineDisplayName, normalizeMachineTarget } from '../../shared/machine-reference.js';
import { normalizeServerRemarkInput, SERVER_REMARK_MAX_CHARS } from '../../shared/server-remark.js';
import { isControlledNodeId } from '../../shared/controlled-node-identity.js';
import { MEMORY_PROJECT_SCOPE_REASON } from '../../shared/memory-project-scope.js';
import { sanitizeMcpErrorMessage } from '../../shared/mcp-error-sanitize.js';
import { resolveEffectiveProjectName, resolveRuntimeScope } from '../../shared/session-scope.js';
import { SESSION_CLOSE_REFUSAL, SESSION_CLOSE_STATUS, type SessionCloseRequest, type SessionCloseResult } from '../../shared/session-close.js';
import { isDiscoverableInterAgentSession } from '../../shared/session-scope.js';
import { isDelegationReplyCapableAgentType } from '../../shared/agent-delegation.js';
import { getSessionRuntimeType } from '../../shared/agent-types.js';
import { resolveEffectiveSessionModel } from '../../shared/session-model.js';
import { DAEMON_VERSION } from '../util/version.js';
import { resolvePeerAuditNormalizedModelId, resolvePeerAuditProviderFamily } from './peer-audit-candidates.js';
import { resolveAuthoritativeBrainIdentity } from './supervision-brain-authority.js';
import {
  MCP_FEATURE_FLAGS_BY_NAME,
  isMcpFeatureEnabled,
  type MCPFeatureFlagValues,
} from '../../shared/memory-mcp-feature-flags.js';
import { MEMORY_MCP_DEGRADED_REASON } from '../../shared/memory-ws.js';
import type { ContextNamespace, ProcessedContextProjection } from '../../shared/context-types.js';
import { LEGACY_DAEMON_LOCAL_USER_ID } from '../../shared/memory-namespace.js';
import {
  CRON_COMPLETION_POLICY,
  normalizeCronCompletionPolicy,
  validateCronScriptPreCheck,
  type CronAction,
  type CronCompletionPolicy,
  type CronScriptPreCheck,
  CRON_JOB_NAME_FIELD_DESC,
} from '../../shared/cron-types.js';
import { EXECUTION_CLONE_KIND, EXECUTION_CLONE_PARENT_STAGES, isExecutionCloneParentStage } from '../../shared/execution-clone.js';
import {
  PEER_AUDIT_REPLY_ERRORS,
  PEER_AUDIT_VALIDATION_KINDS,
  PEER_AUDIT_VALIDATION_OUTCOMES,
  validatePeerAuditPassEvidence,
  type PeerAuditReplyEnvelope,
} from '../../shared/peer-audit.js';
import {
  SUPERVISION_CI_SMOKE_STATUSES,
  SUPERVISION_TASK_AUDIT_POLICIES,
  SUPERVISION_TASK_CLASSIFICATIONS,
  SUPERVISION_TASK_FILE_OPERATIONS,
  SUPERVISION_TASK_LIFECYCLE_STATUSES,
  buildSupervisionBrainRevisionResetGuidance,
  isAuditableSupervisionTaskClassification,
  isSupervisionTaskAuditPolicy,
  supervisionTaskAuditPolicyFromSnapshot,
  type SupervisionTaskMetadata,
} from '../../shared/supervision-config.js';
import {
  SUPERVISION_EXECUTION_CONFIG_REQUIRED_FIELDS,
  SUPERVISION_EXECUTION_POOL_KINDS,
  normalizeSupervisionEconomyTaskPolicy,
  normalizeSupervisionExecutionConfig,
  type SupervisionExecutionPoolKind,
} from '../../shared/supervision-execution-pool.js';
import { supervisionIdentityMatches } from '../../shared/supervision-participant-authority.js';
import {
  AGENT_DELEGATION_PURPOSES,
  AGENT_DELEGATION_REPLY_ERRORS,
  AGENT_DELEGATION_REPLY_VERSION,
  decodeAgentDelegationReplyEnvelope,
  isAgentDelegationOpaqueId,
  type AgentDelegationAuditRequest,
  type AgentDelegationReplyEnvelope,
} from '../../shared/agent-delegation.js';
import type { CapabilityService } from '../../shared/capability-management.js';
import type { CapabilityRuntimeIdentity } from './capability-mcp-tools.js';
import { decodePeerAuditReplyCommandStructure } from './peer-audit-reply-ingress.js';
import { deriveMemoryToolCaller, type McpRuntimeCaller } from './memory-mcp-caller.js';
import { AMBIGUOUS_PARTICIPANT_ACTOR } from './sender-participant-turn.js';
import { memoryGetSources } from '../context/memory-read-tools.js';
import { getMemorySourcesOrchestrated, type GetSourcesOrchestratorResult, type OrchestratorDeps } from './memory-get-sources-orchestrator.js';
import { listMcpMemorySummaries, resolveMemoryMcpCredentials, searchMcpMemoryRecall, type MemoryMcpListProjectionClass, type MemoryMcpSearchHit, type MemoryMcpSearchOptions, type MemoryMcpSearchResult } from './memory-mcp-search.js';
import { projectionOwnerCache } from './memory-projection-owner-cache.js';
import {
  DaemonSharedMachineAuthorityError,
  readSharedMachineAuthorityInvalidationFromResponse,
  resolveDaemonServerAuthHeaders,
  resolveDaemonSharedMachineAuthority,
  withSharedMachineAuthorityRetry,
} from './shared-machine-authority.js';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import type { MemorySearchQuery } from '../context/memory-search.js';
import { saveObservation, savePreference } from '../context/memory-write-tools.js';
import { serializeContextNamespace } from '../context/context-keys.js';
import { publishRuntimeMemoryCacheInvalidation } from '../context/runtime-memory-cache-bus.js';
import { isMemoryInjectionEnabled, setMemoryInjectionEnabled } from '../context/memory-injection-toggle.js';
import { getMemoryFeatureConfigStoreDiagnostics, getPersistedMemoryFeatureFlagValues, getRuntimeMemoryFeatureFlagValues } from '../store/memory-feature-config-store.js';
import { getContextStoreClient } from '../store/context-store-worker-client.js';
import type { ContextNamespaceRow, ContextObservationRow } from '../store/context-store.js';
import { getSession, listSessions as listStoredSessions, loadStore, type SessionRecord } from '../store/session-store.js';
import { dispatchDestroyExecutionClone, dispatchSendMessage, dispatchSendStop, listSendTargets, resolveProjectAuthoritativeSupervisionSnapshot, type SendMessageAgentIdentity, type SendMessageCloneRequest, type SendToolDeps } from './send-tool.js';
import {
  getSupervisionTaskRegistry,
  type PersistedSupervisionTaskAssignmentIdentity,
  type SupervisionTaskRegistry,
} from './supervision-state-store.js';
import { autoStartAssignmentFromAck } from './assignment-auto-start.js';
import {
  SUPERVISION_ASSIGNMENT_START_EVIDENCE,
  SUPERVISION_ASSIGNMENT_START_HELD,
  describeAssignmentStartRefusal,
} from '../../shared/supervision-assignment-start.js';
import {
  inspectSupervisionAssignmentWorktree,
  resolveSupervisionAssignmentWorktree,
} from './supervision-worktree-inspector.js';
import {
  compareSupervisionIntegrationBundleFile,
  verifySupervisionIntegrationCommit,
} from './supervision-integration-bundle.js';
import {
  parseSupervisionIntegrationRemoteRef,
  validateSupervisionIntegrationEvidence,
  type SupervisionIntegrationObservationCause,
  type SupervisionIntegrationRemoteObservation,
} from '../../shared/supervision-integration-finalization.js';
import { advanceSupervisionTaskAfterFinish } from './supervision-convergence-wire.js';
import { cronMcpCreate, cronMcpCreateSelf, cronMcpDelete, cronMcpList, cronMcpPause, cronMcpResume, cronMcpUpdate, cronMcpUpdateSelf, type CronMcpClientOptions } from './cron-mcp-client.js';
import { resolveCronTargetForProject } from './cron-target-resolver.js';
import {
  registerMemoryShortRef,
  resolveMemoryShortRefCandidatesWithStore,
  resolveMemoryShortRefWithStore,
} from '../context/memory-short-ref.js';
import {
  MEMORY_MCP_DAEMON_TOOL_NAMES,
  type MemoryMcpDaemonToolName,
} from '../../shared/memory-mcp-daemon-rpc.js';

/** Upper bound on records expanded for one colliding handle. */
const AMBIGUOUS_REF_CANDIDATE_CAP = 4;
import { GitOriginRepositoryIdentityService } from '../agent/repository-identity-service.js';
import { ALIAS_MCP_TOOLS, toAliasMetadata, type AliasMcpToolName } from '../../shared/alias-types.js';
import { mapLegacySupervisionUpdate, mapLegacySupervisionFinish } from './supervision-compat-shims.js';
import { resolveSupervisionIntent } from './supervision-intent-ops.js';
import { supervisionCallerParticipates } from './supervision-mcp-tools.js';
import { getTaskPairStore } from './task-pairs/store.js';
import { captureTaskPairCallerAuthority } from './task-pairs/service.js';
import type { StoredTaskPair, TaskPairEventRecord } from './task-pairs/store.js';
import { compareQueuedTaskPairs, filterVisibleTaskPairFlags, isTaskPairWaitingForCapacity, type TaskPairState } from '../../shared/task-pair.js';
import { getCallbackTaskStore, type CallbackTaskStore } from './callback-task-store.js';
import {
  CALLBACK_MAX_METADATA_BYTES,
  CALLBACK_MAX_RELATED_TASK_ID_CHARS,
  CALLBACK_MAX_SOURCE_CHARS,
  CALLBACK_MAX_SUMMARY_CHARS,
  CALLBACK_UPDATE_STATUSES,
  isCallbackUpdateStatus,
  isValidCallbackId,
  normalizeCallbackSource,
  validateCallbackMetadata,
  type CallbackTaskRecord,
} from '../../shared/callback-types.js';
import {
  aliasMcpList,
  aliasMcpResolve,
  aliasMcpUpsert,
  aliasMcpDelete,
  type AliasMcpClientOptions,
} from './alias-mcp-client.js';
import {
  classifyAuthorityDenial,
  formatTurnAuthorityInvalidationMessage,
  MachineControlPlaneError,
} from './machine-exec-client.js';
import {
  SESSION_IDENTITY_SOURCE_FILE_MAX_BYTES,
  SESSION_IDENTITY_SOURCE_FILE_MAX_CHARS,
  SESSION_IDENTITY_SCOPE_LIST,
  SESSION_IDENTITY_SCOPES,
  isCanonicalProjectIdentityKey,
  isSessionIdentityScope,
  normalizeSessionIdentityContent,
  renderSessionIdentityProfiles,
  SESSION_IDENTITY_SCOPE_PARAM_DESCRIPTION,
  SESSION_IDENTITY_SET_ALL_PARAM_DESCRIPTION,
  SESSION_IDENTITY_SET_APPEND_DISABLED_MESSAGE,
  hasDisallowedSessionIdentityAppendArg,
  sessionIdentityContentError,
  sessionIdentityLocalProjectOverrideKey,
  sessionIdentityProjectKey,
  sessionIdentitySessionKey,
  sessionIdentityPairKey,
  upsertCollabTopologyBlock,
  type SessionIdentityScope,
} from '../../shared/session-identity.js';
import {
  clearSessionIdentityProfile,
  getEffectiveSessionIdentityProfiles,
  getSessionIdentityProfile,
  setSessionIdentityProfile,
  type SessionIdentityClientOptions,
} from './session-identity-mcp-client.js';
import {
  SESSION_IDENTITY_GUARD_ERROR,
  SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS,
  SESSION_IDENTITY_SET_MODES,
  isGuardedIdentityScope,
  validateSessionIdentityClearReview,
  type SessionIdentitySetMode,
} from '../../shared/session-identity-guard.js';
import { getLocalSessionIdentityProfile } from './session-identity-local-store.js';
import { defaultActivePairTaskIdForSession } from './session-identity-resolver.js';
import { taskPairFocusOf } from './task-pairs/focus.js';
import {
  VERIFICATION_MACHINE_KIND_LIST,
  VERIFICATION_MACHINE_KINDS,
  VERIFICATION_MACHINE_SCOPE_LIST,
  VERIFICATION_MACHINE_SCOPES,
  VERIFICATION_MACHINE_STATUSES,
  isVerificationMachineId,
  normalizeVerificationMachineAlias,
  normalizeVerificationMachineTarget,
  verificationMachineAliasError,
  verificationMachineTargetError,
  type VerificationMachineStatus,
} from '../../shared/verification-machine.js';
import {
  listVerificationMachineProfiles,
  recordVerificationMachineProfileStatus,
  removeVerificationMachineProfile,
  setVerificationMachineProfile,
  type VerificationMachineClientOptions,
} from './verification-machine-mcp-client.js';
import { execFileOffMain as execFileAsync } from '../util/exec-helper.js';

type ToolResult = Record<string, unknown>;

const recordOnlyPathArraySchema = z.unknown().optional().transform((value) => (
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : []
));

const recordOnlyManifestSchema = z.unknown().optional().transform((value) => (
  Array.isArray(value)
    ? value.flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const path = Reflect.get(item, 'path');
      const sha256 = Reflect.get(item, 'sha256');
      return typeof path === 'string' && typeof sha256 === 'string'
        ? [{ path, sha256 }]
        : [];
    })
    : []
));

const integrationPreflightSchema = z.object({
  assignmentId: z.string().min(1),
  revision: z.string().min(1),
  auditAttemptId: z.string().min(1),
  auditRevision: z.string().min(1),
  verdict: z.literal('PASS'),
  ownedFiles: recordOnlyPathArraySchema,
  integrationManifest: recordOnlyManifestSchema,
  integrationOwner: z.string().min(1),
  pushRemoteRef: z.string().min(1),
  stagedPaths: recordOnlyPathArraySchema,
  conflictedPaths: recordOnlyPathArraySchema,
  untrackedOtherOwnerPaths: recordOnlyPathArraySchema,
  externalRunId: z.string().min(1).optional(),
  externalHeadSha: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  externalTaskId: z.string().min(1).optional(),
  ciResult: z.enum(SUPERVISION_CI_SMOKE_STATUSES).optional(),
}).strict();

const integrationFinalizationSchema = integrationPreflightSchema.extend({
  preflightToken: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(),
  commitSha: z.string().regex(/^[0-9a-f]{40}$/),
  pushResult: z.enum(['pushed', 'already_present']),
  evidence: z.string().optional(),
}).strict();

const legacySupervisionFinishSchema = z.object({
  // `revision` is the caller's revision authority and is mandatory: a delayed
  // or retried predecessor FINISHED must be refused, never applied to R2.
  assignmentId: z.string(), revision: z.string().min(1), evidence: z.string().optional(),
}).strict();

export interface MemoryMcpToolContext {
  signal?: AbortSignal;
  onProgress?: (chunk: RemoteExecOutputChunk) => void | Promise<void>;
}
export type MemoryMcpToolHandler = (input?: unknown, context?: MemoryMcpToolContext) => Promise<ToolResult> | ToolResult;
type MemoryMcpSearch = (query: MemorySearchQuery) => Promise<MemoryMcpSearchResult> | MemoryMcpSearchResult;
type MemoryMcpListSummaries = (query: {
  namespace?: MemorySearchQuery['namespace'];
  currentEnterpriseId?: string;
  repo?: string;
  userId?: string;
  includeLegacyPersonalOwner?: boolean;
  projectionClass?: MemoryMcpListProjectionClass;
  limit?: number;
}) => Promise<MemoryMcpSearchResult> | MemoryMcpSearchResult;

const repositoryIdentityService = new GitOriginRepositoryIdentityService();

export interface MemoryMcpToolDeps {
  /**
   * Whether the CURRENT turn of the calling session was started by a shared-session participant (shared/participant-turn-tool-policy.ts
   * decides which tools such a turn may use). Absent when the session has no daemon turn context (tests, unscoped callers): no gate.
   * It must resolve true when the answer cannot be obtained -- an unknown turn is treated as a participant turn.
   */
  participantTurnRequired?: () => Promise<boolean>;
  /** Execution-pool-specific turn access (distinguishes verified participant device-local access from restricted/unverified turns). */
  executionPoolTurnAccess?: () => Promise<import('./execution-pool-mcp-tools.js').ExecutionPoolTurnAccess>;
  /** Legacy injection seam; Pair visibility no longer depends on separate title authority. */
  pairTitleTurn?: () => Promise<TaskPairTitleTurn>;
  /** Live human-user-triggered turn check forwarded to Recent Topics MCP tools. */
  recentTopicUserTriggeredTurn?: () => Promise<boolean | null> | boolean | null;
  /** MCP child only: hand legacy supervision tool calls to the daemon (pairs engine). */
  legacyToolForwarder?: import('./task-pairs/legacy-tools.js').TaskPairLegacyToolForwarder;
  /** Production stdio seam: execute execution_pool_get/set in the daemon process so pools update synchronously. */
  invokeDaemonExecutionPoolTool?: (
    name: import('../../shared/execution-pool-mcp.js').ExecutionPoolDaemonRpcToolName,
    input?: unknown,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  /** Production stdio seam: execute p2p_* in the daemon process where activeRuns & ServerLink live. */
  invokeDaemonP2pTool?: (
    name: import('../../shared/p2p-mcp-tools.js').P2pMcpToolName,
    input?: unknown,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  /**
   * Production stdio seam: execute memory-owning tools in the daemon process,
   * whose process-wide context-store and embedding workers are shared by all
   * sessions. When present, local MCP memory implementations are unreachable.
   */
  invokeDaemonMemoryTool?: (
    name: MemoryMcpDaemonToolName,
    input?: unknown,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  /** Registered-node AI-managed MCP/Skill service. Capability tools are absent when unavailable. */
  capabilityService?: CapabilityService;
  /** Override lightweight callback store (tests inject an isolated :memory: store). */
  callbackStore?: CallbackTaskStore;
  /** Caller context resolver used only when activating binding-scoped Skill instructions. */
  resolveCapabilityIdentity?: (caller: McpRuntimeCaller) => Promise<CapabilityRuntimeIdentity | null>;
  /** Installs a Skill into this machine's `~/.agents/skills`; tests replace it. */
  runAgentSkills?: CapabilityMcpToolDeps['runAgentSkills'];
  /** Lists installed MCP servers across agent configs on this machine. */
  listAgentMcp?: CapabilityMcpToolDeps['listAgentMcp'];
  /** Searches the official MCP Registry directly. */
  searchAgentMcpRegistry?: CapabilityMcpToolDeps['searchAgentMcpRegistry'];
  /** Adds/removes an MCP server in this machine's agent configs; tests replace it. */
  runAgentMcp?: CapabilityMcpToolDeps['runAgentMcp'];
  featureFlags?: MCPFeatureFlagValues;
  isMemoryFeatureEnabled?: (flag: MemoryFeatureFlag) => boolean;
  searchMemory?: MemoryMcpSearch;
  listMemorySummaries?: MemoryMcpListSummaries;
  /**
   * @deprecated kept for tests that want to short-circuit local lookups.
   * Production code uses the orchestrator which itself delegates to
   * `memoryGetSources` for the same-server path.
   */
  getMemorySources?: typeof memoryGetSources;
  /**
   * Orchestrator override. Tests inject a fake to exercise local-vs-remote
   * branching without going through the cache or HTTP. When absent, the
   * real `getMemorySourcesOrchestrated` is used.
   */
  getMemorySourcesOrchestrator?: (
    projectionId: string,
    caller: Parameters<typeof memoryGetSources>[1],
    deps?: OrchestratorDeps,
  ) => Promise<GetSourcesOrchestratorResult>;
  /** Deps forwarded to the orchestrator (fetchImpl, loadCredentials, cache). */
  orchestratorDeps?: OrchestratorDeps;
  saveObservation?: typeof saveObservation;
  savePreference?: typeof savePreference;
  importantMemoryClientOptions?: import('./important-memory-mcp.js').ImportantMemoryMcpClientOptions;
  getMemoryInjectionEnabled?: typeof isMemoryInjectionEnabled;
  setMemoryInjectionEnabled?: typeof setMemoryInjectionEnabled;
  identityClientOptions?: SessionIdentityClientOptions;
  getIdentityProfile?: typeof getSessionIdentityProfile;
  getEffectiveIdentityProfiles?: typeof getEffectiveSessionIdentityProfiles;
  setIdentityProfile?: typeof setSessionIdentityProfile;
  clearIdentityProfile?: typeof clearSessionIdentityProfile;
  listVerificationMachines?: typeof listVerificationMachineProfiles;
  setVerificationMachine?: typeof setVerificationMachineProfile;
  removeVerificationMachine?: typeof removeVerificationMachineProfile;
  recordVerificationMachineStatus?: typeof recordVerificationMachineProfileStatus;
  listVerificationAliases?: typeof aliasMcpList;
  verificationClientOptions?: VerificationMachineClientOptions;
  aliasClientOptions?: AliasMcpClientOptions;
  voiceHotwordsClientOptions?: import('./voice-hotwords-mcp-client.js').VoiceHotwordsMcpClientOptions;
  localPreviewBookmarksClientOptions?: import('./local-preview-bookmarks-mcp-tools.js').LocalPreviewBookmarksMcpClientOptions;
  miniAppsToolDeps?: import('./mini-apps/mcp-tools.js').MiniAppsMcpToolDeps;
  memorySearchOptions?: MemoryMcpSearchOptions;
  applyEffectiveIdentity?: (
    sessionName: string,
    prompt: string | undefined,
    options?: { refresh?: boolean },
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  /**
   * Daemon-owned exact-session restart. The stdio MCP child must delegate this
   * operation instead of trying to mutate the daemon's runtime maps itself.
   */
  restartSession?: (
    target: SessionRecord,
    options: { reset: boolean },
  ) => Promise<boolean> | boolean;
  restartSessionBatch?: (targets: Array<{ target: SessionRecord; reset: boolean; idempotencyKey?: string }>) => Promise<Record<string, unknown>> | Record<string, unknown>;
  /**
   * Daemon-owned close of one exact sub-session. The daemon enforces who may close what (creator or Brain, never a Brain/main/clone,
   * nothing in flight without force), so this child only forwards the request.
   */
  closeSession?: (request: SessionCloseRequest) => Promise<SessionCloseResult> | SessionCloseResult;
  /** Daemon-owned local rename of a sub-session or main session display label. */
  renameSession?: (request: SessionRenameRequest) => Promise<SessionRenameResult> | SessionRenameResult;
  /** Daemon-owned update of a sub-session's `pinned` flag. */
  setSubSessionPin?: (request: SubSessionPinInput) => Promise<SubSessionPinResponse> | SubSessionPinResponse;
  /** Daemon-owned Advisory Council provisioning (Brain-only). */
  manageAdvisoryCouncil?: (request: AdvisoryCouncilManageInput) => Promise<AdvisoryCouncilManageResult> | AdvisoryCouncilManageResult;
  /** Optional org-units MCP tool dependencies (client options + daemon provisioning hook). */
  orgUnitsToolDeps?: import('./org-units-mcp.js').OrgUnitsMcpToolDeps;
  /** Daemon-owned local creation of a main session (Brain-only). */
  createSession?: (request: SessionCreateRequest) => Promise<SessionCreateResult> | SessionCreateResult;
  /** Daemon-owned model control by exact session name (no ownership check). */
  listSessionModels?: (target: string) => Promise<Record<string, unknown>>;
  setSessionModel?: (target: string, model?: string, thinking?: string) => Promise<Record<string, unknown>>;
  peerAuditReply?: (envelope: PeerAuditReplyEnvelope) => Promise<Record<string, unknown>> | Record<string, unknown>;
  inspectSupervisionWorktree?: typeof inspectSupervisionAssignmentWorktree;
  supervisionTaskRegistry?: SupervisionTaskRegistry;
  delegationReply?: (envelope: AgentDelegationReplyEnvelope) => Promise<Record<string, unknown>> | Record<string, unknown>;
  getProcessedProjectionById?: (id: string) => Promise<ProcessedContextProjection | undefined> | ProcessedContextProjection | undefined;
  archiveMemory?: (id: string) => Promise<boolean> | boolean;
  restoreArchivedMemory?: (id: string) => Promise<boolean> | boolean;
  deleteMemory?: (id: string) => Promise<boolean> | boolean;
  updateProcessedProjectionSummary?: (input: {
    projectionId: string;
    summary: string;
    ownerUserId?: string;
    updatedByUserId?: string;
  }) => Promise<ProcessedContextProjection | null> | ProcessedContextProjection | null;
  recordMemoryHits?: (ids: string[]) => Promise<void> | void;
  /**
   * Convergence dispatch used after a successful legacy assignment finish.
   * Injected so the post-finish wire is OBSERVABLE: the shared helper
   * otherwise resolves it through a lazy `import('./send-tool.js')`, which no
   * test can see, so deleting the call here produced no failing test. Same
   * dep name and shape as the supervision MCP intent handler.
   */
  dispatchReadyAudit?: (taskId: string) => Promise<unknown>;
  /**
   * Git runner for integration remote observation (tests inject failures).
   * Must reject with the child-process error shape (code/killed/signal/stderr).
   */
  integrationGitExec?: SupervisionIntegrationGitExec;
  sendDeps?: SendToolDeps;
  cronOptions?: CronMcpClientOptions;
  cronCreate?: typeof cronMcpCreate;
  cronCreateSelf?: typeof cronMcpCreateSelf;
  cronUpdateSelf?: typeof cronMcpUpdateSelf;
  cronUpdate?: typeof cronMcpUpdate;
  cronDelete?: typeof cronMcpDelete;
  cronList?: typeof cronMcpList;
  cronPause?: typeof cronMcpPause;
  cronResume?: typeof cronMcpResume;
  /**
   * Machine remote-exec tools (list_machines / exec_remote). Absent on a node
   * that cannot control machines — the handlers then return a typed
   * feature-disabled error rather than throwing. The production default is
   * wired in `mergeDefaultToolDeps` (relays via the daemon's own credential).
   */
  machineDeps?: MachineToolDeps;
  /** FULL-node Cloud Docs / ONLYOFFICE document tools with frontend & delegated-turn actor parity. */
  cloudDocsDeps?: CloudDocsToolDeps;
  /** Cross-machine collaboration deps authorized per acting user (owner or participant). */
  collabDeps?: {
    listTargets?: typeof clientCollabListTargets;
    listTasks?: typeof clientCollabListTasks;
    getTask?: typeof clientCollabGetTask;
    sendMessage?: typeof clientCollabSendMessage;
    getSessionHistory?: typeof clientCollabGetSessionHistory;
    renameSession?: typeof clientCollabRenameSession;
    createSession?: typeof clientCollabCreateSession;
    sendFileToMachine?: typeof clientSendFileToMachine;
    clientDeps?: CollabClientDeps;
    isOwnerTurnAuthority?: () => Promise<boolean>;
    /** @deprecated No longer blocks participant turns; preserved only for test compatibility. */
    hasParticipantSharedMachineAuthority?: () => Promise<boolean>;
  };
  /** Quick-collab @agent roster MCP deps (auto pull/kick scoped to caller window). */
  quickCollabDeps?: {
    list?: typeof clientQuickCollabList;
    add?: typeof clientQuickCollabAdd;
    remove?: typeof clientQuickCollabRemove;
    send?: typeof clientQuickCollabSend;
    daemonDeps?: QuickCollabDaemonDeps;
  };
  /**
   * The node's own role. Only FULL nodes advertise the machine tools; a
   * controlled node excludes them from its tool surface (10.12). Defaults to
   * FULL — a controlled node structurally never starts this MCP server anyway,
   * so this is the explicit belt-and-suspenders gate the spec requires.
   */
  nodeRole?: NodeRole;
  /** Test seam for `pair_create` unconfigured execution-pool fallback recommendation. */
  recommendExecutionPool?: (input: {
    brain: string;
    project: string;
  }) => Promise<{ recommendedPresets: ExecutionPoolRecommendationPreset[]; brainModelHint?: string; guidance?: string } | null | undefined>
    | { recommendedPresets: ExecutionPoolRecommendationPreset[]; brainModelHint?: string; guidance?: string }
    | null
    | undefined;
  /** Test seam overriding the bounded timeout (ms) for `pair_create` fallback recommendation. */
  recommendExecutionPoolTimeoutMs?: number;
  /** Test seam overriding the bounded timeout (ms) for `pair_create` peer collaboration scan. */
  pairCollabScanTimeoutMs?: number;
  /** Test seam overriding the in-memory cache TTL (ms) for `pair_create` peer collaboration scan. */
  pairCollabScanCacheTtlMs?: number;
  /** Test seam overriding shared/contributed host detection for identity isolation. */
  isSharedHost?: () => boolean | Promise<boolean>;
}

/** One machine in the `list_machines` result (agent-facing, canonical-nodeId keyed). */
export interface MachineSummaryForTool {
  name: string;
  displayName?: string;
  os?: EnrollmentOs;
  online: boolean;
  execEnabled: boolean;
  /** Node role — always `controlled` for controllable machines (spec: list returns role). */
  role: typeof NODE_ROLE.CONTROLLED;
  controlMode?: MachineControlMode;
  kvmFeatures?: MachineKvmFeature[];
  teamIds?: string[];
  teamNames?: string[];
  externalMcpGroups?: MachineExternalMcpGroupSummary[];
}

/** The end-to-end outcome of `exec_remote`, preserving the discriminated union. */
export interface MachineExecToolResult {
  outcome: RemoteExecOutcome;
  ok?: boolean;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  timedOut?: boolean;
  truncated?: boolean;
  durationMs?: number;
  diagnostic?: string;
  error?: string;
  /** Set when the target is unusable — surfaced as a typed shared MCP error reason. */
  reason?: MCPErrorReason;
}

export type MachineExecListToolResult =
  | {
      ok: true;
      workloads: ExecWorkloadSummary[];
      liveScopeCount?: number;
      maxLiveScopes?: number;
      sliceMemoryBytes?: number;
      hostTotalRamBytes?: number;
      hostAvailableRamBytes?: number;
    }
  | { ok: false; reason: MCPErrorReason; error?: string };

export type MachineExecStopToolResult =
  | { ok: true; stopped: string[]; notFound: string[] }
  | { ok: false; reason: MCPErrorReason; error?: string };

export interface ComputerUseToolResult {
  outcome: ComputerUseOutcome;
  result?: ComputerUseResult;
  diagnostic?: string;
  reason?: MCPErrorReason;
  error?: string;
}

export type MachineFileToolResult =
  | { ok: true; size: number; attachmentId: string; transport: MachineFileTransferTransport; remotePath?: string; destinationPath?: string }
  | { ok: false; reason: MCPErrorReason; error?: string };

export type PortForwardOpenToolResult =
  | { ok: true; tunnel: PortForwardTunnelSummary }
  | { ok: false; reason: MCPErrorReason; error?: string };

export type PortForwardListToolResult =
  | { ok: true; tunnels: PortForwardTunnelSummary[] }
  | { ok: false; reason: MCPErrorReason; error?: string };

export type PortForwardCloseToolResult =
  | { ok: true; closedCount: number; closedTunnelIds: string[] }
  | { ok: false; reason: MCPErrorReason; error?: string };

export type RenameMachineToolResult =
  | { ok: true; machine: string; serverId: string; displayName: string }
  | { ok: false; reason: MCPErrorReason; error?: string };

export type SetMachineRemarkToolResult =
  | { ok: true; machine: string; serverId: string; remark: string | null }
  | { ok: false; reason: MCPErrorReason; error?: string };

export interface MachineGroupSummaryForTool {
  id: string;
  name: string;
  role: string;
}

export type ListMachineGroupsToolResult =
  | { ok: true; groups: MachineGroupSummaryForTool[] }
  | { ok: false; reason: MCPErrorReason; error?: string };

export type MachineGroupMembershipToolResult =
  | { ok: true; machine: string; serverId: string; teamId: string; groupName?: string; member: boolean }
  | { ok: false; reason: MCPErrorReason; error?: string };

export type UiTreeBlocklistGetToolResult =
  | { ok: true; apps: string[]; defaults: string[] }
  | { ok: false; reason: MCPErrorReason; error?: string };

export type UiTreeBlocklistSetToolResult =
  | { ok: true; apps: string[]; added: string[]; removed: string[]; defaults: string[] }
  | { ok: false; reason: MCPErrorReason; error?: string };

export interface MachineToolDeps {
  listMachines: (input: { includeOffline?: boolean; signal?: AbortSignal }) => Promise<MachineSummaryForTool[]> | MachineSummaryForTool[];
  execRemote: (input: {
    machine: string;
    command: string;
    /** Optional shell-aware command builder evaluated after target resolution selects the shell. */
    resolveCommand?: (shell: RemoteExecShell) => string;
    shell?: RemoteExecShell;
    timeoutMs?: number;
    signal?: AbortSignal;
    onOutput?: (chunk: RemoteExecOutputChunk) => void | Promise<void>;
  }) => Promise<MachineExecToolResult> | MachineExecToolResult;
  execRemoteList?: (input: {
    machine: string;
    signal?: AbortSignal;
  }) => Promise<MachineExecListToolResult> | MachineExecListToolResult;
  execRemoteStop?: (input: {
    machine: string;
    workload?: string;
    all?: boolean;
    signal?: AbortSignal;
  }) => Promise<MachineExecStopToolResult> | MachineExecStopToolResult;
  sendFileToMachine?: (input: {
    machine: string;
    sourcePath: string;
    signal?: AbortSignal;
  }) => Promise<MachineFileToolResult> | MachineFileToolResult;
  fetchFileFromMachine?: (input: {
    machine: string;
    sourcePath: string;
    destinationPath: string;
    overwrite?: boolean;
    signal?: AbortSignal;
  }) => Promise<MachineFileToolResult> | MachineFileToolResult;
  resolveComputerUseTargets?: (input: {
    machines: string[];
    signal?: AbortSignal;
  }) => Promise<Array<{
    machine: string;
    canonicalKey: string;
    pinnedServerId?: string;
    preflightError?: {
      outcome: 'not_dispatched';
      reason: MCPErrorReason;
      error: string;
    };
  }>>;
  computerUseCall?: (input: {
    machine: string;
    pinnedServerId?: string;
    tool: ComputerUseToolName;
    arguments?: Record<string, unknown>;
    timeoutMs?: number;
    signal?: AbortSignal;
  }) => Promise<ComputerUseToolResult> | ComputerUseToolResult;
  portForwardOpen?: (input: {
    listenNode?: string;
    targetNode: string;
    listenPort?: number;
    targetHost?: string;
    targetPort: number;
    ttlSeconds?: number;
    transport?: PortForwardTransportPref;
    label?: string;
    signal?: AbortSignal;
  }) => Promise<PortForwardOpenToolResult> | PortForwardOpenToolResult;
  portForwardList?: (input: {
    node?: string;
    signal?: AbortSignal;
  }) => Promise<PortForwardListToolResult> | PortForwardListToolResult;
  portForwardClose?: (input: {
    tunnelId?: string;
    all?: boolean;
    node?: string;
    signal?: AbortSignal;
  }) => Promise<PortForwardCloseToolResult> | PortForwardCloseToolResult;
  renameMachine?: (input: {
    machine: string;
    displayName: string;
    signal?: AbortSignal;
  }) => Promise<RenameMachineToolResult> | RenameMachineToolResult;
  setMachineRemark?: (input: {
    machine: string;
    remark: string | null;
    signal?: AbortSignal;
  }) => Promise<SetMachineRemarkToolResult> | SetMachineRemarkToolResult;
  listMachineGroups?: (input: {
    signal?: AbortSignal;
  }) => Promise<ListMachineGroupsToolResult> | ListMachineGroupsToolResult;
  addMachineToGroup?: (input: {
    machine: string;
    teamId?: string;
    groupName?: string;
    signal?: AbortSignal;
  }) => Promise<MachineGroupMembershipToolResult> | MachineGroupMembershipToolResult;
  removeMachineFromGroup?: (input: {
    machine: string;
    teamId?: string;
    groupName?: string;
    signal?: AbortSignal;
  }) => Promise<MachineGroupMembershipToolResult> | MachineGroupMembershipToolResult;
  uiTreeBlocklistGet?: (input?: {
    signal?: AbortSignal;
  }) => Promise<UiTreeBlocklistGetToolResult> | UiTreeBlocklistGetToolResult;
  uiTreeBlocklistSet?: (input: {
    action: UiTreeBlocklistAction;
    apps?: string[];
    signal?: AbortSignal;
  }) => Promise<UiTreeBlocklistSetToolResult> | UiTreeBlocklistSetToolResult;
}

export interface MachineListToolSuccess extends Record<string, unknown> {
  status: 'ok';
  machines: MachineSummaryForTool[];
}

interface MachineExecTerminalFields {
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
}

export type MachineExecToolSuccess = Record<string, unknown> & (
  | { status: 'ok'; outcome: 'not_dispatched' | 'dispatched_no_result'; diagnostic?: string }
  | ({ status: 'ok'; outcome: 'completed'; ok: true; exitCode: number; timedOut: false } & MachineExecTerminalFields)
  | ({ status: 'ok'; outcome: 'node_timeout'; ok: false; exitCode: null; timedOut: true; error: string } & MachineExecTerminalFields)
  | ({ status: 'ok'; outcome: 'spawn_error'; ok: false; exitCode: null; timedOut: false; error: string } & MachineExecTerminalFields)
);

const controlledNodeIdRuntimeSchema = z.string().refine(isControlledNodeId, {
  message: 'must be a canonical controlled-node nodeId',
});

const machineTargetRuntimeSchema = z.string().refine(isValidMachineTarget, {
  message: 'must be a canonical nodeId/^^(nodeId) or deprecated noncanonical legacy alias',
});

const machineSummaryShape = {
  name: controlledNodeIdRuntimeSchema,
  displayName: z.string().optional(),
  os: z.enum(ENROLLMENT_OSES).optional(),
  online: z.boolean(),
  execEnabled: z.boolean(),
  role: z.literal(NODE_ROLE.CONTROLLED),
  controlMode: z.enum(MACHINE_CONTROL_MODES).optional(),
  kvmFeatures: z.array(z.enum(MACHINE_KVM_FEATURES)).optional(),
  teamIds: z.array(z.string()).optional(),
  teamNames: z.array(z.string()).optional(),
  externalMcpGroups: z.array(z.strictObject({
    id: z.string().min(1).max(MACHINE_EXTERNAL_MCP_GROUP_MAX_ID_LENGTH),
    summary: z.string().min(1).max(MACHINE_EXTERNAL_MCP_GROUP_MAX_SUMMARY_LENGTH),
    toolCount: z.number().int().min(1),
  })).max(MACHINE_EXTERNAL_MCP_GROUP_MAX_ITEMS).optional(),
} as const;

const machineSummaryRuntimeSchema: z.ZodType<MachineSummaryForTool> = z.strictObject(machineSummaryShape);
// Compact wire output schema omits redundant min/max JSON Schema bounds that
// `machineSummaryRuntimeSchema` and `isValidMachineExternalMcpGroups` already enforce.
const machineSummaryOutputSchema: z.ZodType<MachineSummaryForTool> = z.strictObject({
  ...machineSummaryShape,
  externalMcpGroups: z.array(z.strictObject({
    id: z.string(),
    summary: z.string(),
    toolCount: z.number(),
  })).optional(),
});
const machineListDependencyResultSchema = z.array(machineSummaryRuntimeSchema).superRefine((items, ctx) => {
  const maxItems = resolveMachineListMaxItems();
  if (items.length > maxItems) {
    ctx.addIssue({
      code: 'too_big',
      origin: 'array',
      maximum: maxItems,
      inclusive: true,
      message: `Too big: expected array to have <=${maxItems} items`,
    });
  }
});

const boundedUtf8String = (maxBytes: number) => z.string().refine(
  (value) => utf8ByteLength(value) <= maxBytes,
  { message: `must be at most ${maxBytes} UTF-8 bytes` },
);

const mcpReasonSchema = z.enum(Object.values(MCP_ERROR_REASONS) as [MCPErrorReason, ...MCPErrorReason[]]);
const machineExecDependencyTerminalBase = {
  stdout: boundedUtf8String(REMOTE_EXEC_MAX_OUTPUT_BYTES),
  stderr: boundedUtf8String(REMOTE_EXEC_MAX_OUTPUT_BYTES),
  truncated: z.boolean(),
  durationMs: z.number().int().safe().nonnegative(),
} as const;
const machineExecDependencyResultSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('not_dispatched'),
    reason: mcpReasonSchema.optional(),
    error: boundedUtf8String(REMOTE_EXEC_MAX_ERROR_BYTES).optional(),
  }),
  z.strictObject({ outcome: z.literal('dispatched_no_result'), diagnostic: boundedUtf8String(REMOTE_EXEC_MAX_ERROR_BYTES).optional() }),
  z.strictObject({
    ...machineExecDependencyTerminalBase,
    outcome: z.literal('completed'),
    ok: z.literal(true),
    exitCode: z.number().int().safe(),
    timedOut: z.literal(false),
  }),
  z.strictObject({
    ...machineExecDependencyTerminalBase,
    outcome: z.literal('node_timeout'),
    ok: z.literal(false),
    exitCode: z.null(),
    timedOut: z.literal(true),
    error: boundedUtf8String(REMOTE_EXEC_MAX_ERROR_BYTES).refine((value) => value.length > 0),
  }),
  z.strictObject({
    ...machineExecDependencyTerminalBase,
    outcome: z.literal('spawn_error'),
    ok: z.literal(false),
    exitCode: z.null(),
    timedOut: z.literal(false),
    error: boundedUtf8String(REMOTE_EXEC_MAX_ERROR_BYTES).refine((value) => value.length > 0),
  }),
]).superRefine((result, ctx) => {
  if (result.outcome === 'not_dispatched' && result.error !== undefined && result.reason === undefined) {
    ctx.addIssue({ code: 'custom', message: 'not_dispatched error requires a typed reason' });
  }
});

const computerUseContentItemSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('text'), text: boundedUtf8String(COMPUTER_USE_MAX_TEXT_BYTES) }),
  z.strictObject({ type: z.literal('image'), data: boundedUtf8String(COMPUTER_USE_MAX_IMAGE_BASE64_BYTES), mimeType: z.enum(COMPUTER_USE_IMAGE_MIME_TYPES) }),
]);

const computerUseResultSchema = z.strictObject({
  correlationId: z.string().min(8).max(128),
  ok: z.boolean(),
  tool: z.enum(COMPUTER_USE_TOOLS),
  content: z.array(computerUseContentItemSchema),
  durationMs: z.number().int().safe().nonnegative(),
  error: boundedUtf8String(COMPUTER_USE_MAX_ERROR_BYTES).optional(),
  timedOut: z.boolean().optional(),
  truncated: z.boolean().optional(),
}).superRefine((result, ctx) => {
  if (result.ok && result.error !== undefined) ctx.addIssue({ code: 'custom', message: 'ok result forbids error' });
  if (!result.ok && result.error === undefined) ctx.addIssue({ code: 'custom', message: 'failed result requires error' });
});

const COMPUTER_USE_BATCH_ENTRY_OUTCOMES = [
  ...COMPUTER_USE_OUTCOMES,
  'skipped',
] as const;

type ComputerUseBatchEntryOutcome = (typeof COMPUTER_USE_BATCH_ENTRY_OUTCOMES)[number];

const computerUseBatchEntrySchema = z.strictObject({
  machine: z.string().min(1),
  outcome: z.enum(COMPUTER_USE_BATCH_ENTRY_OUTCOMES),
  result: z.record(z.string(), z.unknown()).optional(),
  diagnostic: boundedUtf8String(COMPUTER_USE_MAX_ERROR_BYTES).optional(),
  reason: mcpReasonSchema.optional(),
  error: boundedUtf8String(COMPUTER_USE_MAX_ERROR_BYTES).optional(),
  elapsedMs: z.number().int().nonnegative(),
});

const computerUseBatchSummarySchema = z.strictObject({
  total: z.number().int().nonnegative(),
  completed: z.number().int().nonnegative(),
  toolError: z.number().int().nonnegative(),
  notDispatched: z.number().int().nonnegative(),
  dispatchedNoResult: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  elapsedMs: z.number().int().nonnegative(),
});

const computerUseDependencyResultSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('not_dispatched'), reason: mcpReasonSchema.optional(), error: boundedUtf8String(COMPUTER_USE_MAX_ERROR_BYTES).optional() }),
  z.strictObject({ outcome: z.literal('dispatched_no_result'), diagnostic: boundedUtf8String(COMPUTER_USE_MAX_ERROR_BYTES).optional() }),
  z.strictObject({ outcome: z.literal('completed'), result: computerUseResultSchema }),
  z.strictObject({ outcome: z.literal('tool_error'), result: computerUseResultSchema }),
]);

type ParsedComputerUseDependencyResult = z.infer<typeof computerUseDependencyResultSchema>;

async function runBatchComputerUseCall(
  invoke: NonNullable<NonNullable<MemoryMcpToolDeps['machineDeps']>['computerUseCall']>,
  params: {
    machine: string;
    pinnedServerId?: string;
    tool: ComputerUseToolName;
    arguments?: Record<string, unknown>;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<ParsedComputerUseDependencyResult> {
  if (params.signal?.aborted) {
    return { outcome: 'dispatched_no_result', diagnostic: 'computer use call aborted' };
  }
  try {
    const rawResult = await invoke(params);
    const parsed = computerUseDependencyResultSchema.safeParse(rawResult);
    return parsed.success ? parsed.data : { outcome: 'dispatched_no_result' };
  } catch (err) {
    let bounded = sanitizeMcpErrorMessage(err);
    while (utf8ByteLength(bounded) > COMPUTER_USE_MAX_ERROR_BYTES) {
      bounded = bounded.slice(0, Math.max(0, Math.floor(bounded.length * 0.85)));
    }
    return bounded
      ? { outcome: 'dispatched_no_result', diagnostic: bounded }
      : { outcome: 'dispatched_no_result' };
  }
}

function readBooleanEnv(value: string | undefined): boolean | undefined {
  if (value == null) return undefined;
  return value === 'true' || value === '1' ? true : value === 'false' || value === '0' ? false : undefined;
}

function readMemoryFeatureEnvironmentDefaults(): MemoryFeatureFlagValues {
  const environmentStartupDefault: MemoryFeatureFlagValues = {};
  for (const flag of MEMORY_FEATURE_FLAGS) {
    const envValue = readBooleanEnv(process.env[memoryFeatureFlagEnvKey(flag)]);
    if (envValue !== undefined) environmentStartupDefault[flag] = envValue;
  }
  return environmentStartupDefault;
}

function defaultMemoryFeatureEnabled(flag: MemoryFeatureFlag): boolean {
  return resolveEffectiveMemoryFeatureFlags({
    runtimeConfigOverride: getRuntimeMemoryFeatureFlagValues(),
    persistedConfig: getPersistedMemoryFeatureFlagValues(),
    environmentStartupDefault: readMemoryFeatureEnvironmentDefaults(),
    readFailed: !!getMemoryFeatureConfigStoreDiagnostics().lastLoadIssue,
  })[flag];
}

function isMcpMemorySurfaceEnabled(deps: MemoryMcpToolDeps): boolean {
  return isMcpFeatureEnabled(deps.featureFlags, MCP_FEATURE_FLAGS_BY_NAME.memorySurface);
}

function disabled(disabledFlag: string, extra: Record<string, unknown> = {}): ToolResult {
  return buildMcpDisabledResult(disabledFlag, extra);
}

function error(reason: MCPErrorReason, message?: string, details?: { retryAfterMs?: number; retryAt?: number }): ToolResult {
  return buildMcpErrorResult(reason, message, details);
}


function integrationRefusal(prefix: string, refusals: readonly object[]): ToolResult {
  return {
    ...error(MCP_ERROR_REASONS.VALIDATION_FAILED, `${prefix} rejected`),
    refusals,
  };
}

function integrationRegistryRefusal(prefix: string, reason: string): ToolResult {
  const refusal = (() => {
    switch (reason) {
      case 'not_found':
        return { code: 'identity_mismatch', field: 'assignmentId', expected: 'existing integration owner' };
      case 'owner_mismatch':
        return { code: 'identity_mismatch', field: 'ownerIdentity', expected: 'caller-bound integration owner' };
      case 'role_forbidden':
        return { code: 'role_mismatch', field: 'ownerRole', expected: 'integration_owner' };
      case 'invalid_transition':
        return { code: 'assignment_status_mismatch', field: 'assignmentStatus', expected: 'preflight-prepared owner' };
      case 'old_revision':
      case 'stale_audit_revision':
        return { code: 'revision_mismatch', field: 'revision', expected: 'exact current audited revision' };
      case 'old_audit_attempt':
      case 'receipt_closed':
        return { code: 'attempt_mismatch', field: 'auditAttemptId', expected: 'one open exact PASS attempt' };
      case 'manifest_mismatch':
        return { code: 'bundle_mismatch', field: 'bundle', expected: 'exact immutable bundle' };
      case 'ambiguous_assignment':
        return { code: 'ambiguous_authority', field: 'integrationOwnerAssignmentId', expected: 'one exact integration owner' };
      case 'conflicting_replay':
        return { code: 'conflicting_replay', field: 'preflightToken', expected: 'exact finalized payload' };
      default:
        return { code: 'invalid_format', field: 'assignmentId', expected: `accepted integration request (${reason})` };
    }
  })();
  return integrationRefusal(prefix, [refusal]);
}

function zodIntegrationRefusals(errorValue: z.ZodError): Record<string, unknown>[] {
  return errorValue.issues.map((issue) => ({
    code: issue.code === 'invalid_type' ? 'missing_field' : 'invalid_format',
    field: String(issue.path[0] ?? 'assignmentId'),
    expected: issue.message,
  }));
}

function equivalentIntegrationRemoteRef(left: string | undefined, right: string): boolean {
  const branch = (value: string | undefined): string | undefined => {
    if (!value) return undefined;
    if (value.startsWith('refs/heads/')) return value.slice('refs/heads/'.length);
    if (value.startsWith('refs/remotes/origin/')) return value.slice('refs/remotes/origin/'.length);
    return value;
  };
  return branch(left) === branch(right);
}

function integrationAttributionRefusals(input: unknown, expected: {
  integrationManifest: readonly { path: string; sha256: string }[];
}): Record<string, unknown>[] {
  if (!input || typeof input !== 'object') return [];
  const record = input as Record<string, unknown>;
  const refusals: Record<string, unknown>[] = [];
  if (Object.prototype.hasOwnProperty.call(record, 'integrationManifest')
    && Array.isArray(record.integrationManifest)) {
    const actual = record.integrationManifest.flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const path = Reflect.get(item, 'path');
      const sha256 = Reflect.get(item, 'sha256');
      return typeof path === 'string' && typeof sha256 === 'string'
        ? [{ path: path.trim(), sha256: sha256.trim().toLowerCase() }]
        : [];
    }).sort((left, right) => left.path.localeCompare(right.path));
    if (JSON.stringify(actual) !== JSON.stringify([...expected.integrationManifest]
      .sort((left, right) => left.path.localeCompare(right.path)))) {
      refusals.push({ code: 'bundle_mismatch', field: 'integrationManifest', expected: 'exact bundle manifest', actual: JSON.stringify(actual) });
    }
  }
  return refusals;
}

/** Resolve record-only caller provenance separately from bundle authority. */
export function resolveIntegrationCallerProvenance(input: {
  rawInput: unknown;
  ownedFiles?: readonly string[];
  authoritativeManifest: readonly { path: string; sha256: string }[];
}): {
  refusals: Record<string, unknown>[];
  ownedFiles: readonly string[];
  integrationManifest: readonly { path: string; sha256: string }[];
} {
  return {
    refusals: integrationAttributionRefusals(input.rawInput, {
      integrationManifest: input.authoritativeManifest,
    }),
    ownedFiles: input.ownedFiles ?? [],
    integrationManifest: input.authoritativeManifest,
  };
}

export type SupervisionIntegrationGitExec = (
  args: readonly string[],
  options: { timeoutMs: number },
) => Promise<{ stdout: string }>;

const INTEGRATION_REMOTE_GIT_TIMEOUT_MS = 45_000;
const INTEGRATION_LOCAL_GIT_TIMEOUT_MS = 15_000;

const defaultIntegrationGitExec: SupervisionIntegrationGitExec = async (args, options) => {
  const { stdout } = await execFileAsync('git', [...args], {
    encoding: 'utf8',
    timeout: options.timeoutMs,
    maxBuffer: 256 * 1024,
    // Never block on an interactive credential prompt; fail fast as `auth`.
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return { stdout: String(stdout) };
};

/** Classify an operational Git failure. This never decides provenance. */
export function classifySupervisionIntegrationGitFailure(errorValue: unknown): SupervisionIntegrationObservationCause {
  const record = Object(errorValue) as Record<string, unknown>;
  const text = `${String(record.stderr ?? '')}\n${String(record.message ?? '')}`;
  if (record.killed === true || record.code === 'ETIMEDOUT' || /timed? ?out/i.test(String(record.signal ?? ''))) {
    return 'timeout';
  }
  if (/authentication failed|permission denied|could not read (username|password)|terminal prompts disabled|access denied|\b40[13]\b/i.test(text)) {
    return 'auth';
  }
  if (/could not resolve host|connection (refused|reset|timed out)|network is unreachable|no route to host|operation timed out|unable to access|early eof|remote end hung up|ssl/i.test(text)) {
    return 'network';
  }
  return 'git_error';
}

/**
 * Observe whether the exact commit is on the requested destination ref.
 *
 * Callers must already have authorized the integration owner and validated
 * `requestedRef` with parseSupervisionIntegrationRemoteRef. Only a configured
 * remote is fetched, options are terminated before the remote/ref, and every
 * operational failure is returned as `unavailable` with its stage and cause:
 * only a successful observation can prove drift.
 */
export async function observeSupervisionIntegrationRemote(input: {
  worktreePath: string;
  requestedRef: string;
  requestedCommitSha: string;
  exec?: SupervisionIntegrationGitExec;
  remoteTimeoutMs?: number;
  localTimeoutMs?: number;
}): Promise<SupervisionIntegrationRemoteObservation> {
  const exec = input.exec ?? defaultIntegrationGitExec;
  const remoteTimeoutMs = input.remoteTimeoutMs ?? INTEGRATION_REMOTE_GIT_TIMEOUT_MS;
  const localTimeoutMs = input.localTimeoutMs ?? INTEGRATION_LOCAL_GIT_TIMEOUT_MS;
  const parsed = parseSupervisionIntegrationRemoteRef(input.requestedRef);
  if (!parsed.ok || !/^[0-9a-f]{40}$/.test(input.requestedCommitSha)) {
    return { status: 'unavailable', stage: 'remote_config', cause: 'unconfigured_remote' };
  }
  const { remote, branchRef } = parsed.value;
  try {
    const { stdout } = await exec(['-C', input.worktreePath, 'remote'], { timeoutMs: localTimeoutMs });
    const configured = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (!configured.includes(remote)) {
      return { status: 'unavailable', stage: 'remote_config', cause: 'unconfigured_remote' };
    }
  } catch (errorValue) {
    return { status: 'unavailable', stage: 'remote_config', cause: classifySupervisionIntegrationGitFailure(errorValue) };
  }
  // Fetch only the requested destination ref into FETCH_HEAD. This is a
  // current observation (not a possibly stale tracking ref) and materializes
  // the tip needed for an ancestry proof. One bounded retry absorbs a
  // transient timeout/network failure under load.
  const fetchArgs = ['-C', input.worktreePath, 'fetch', '--no-tags', '--quiet', '--end-of-options', remote, branchRef];
  for (let attempt = 0; ; attempt += 1) {
    try {
      await exec(fetchArgs, { timeoutMs: remoteTimeoutMs });
      break;
    } catch (errorValue) {
      const stderr = String(Reflect.get(Object(errorValue), 'stderr') ?? '');
      if (/couldn't find remote ref/i.test(stderr)) {
        // A proof, not a failure: the destination ref does not exist.
        return { status: 'observed', ref: input.requestedRef, commitSha: null, containsRequestedCommit: false };
      }
      const cause = classifySupervisionIntegrationGitFailure(errorValue);
      if (attempt === 0 && (cause === 'timeout' || cause === 'network')) continue;
      return { status: 'unavailable', stage: 'fetch', cause };
    }
  }
  let commitSha: string;
  try {
    const { stdout } = await exec(
      ['-C', input.worktreePath, 'rev-parse', '--verify', 'FETCH_HEAD^{commit}'],
      { timeoutMs: localTimeoutMs },
    );
    commitSha = stdout.trim().toLowerCase();
  } catch (errorValue) {
    return { status: 'unavailable', stage: 'rev_parse', cause: classifySupervisionIntegrationGitFailure(errorValue) };
  }
  if (!/^[0-9a-f]{40}$/.test(commitSha)) {
    return { status: 'unavailable', stage: 'rev_parse', cause: 'git_error' };
  }
  if (commitSha === input.requestedCommitSha) {
    return { status: 'observed', ref: input.requestedRef, commitSha, containsRequestedCommit: true };
  }
  try {
    await exec(
      ['-C', input.worktreePath, 'merge-base', '--is-ancestor', input.requestedCommitSha, commitSha],
      { timeoutMs: localTimeoutMs },
    );
    return { status: 'observed', ref: input.requestedRef, commitSha, containsRequestedCommit: true };
  } catch (errorValue) {
    // Exit 1 is the deterministic non-ancestor proof; anything else is an
    // operational failure and proves nothing.
    if (Reflect.get(Object(errorValue), 'code') === 1) {
      return { status: 'observed', ref: input.requestedRef, commitSha, containsRequestedCommit: false };
    }
    return { status: 'unavailable', stage: 'merge_base', cause: classifySupervisionIntegrationGitFailure(errorValue) };
  }
}

/**
 * Owner authority that must hold before any integration Git subprocess runs.
 * Pure registry reads only; the registry re-checks everything under its lock.
 */
function integrationCallerAuthorityRefusals(input: {
  owner: { role: string; identity: PersistedSupervisionTaskAssignmentIdentity };
  identity: PersistedSupervisionTaskAssignmentIdentity;
  integrationOwner: string;
}): Record<string, unknown>[] {
  const refusals: Record<string, unknown>[] = [];
  if (input.owner.role !== 'integration_owner') {
    refusals.push({ code: 'role_mismatch', field: 'ownerRole', expected: 'integration_owner', actual: input.owner.role });
  }
  if (!supervisionIdentityMatches(input.owner.identity, input.identity)
    || input.integrationOwner !== input.owner.identity.sessionName) {
    refusals.push({
      code: 'identity_mismatch', field: 'ownerIdentity',
      expected: input.owner.identity.sessionName,
      actual: `${input.identity.sessionName}/${input.integrationOwner}`,
    });
  }
  return refusals;
}

function replyIngressErrorReason(value: unknown): MCPErrorReason {
  if (value === PEER_AUDIT_REPLY_ERRORS.IDENTITY_MISMATCH
    || value === PEER_AUDIT_REPLY_ERRORS.ASSIGNMENT_MISMATCH
    || value === PEER_AUDIT_REPLY_ERRORS.ATTEMPT_MISMATCH
    || value === AGENT_DELEGATION_REPLY_ERRORS.IDENTITY_MISMATCH) {
    return MCP_ERROR_REASONS.IDENTITY_REJECTED;
  }
  if (value === PEER_AUDIT_REPLY_ERRORS.REVISION_MISMATCH) {
    return MCP_ERROR_REASONS.REVISION_CONFLICT;
  }
  if (value === 'ingress_unavailable' || value === 'sender_unavailable') {
    return MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
  }
  return MCP_ERROR_REASONS.VALIDATION_FAILED;
}

/** An explicit create request (`createExecutor` / `createAuditor`): `{ providerFamily?, model? }`, or `{}` for the Brain's own family secondary tier. */
function createSpecArg(args: Record<string, unknown>, key: string): PairSessionCreateSpec | undefined {
  const value = args[key];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const text = (field: string): string | undefined => (typeof record[field] === 'string' && (record[field] as string).trim() ? (record[field] as string).trim() : undefined);
  return { ...(text('providerFamily') ? { providerFamily: text('providerFamily') } : {}), ...(text('model') ? { model: text('model') } : {}) };
}

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function machineArg(args: Record<string, unknown>): string | undefined {
  const value = args.machine;
  return typeof value === 'string' ? normalizeMachineTarget(value) ?? undefined : undefined;
}

function numberArg(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function boolArg(args: Record<string, unknown>, key: string): boolean | undefined {
  return typeof args[key] === 'boolean' ? args[key] : undefined;
}

function sendDeliveryModeArg(value: unknown): MemoryMcpSendDeliveryMode | undefined | 'invalid' {
  if (value === undefined) return undefined;
  return Object.values(MEMORY_MCP_SEND_DELIVERY_MODES).includes(value as MemoryMcpSendDeliveryMode)
    ? value as MemoryMcpSendDeliveryMode
    : 'invalid';
}

function listProjectionClassArg(args: Record<string, unknown>): MemoryMcpListProjectionClass | undefined {
  const value = args.projectionClass;
  return value === 'recent_summary' || value === 'durable_memory_candidate' ? value : undefined;
}

function stringArrayArg(args: Record<string, unknown>, key: string): string[] | undefined {
  const value = args[key];
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string');
}

/** Allowed keys on a strict `send_message.clone` object — anything else is forged. */
const CLONE_ARG_ALLOWED_KEYS: ReadonlySet<string> = new Set(['kind', 'ephemeral', 'parentRunId', 'parentStage']);

/**
 * Parse + strictly validate a `send_message.clone` argument. Returns `undefined`
 * when absent, a typed {@link SendMessageCloneRequest} when valid, or the
 * sentinel `'invalid'` when malformed (forged kind, `ttlMs`/extra keys, missing
 * fields, bad parent stage). Mirrors the strict zod schema for the direct
 * in-process handler path.
 */
function parseCloneArg(value: unknown): SendMessageCloneRequest | undefined | 'invalid' {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) return 'invalid';
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!CLONE_ARG_ALLOWED_KEYS.has(key)) return 'invalid';
  }
  if (record.kind !== EXECUTION_CLONE_KIND) return 'invalid';
  if (record.ephemeral !== true) return 'invalid';
  if (typeof record.parentRunId !== 'string' || record.parentRunId.trim().length === 0) return 'invalid';
  if (!isExecutionCloneParentStage(record.parentStage)) return 'invalid';
  return {
    kind: EXECUTION_CLONE_KIND,
    ephemeral: true,
    parentRunId: record.parentRunId,
    parentStage: record.parentStage,
  };
}


const TASK_ARG_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'taskId', 'assignmentId', 'topLevelTaskId', 'sliceId', 'classification', 'objective', 'acceptance',
  'ownedFiles', 'sharedFiles', 'dependencies', 'integrationOwner', 'baseRevision',
  'currentRevision', 'auditAttemptId', 'auditRevision', 'auditPolicy', 'executionPool',
  'autoProvision', 'requestedExecutionType', 'economyPolicy',
]);

type TaskArgParseFailure = { error: string };
type TaskArgParseResult = SupervisionTaskMetadata | undefined | TaskArgParseFailure;

function taskArgFailure(error: string): TaskArgParseFailure {
  return { error };
}

function parseTaskArg(value: unknown): TaskArgParseResult {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) return taskArgFailure('task metadata must be an object');
  const record = value as Record<string, unknown>;
  const unsupportedKey = Object.keys(record).find((key) => !TASK_ARG_ALLOWED_KEYS.has(key));
  if (unsupportedKey) return taskArgFailure(`task.${unsupportedKey} is not supported`);
  const stringField = (key: string): string | undefined => typeof record[key] === 'string' && record[key].trim() ? record[key].trim() : undefined;
  const arrayField = (key: string): string[] | undefined => Array.isArray(record[key]) ? (record[key] as unknown[]).filter((item): item is string => typeof item === 'string') : undefined;
  let requestedExecutionType: ReturnType<typeof normalizeSupervisionExecutionConfig>;
  if (record.requestedExecutionType !== undefined && record.requestedExecutionType !== null) {
    if (typeof record.requestedExecutionType !== 'object' || Array.isArray(record.requestedExecutionType)) {
      return taskArgFailure('task.requestedExecutionType must be an object');
    }
    const requested = record.requestedExecutionType as Record<string, unknown>;
    const missingField = SUPERVISION_EXECUTION_CONFIG_REQUIRED_FIELDS.find((field) => (
      typeof requested[field] !== 'string' || !requested[field].trim()
    ));
    if (missingField) return taskArgFailure(`task.requestedExecutionType.${missingField} is required`);
    if (requested.runtimeType !== 'process' && requested.runtimeType !== 'transport') {
      return taskArgFailure('task.requestedExecutionType.runtimeType must be process or transport');
    }
    requestedExecutionType = normalizeSupervisionExecutionConfig(requested);
    if (!requestedExecutionType) {
      return taskArgFailure('task.requestedExecutionType is invalid; capabilityId must match the canonical execution identity');
    }
  }
  const economyPolicy = normalizeSupervisionEconomyTaskPolicy(record.economyPolicy);
  if (record.economyPolicy != null && !economyPolicy) return taskArgFailure('task.economyPolicy is invalid');
  if (record.executionPool != null && record.executionPool !== 'primary' && record.executionPool !== 'economy') {
    return taskArgFailure('task.executionPool must be primary or economy');
  }
  if (record.auditPolicy != null && !isSupervisionTaskAuditPolicy(record.auditPolicy)) return taskArgFailure('task.auditPolicy is invalid');
  if (record.autoProvision !== undefined && record.autoProvision !== true) return taskArgFailure('task.autoProvision must be true when provided');
  return {
    taskId: stringField('taskId'),
    assignmentId: stringField('assignmentId'),
    topLevelTaskId: stringField('topLevelTaskId'),
    sliceId: stringField('sliceId'),
    classification: typeof record.classification === 'string' ? record.classification as never : undefined,
    objective: stringField('objective'),
    acceptance: arrayField('acceptance'),
    ownedFiles: arrayField('ownedFiles'),
    sharedFiles: arrayField('sharedFiles'),
    dependencies: arrayField('dependencies'),
    integrationOwner: stringField('integrationOwner'),
    baseRevision: stringField('baseRevision'),
    currentRevision: stringField('currentRevision'),
    auditAttemptId: stringField('auditAttemptId'),
    auditRevision: stringField('auditRevision'),
    auditPolicy: isSupervisionTaskAuditPolicy(record.auditPolicy) ? record.auditPolicy : undefined,
    executionPool: record.executionPool as 'primary' | 'economy' | undefined,
    autoProvision: record.autoProvision === true ? true : undefined,
    ...(requestedExecutionType ? { requestedExecutionType } : {}),
    ...(economyPolicy ? { economyPolicy } : {}),
  };
}

const AUDIT_ARG_ALLOWED_KEYS: ReadonlySet<string> = new Set(['kind', 'attemptId', 'auditedSessionName', 'strictCrossVendor']);

/**
 * Parse the strict supervision-audit envelope.
 *
 * `auditedSessionName` is REQUIRED and must be a real session name. It is not
 * defaulted from the caller or the target: a Supervisor Brain dispatching an
 * audit is neither the auditor nor the audited, so any such default silently
 * mislabels the subject. Absent or malformed fails closed as 'invalid'.
 */
export function parseAuditArg(value: unknown): AgentDelegationAuditRequest | undefined | 'invalid' {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) return 'invalid';
  const record = value as Record<string, unknown>;
  const auditedSessionName = typeof record.auditedSessionName === 'string'
    ? record.auditedSessionName.trim() : '';
  if (Object.keys(record).some((key) => !AUDIT_ARG_ALLOWED_KEYS.has(key))
    || record.kind !== AGENT_DELEGATION_PURPOSES.SUPERVISION_AUDIT
    || !isAgentDelegationOpaqueId(record.attemptId)
    || !auditedSessionName
    || auditedSessionName !== record.auditedSessionName
    || (record.strictCrossVendor !== undefined && record.strictCrossVendor !== true)) return 'invalid';
  return {
    kind: AGENT_DELEGATION_PURPOSES.SUPERVISION_AUDIT,
    attemptId: record.attemptId,
    auditedSessionName,
    ...(record.strictCrossVendor === true ? { strictCrossVendor: true } : {}),
  };
}

function parseExpiresAt(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (value === undefined) return undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  return Number.NaN;
}

function sanitizeCaughtError(err: unknown): ToolResult {
  return error(MCP_ERROR_REASONS.INTERNAL_ERROR, sanitizeMcpErrorMessage(err));
}

function localUnavailableToolFields(result: Pick<MemoryMcpSearchResult, 'degradedReasons'>): { reason: string; degradedReasons: string[] } {
  const degradedReasons = result.degradedReasons && result.degradedReasons.length > 0
    ? result.degradedReasons
    : [MEMORY_MCP_DEGRADED_REASON.LOCAL_CONTEXT_STORE_UNAVAILABLE];
  return { reason: degradedReasons[0] ?? MEMORY_MCP_DEGRADED_REASON.LOCAL_CONTEXT_STORE_UNAVAILABLE, degradedReasons };
}

function sendVisibleSiblingCount(caller: McpRuntimeCaller, sessions: SessionRecord[]): number {
  if (!caller.sessionName) return 0;
  const callerProjectName = resolveRuntimeScope(caller, sessions).projectName;
  if (!callerProjectName) return 0;
  return sessions.filter((session) => (
    session.state !== 'stopped'
    && session.name !== caller.sessionName
    && session.executionCloneMetadata?.kind !== EXECUTION_CLONE_KIND
    && resolveEffectiveProjectName(session, sessions) === callerProjectName
  )).length;
}

function hasSendCaller(caller: McpRuntimeCaller, sessions: SessionRecord[]): boolean {
  return Boolean(caller.sessionName && sessions.some((session) => session.name === caller.sessionName));
}

async function defaultSessionAuthorityActive(session: SessionRecord): Promise<boolean> {
  if (session.state === 'stopped' || session.state === 'error') return false;
  const runtimeType = session.runtimeType ?? getSessionRuntimeType(session.agentType);
  if (runtimeType === 'transport') {
    const { getTransportRuntime } = await import('../agent/session-manager.js');
    return Boolean(getTransportRuntime(session.name));
  }
  const { sessionExists } = await import('../agent/tmux.js');
  return sessionExists(session.name).catch(() => false);
}

async function mergeAuthoritativelyActiveSendSessions(
  current: SessionRecord[],
  priorCandidates: SessionRecord[],
  active: (session: SessionRecord) => boolean | Promise<boolean>,
): Promise<SessionRecord[]> {
  const byName = new Map(current.map((session) => [session.name, session]));
  for (const candidate of priorCandidates) {
    // An explicit current record is authoritative, including stopped/error.
    // Only absence is eligible for recovery from a prior directory snapshot.
    if (byName.has(candidate.name)) continue;
    if (candidate.state === 'stopped' || candidate.state === 'error') continue;
    if (await active(candidate)) byName.set(candidate.name, candidate);
  }
  return [...byName.values()];
}

function memoryGate(
  deps: MemoryMcpToolDeps,
  flag: MemoryFeatureFlag,
  disabledFlag: string,
  extra: Record<string, unknown> = {},
): ToolResult | null {
  if (!isMcpMemorySurfaceEnabled(deps)) {
    return disabled(MEMORY_MCP_DISABLED_FLAGS.MEMORY_SURFACE, extra);
  }
  const isEnabled = deps.isMemoryFeatureEnabled ?? defaultMemoryFeatureEnabled;
  if (!isEnabled(flag)) return disabled(disabledFlag, extra);
  return null;
}

function memorySurfaceGate(deps: MemoryMcpToolDeps, extra: Record<string, unknown> = {}): ToolResult | null {
  return isMcpMemorySurfaceEnabled(deps) ? null : disabled(MEMORY_MCP_DISABLED_FLAGS.MEMORY_SURFACE, extra);
}

function compactSearchHit(item: MemoryMcpSearchHit, namespace: Parameters<typeof registerMemoryShortRef>[0]['namespace']) {
  if (item.observationId) {
    const observationId = item.observationId;
    const ref = registerMemoryShortRef({ kind: 'observation', id: observationId, namespace });
    return {
      observationId,
      ref,
      recordKind: 'observation',
      sourceLookup: {
        tool: MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES,
        kind: 'observation',
        observationId,
      },
      summary: item.summary,
      observationClass: item.observationClass,
      observationState: item.observationState,
      matchKind: item.matchKind,
      projectId: item.projectId,
      scope: item.scope,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      relevanceScore: item.relevanceScore,
      source: item.source,
    };
  }
  const ref = registerMemoryShortRef({ kind: 'projection', id: item.projectionId, namespace });
  return {
    projectionId: item.projectionId,
    ref,
    recordKind: 'projection',
    sourceLookup: {
      tool: MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES,
      kind: 'projection',
      projectionId: item.projectionId,
    },
    summary: item.summary,
    projectionClass: item.projectionClass,
    matchKind: item.matchKind,
    projectId: item.projectId,
    scope: item.scope,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    relevanceScore: item.relevanceScore,
    source: item.source,
    // Surface the originating daemon so callers can locate the raw events
    // for follow-up source resolution. Omitted (not null) when unknown, to
    // keep the wire shape minimal for older clients that ignore the field.
    ...(typeof item.originServerId === 'string' && item.originServerId
      ? { originServerId: item.originServerId }
      : {}),
  };
}

function fallbackProjectIdFromRoot(projectRoot: string | null | undefined): string | undefined {
  const root = projectRoot?.trim();
  if (!root) return undefined;
  return repositoryIdentityService.resolve({ cwd: root }).key;
}

function projectScopedNamespace(
  caller: McpRuntimeCaller,
  session: SessionRecord | undefined,
  projectRoot: string | null,
): ContextNamespace {
  const sessionProjectId = session?.contextNamespace?.projectId?.trim();
  const callerProjectId = caller.namespace.projectId?.trim();
  const fallbackProjectId = fallbackProjectIdFromRoot(projectRoot);
  const projectId = sessionProjectId ?? callerProjectId ?? fallbackProjectId;
  const base = sessionProjectId ? (session?.contextNamespace ?? caller.namespace) : caller.namespace;
  if (!projectId) {
    return caller.isParticipantTurn ? { ...base, userId: caller.userId } : base;
  }
  const scope = base.scope === 'user_private' ? 'personal' : base.scope;
  const userId = caller.isParticipantTurn
    ? caller.userId
    : (base.userId?.trim() || caller.userId);
  return {
    ...base,
    scope,
    projectId,
    ...(scope === 'personal' || caller.isParticipantTurn ? { userId } : {}),
  };
}

function scopedCallerForDeps(caller: McpRuntimeCaller, deps: MemoryMcpToolDeps): McpRuntimeCaller {
  const sessions = deps.sendDeps?.listSessions ? deps.sendDeps.listSessions() : listStoredSessions();
  const session = caller.sessionName
    ? sessions.find((candidate) => candidate.name === caller.sessionName)
    : undefined;
  const scope = resolveRuntimeScope(caller, sessions);
  return {
    ...caller,
    namespace: projectScopedNamespace(caller, session, scope.projectRoot),
    projectName: scope.projectName,
    projectRoot: scope.projectRoot,
    serverId: scope.serverId,
  };
}

function resolveCronProjectName(caller: McpRuntimeCaller, deps: MemoryMcpToolDeps, args: Record<string, unknown>, toolName: string): string | ToolResult {
  const scopedCaller = scopedCallerForDeps(caller, deps);
  const callerProjectName = typeof scopedCaller.projectName === 'string' && scopedCaller.projectName.trim()
    ? scopedCaller.projectName.trim()
    : undefined;
  const requestedProjectName = stringArg(args, 'projectName');
  if (!callerProjectName) {
    return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, `${toolName} requires a project-scoped caller`);
  }
  if (requestedProjectName && requestedProjectName !== callerProjectName) {
    return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, `${toolName} cannot target a project outside the caller project`);
  }
  return callerProjectName;
}

function cronOptionsForCaller(caller: McpRuntimeCaller, deps: MemoryMcpToolDeps): CronMcpClientOptions | ToolResult {
  const runtimeServerId = typeof caller.serverId === 'string' && caller.serverId.trim()
    ? caller.serverId.trim()
    : undefined;
  return {
    ...(caller.isParticipantTurn && !deps.cronOptions?.loadSharedMachineAuthority
      ? { loadSharedMachineAuthority: async () => caller.participantAuthority ?? null }
      : {}),
    ...deps.cronOptions,
    ...(runtimeServerId ? { runtimeServerId } : {}),
  };
}

interface CronSelfBinding {
  scopedCaller: McpRuntimeCaller;
  projectName: string;
  targetRole: string;
  targetSessionName: string | null;
}

function isCronSelfBinding(value: CronSelfBinding | ToolResult): value is CronSelfBinding {
  return 'scopedCaller' in value && 'projectName' in value && 'targetRole' in value;
}

function resolveCronSelfBinding(caller: McpRuntimeCaller, deps: MemoryMcpToolDeps, toolName: string): CronSelfBinding | ToolResult {
  const scopedCaller = scopedCallerForDeps(caller, deps);
  const sessionName = scopedCaller.sessionName?.trim();
  if (!sessionName) return error(MCP_ERROR_REASONS.IDENTITY_REJECTED, `${toolName} requires a runtime-bound caller session`);
  const projectName = resolveCronProjectName(caller, deps, {}, toolName);
  if (typeof projectName !== 'string') return projectName;
  const sessions = deps.sendDeps?.listSessions ? deps.sendDeps.listSessions() : listStoredSessions();
  const session = sessions.find((candidate) => candidate.name === sessionName);
  if (session?.parentSession || sessionName.startsWith('deck_sub_')) {
    return { scopedCaller, projectName, targetRole: 'brain', targetSessionName: sessionName };
  }
  const role = session?.role ?? sessionName.match(/_(brain|w\d+)$/)?.[1];
  if (!role || !/^(brain|w\d+)$/.test(role)) {
    return error(MCP_ERROR_REASONS.IDENTITY_REJECTED, `${toolName} cannot resolve the current session role`);
  }
  return { scopedCaller, projectName, targetRole: role, targetSessionName: null };
}

interface CronListJob {
  id: string;
  name: string;
  cronExpr?: string;
  projectName: string;
  targetRole: string;
  targetSessionName: string | null;
  completionPolicy: CronCompletionPolicy;
  action?: CronAction;
}

function validateAgentCronScheduleInput(options: {
  cronExpr: string;
  timezone?: string;
  shortIntervalReason?: string;
}): ToolResult | null {
  const validation = validateCronScheduleWithSampler(
    () => sampleCronOccurrences(new Cron(options.cronExpr, options.timezone ? { timezone: options.timezone } : undefined)),
    MEMORY_MCP_CAPS.CRON_MIN_INTERVAL_MINUTES,
  );
  if ('error' in validation) {
    return error(
      MCP_ERROR_REASONS.VALIDATION_FAILED,
      validation.error === 'cron_interval_too_short'
        ? validation.message
        : 'invalid cron expression',
    );
  }
  const justification = checkAgentShortIntervalJustification({
    isAgentOrDaemon: true,
    intervalMs: validation.intervalMs,
    shortIntervalReason: options.shortIntervalReason,
  });
  if (!justification.ok) {
    return error(MCP_ERROR_REASONS.VALIDATION_FAILED, justification.message);
  }
  return null;
}

function cronJobsFromListBody(body: unknown): CronListJob[] {
  if (!body || typeof body !== 'object' || !Array.isArray((body as { jobs?: unknown }).jobs)) return [];
  return (body as { jobs: unknown[] }).jobs.flatMap((value) => {
    if (!value || typeof value !== 'object') return [];
    const row = value as Record<string, unknown>;
    const id = typeof row.id === 'string' ? row.id : '';
    const name = typeof row.name === 'string' ? row.name : '';
    const cronExpr = typeof row.cron_expr === 'string'
      ? row.cron_expr
      : typeof row.cronExpr === 'string' ? row.cronExpr : undefined;
    const projectName = typeof row.project_name === 'string'
      ? row.project_name
      : typeof row.projectName === 'string' ? row.projectName : '';
    const targetRole = typeof row.target_role === 'string'
      ? row.target_role
      : typeof row.targetRole === 'string' ? row.targetRole : '';
    const rawTargetSessionName = row.target_session_name ?? row.targetSessionName;
    const targetSessionName = typeof rawTargetSessionName === 'string' && rawTargetSessionName ? rawTargetSessionName : null;
    const completionPolicy = normalizeCronCompletionPolicy(row.completion_policy ?? row.completionPolicy);
    let action: CronAction | undefined;
    try {
      const rawAction = typeof row.action === 'string' ? JSON.parse(row.action) : row.action;
      if (rawAction && typeof rawAction === 'object' && typeof (rawAction as { type?: unknown }).type === 'string') {
        action = rawAction as CronAction;
      }
    } catch {
      action = undefined;
    }
    return id && name ? [{ id, name, cronExpr, projectName, targetRole, targetSessionName, completionPolicy, ...(action ? { action } : {}) }] : [];
  });
}

function cronJobTargetsSelf(job: CronListJob, binding: CronSelfBinding): boolean {
  if (job.projectName !== binding.projectName) return false;
  return binding.targetSessionName
    ? job.targetSessionName === binding.targetSessionName
    : job.targetSessionName === null && job.targetRole === binding.targetRole;
}

function defaultSelfCronName(message: string): string {
  const compact = message.replace(/\s+/g, ' ').trim();
  let name = '';
  for (const char of compact) {
    if ((name + char).length > 100) break;
    name += char;
  }
  return name;
}

function selfCronControlMetadata(jobId: string, completionPolicy: CronCompletionPolicy): Record<string, unknown> {
  const recurring = completionPolicy === CRON_COMPLETION_POLICY.RECURRING;
  return {
    preferredCronInterface: true,
    jobId,
    completionPolicy,
    controls: {
      update: { tool: MEMORY_MCP_TOOL_NAMES.CRON_UPDATE_SELF, args: { id: jobId } },
      cancel: {
        tool: MEMORY_MCP_TOOL_NAMES.CRON_CANCEL_SELF,
        args: { id: jobId },
        ...(recurring ? { forceRequired: true } : {}),
      },
    },
    lifecycleInstruction: recurring
      ? `This recurring job remains scheduled after each occurrence. Do not call ${MEMORY_MCP_TOOL_NAMES.CRON_CANCEL_SELF} after a successful run. Only an explicit user request may remove it, using force=true.`
      : `When the overall scheduled goal—not merely one occurrence—is complete, call ${MEMORY_MCP_TOOL_NAMES.CRON_CANCEL_SELF} with this jobId.`,
  };
}

function cronCompletionPolicyArg(value: unknown): CronCompletionPolicy | undefined | 'invalid' {
  if (value === undefined) return undefined;
  if (value === CRON_COMPLETION_POLICY.RECURRING || value === CRON_COMPLETION_POLICY.UNTIL_COMPLETE) return value;
  return 'invalid';
}

function cronResultJobId(result: { body?: unknown }, fallback?: string): string | undefined {
  if (result.body && typeof result.body === 'object') {
    const id = (result.body as Record<string, unknown>).id;
    if (typeof id === 'string' && id) return id;
  }
  return fallback;
}

function callerProjectId(caller: { namespace: Pick<ContextNamespace, 'projectId'> }): string | undefined {
  const projectId = caller.namespace.projectId?.trim();
  return projectId || undefined;
}

async function readIdentityFile(
  filePath: string,
  projectRoot: string | null,
  allowOutsideProject: boolean,
): Promise<string> {
  const requested = filePath.trim();
  if (!requested || (!isAbsolute(requested) && requested.split(/[\\/]+/u).includes('..'))) {
    throw new Error('identity_file_path_invalid');
  }
  const root = projectRoot ? await realpath(projectRoot) : null;
  if (!isAbsolute(requested) && !root) throw new Error('identity_file_path_invalid');
  const candidate = isAbsolute(requested) ? requested : resolve(root!, requested);
  if (root) {
    const rel = relative(root, candidate);
    const insideProject = !!rel && !rel.startsWith('..') && !isAbsolute(rel);
    if (!insideProject && !allowOutsideProject) throw new Error('identity_file_path_invalid');
  } else if (!allowOutsideProject) {
    throw new Error('identity_file_path_invalid');
  }
  const stat = await lstat(candidate);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > SESSION_IDENTITY_SOURCE_FILE_MAX_BYTES) {
    throw new Error('identity_file_invalid');
  }
  const exact = await realpath(candidate);
  if (root) {
    const exactRel = relative(root, exact);
    const exactInsideProject = !!exactRel && !exactRel.startsWith('..') && !isAbsolute(exactRel);
    if (!exactInsideProject && !allowOutsideProject) throw new Error('identity_file_path_invalid');
  }
  return readFile(exact, 'utf8');
}

const SEND_IDENTITY_ARG_ALLOWED_KEYS: ReadonlySet<string> = new Set(['content', 'filePath']);

async function parseSendIdentityArg(
  value: unknown,
  projectRoot: string | null,
): Promise<SendMessageAgentIdentity | undefined | 'invalid'> {
  if (value === undefined || value === null) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'invalid';
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !SEND_IDENTITY_ARG_ALLOWED_KEYS.has(key))) return 'invalid';
  const inline = typeof record.content === 'string' && record.content.trim() ? record.content : undefined;
  const filePath = typeof record.filePath === 'string' && record.filePath.trim() ? record.filePath.trim() : undefined;
  if (Boolean(inline) === Boolean(filePath)) return 'invalid';
  let content: string;
  try {
    if (filePath) {
      if (filePath.length > SESSION_IDENTITY_SOURCE_FILE_MAX_CHARS) return 'invalid';
      content = await readIdentityFile(filePath, projectRoot, true);
    } else {
      content = inline ?? '';
    }
  } catch {
    return 'invalid';
  }
  if (sessionIdentityContentError(content, SESSION_IDENTITY_SCOPES.SESSION)) return 'invalid';
  return {
    content: normalizeSessionIdentityContent(content),
    ...(filePath ? { sourceFile: filePath } : {}),
  };
}

function sendIdentityProjectRoot(
  caller: McpRuntimeCaller,
  sessions: SessionRecord[],
): string | null {
  const injectedRoot = caller.projectRoot?.trim();
  if (injectedRoot) return injectedRoot;
  if (!caller.sessionName) return null;
  const sessionRoot = sessions.find((session) => session.name === caller.sessionName)?.projectDir?.trim();
  return sessionRoot || null;
}

function canManageProjectionNamespace(
  projectionNamespace: ContextNamespace,
  callerNamespace: ContextNamespace,
  callerUserId: string,
  includeLegacyPersonalOwner = true,
): boolean {
  if (serializeContextNamespace(projectionNamespace) === serializeContextNamespace(callerNamespace)) return true;
  if (projectionNamespace.scope !== 'personal' || callerNamespace.scope !== 'personal') return false;
  if (!projectionNamespace.projectId || projectionNamespace.projectId !== callerNamespace.projectId) return false;
  if ((projectionNamespace.enterpriseId ?? undefined) !== (callerNamespace.enterpriseId ?? undefined)) return false;
  if ((projectionNamespace.workspaceId ?? undefined) !== (callerNamespace.workspaceId ?? undefined)) return false;
  const projectionUserId = projectionNamespace.userId?.trim();
  if (!projectionUserId || projectionUserId === LEGACY_DAEMON_LOCAL_USER_ID) {
    return includeLegacyPersonalOwner;
  }
  return projectionUserId === callerUserId;
}

async function resolveProjectionRefArg(
  args: Record<string, unknown>,
  namespace: ContextNamespace,
): Promise<string | ToolResult> {
  const projectionId = stringArg(args, 'projectionId');
  const ref = stringArg(args, 'ref');
  if (projectionId && ref) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'ref cannot be combined with projectionId');
  if (projectionId) return projectionId;
  if (!ref) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'projectionId or ref is required');
  const resolved = await resolveMemoryShortRefWithStore(ref, namespace);
  if (!resolved || resolved.kind !== 'projection') {
    return error(MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE, 'projection is not available in the caller namespace');
  }
  return resolved.id;
}

type MemoryRefTarget = { kind: 'projection' | 'observation'; id: string; namespace?: ContextNamespace };

async function resolveMemoryRefArg(
  args: Record<string, unknown>,
  namespace: ContextNamespace,
): Promise<MemoryRefTarget | ToolResult> {
  const projectionId = stringArg(args, 'projectionId');
  const observationId = stringArg(args, 'observationId');
  const ref = stringArg(args, 'ref');
  const count = (projectionId ? 1 : 0) + (observationId ? 1 : 0) + (ref ? 1 : 0);
  if (count > 1) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'provide at most one of projectionId, observationId, or ref');
  if (projectionId) return { kind: 'projection', id: projectionId };
  if (observationId) return { kind: 'observation', id: observationId };
  if (!ref) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'projectionId, observationId, or ref is required');
  const resolved = await resolveMemoryShortRefWithStore(ref, namespace);
  if (!resolved) {
    return error(MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE, 'memory is not available in the caller namespace');
  }
  return { kind: resolved.kind, id: resolved.id, ...(resolved.namespace ? { namespace: resolved.namespace } : {}) };
}

function isMemoryRefTarget(value: MemoryRefTarget | ToolResult): value is MemoryRefTarget {
  return typeof value === 'object' && value !== null && 'kind' in value && 'id' in value && !('status' in value && value.status === 'error');
}

async function loadManageableProjection(
  projectionId: string,
  scopedCaller: McpRuntimeCaller,
  getProcessedProjectionById: (id: string) => Promise<ProcessedContextProjection | undefined> | ProcessedContextProjection | undefined,
): Promise<ProcessedContextProjection | ToolResult> {
  const projectId = callerProjectId(scopedCaller);
  if (!projectId) return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, MEMORY_PROJECT_SCOPE_REASON.UNAVAILABLE);
  if (scopedCaller.isParticipantTurn && scopedCaller.userId === AMBIGUOUS_PARTICIPANT_ACTOR) {
    return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'participant identity is ambiguous');
  }
  return validateManageableProjection(await getProcessedProjectionById(projectionId), scopedCaller, projectId);
}

function validateManageableProjection(
  projection: ProcessedContextProjection | undefined,
  scopedCaller: McpRuntimeCaller,
  projectId: string,
): ProcessedContextProjection | ToolResult {
  if (
    !projection
    || !canManageProjectionNamespace(
      projection.namespace,
      scopedCaller.namespace,
      scopedCaller.userId,
      !scopedCaller.isParticipantTurn,
    )
  ) {
    return error(MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE, 'projection is not available in the caller namespace');
  }
  if (projection.namespace.projectId !== projectId) {
    return error(MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE, 'projection is not available in the caller project');
  }
  return projection;
}

async function checkObservationMutationScope(
  observation: ContextObservationRow,
  scopedCaller: McpRuntimeCaller,
): Promise<ToolResult | null> {
  const callerProj = callerProjectId(scopedCaller);
  const namespaces = await getContextStoreClient().run<ContextNamespaceRow[]>('listContextNamespaces', []);
  const ns = namespaces.find((n) => n.id === observation.namespaceId);
  if (callerProj && ns?.projectId && ns.projectId !== callerProj) {
    return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'observation is outside caller project');
  }
  if (scopedCaller.isParticipantTurn) {
    if (!scopedCaller.userId.trim() || scopedCaller.userId === AMBIGUOUS_PARTICIPANT_ACTOR) {
      return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'participant identity is ambiguous');
    }
    if (!ns || ns.userId !== scopedCaller.userId) {
      return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'observation is outside participant caller scope');
    }
  }
  return null;
}

function isToolResultValue(value: ProcessedContextProjection | ToolResult): value is ToolResult {
  return !('namespace' in value);
}

function pairChecklistTarget(caller: McpRuntimeCaller, sessions: readonly SessionRecord[], taskId?: string) {
  const store = getTaskPairStore();
  // Same project resolution as PAIR_LIST/PAIR_GET (pairCallerContext below):
  // a sub-session's effective project is its parent's, which can differ from
  // caller.namespace.projectId. Using the namespace value first (as this did
  // before) queries pairs stored under the wrong project string and silently
  // returns none -- "task pair not found" for a real participant.
  const record = sessions.find((session) => session.name === caller.sessionName);
  const project = (record ? resolveEffectiveProjectName(record, sessions) : undefined)
    ?? projectOfSession(caller.sessionName ?? '')
    ?? undefined;
  if (!project) return undefined;
  const candidates = taskId?.trim()
    ? store.listPairs(project).filter((pair) => pair.state.taskId === taskId.trim())
    : store.listActivePairs(project);
  return candidates.find((pair) => pair.state.executor === caller.sessionName || pair.state.auditor === caller.sessionName || pair.state.brain === caller.sessionName);
}

type PairChecklistAccess =
  | { status: 'ok'; pair: NonNullable<ReturnType<typeof pairChecklistTarget>> }
  | { status: 'forbidden'; pair: NonNullable<ReturnType<typeof pairChecklistTarget>> }
  | { status: 'missing' };

/** Resolve a pair read while preserving the distinction between an unknown
 * task and a real pair the caller is not allowed to inspect.  Participants
 * (including the executor and auditor) have the same read projection as the
 * Brain; callers outside the role slots get an actionable scope error rather
 * than the misleading "not found" response. */
function pairChecklistAccess(caller: McpRuntimeCaller, sessions: readonly SessionRecord[], taskId?: string): PairChecklistAccess {
  const pair = pairChecklistTarget(caller, sessions, taskId);
  if (pair) return { status: 'ok', pair };
  if (!taskId?.trim()) return { status: 'missing' };
  const record = sessions.find((session) => session.name === caller.sessionName);
  const project = (record ? resolveEffectiveProjectName(record, sessions) : undefined)
    ?? projectOfSession(caller.sessionName ?? '')
    ?? caller.projectName
    ?? caller.namespace?.projectId
    ?? undefined;
  const stored = project ? getTaskPairStore().getPair(project, taskId.trim()) : undefined;
  return stored ? { status: 'forbidden', pair: stored } : { status: 'missing' };
}

/** Authority may await the network: refresh both the metadata and role slots before reading/writing. */
function refreshPairChecklistAccess(caller: McpRuntimeCaller, previous: NonNullable<ReturnType<typeof pairChecklistTarget>>): PairChecklistAccess {
  const pair = getTaskPairStore().getPair(previous.project, previous.state.taskId);
  if (!pair) return { status: 'missing' };
  const role = taskPairRoleOf(pair.state, caller.sessionName ?? '');
  return role === 'other' || role === 'daemon' ? { status: 'forbidden', pair } : { status: 'ok', pair };
}

function pairAccessError(access: PairChecklistAccess, caller?: McpRuntimeCaller): ToolResult {
  if (access.status === 'forbidden') {
    const pair = access.pair.state;
    const callerName = caller?.sessionName;
    const isReassigned = callerName && (
      pair.previousAuditors?.includes(callerName)
      || pair.previousExecutors?.includes(callerName)
    );
    if (isReassigned) {
      return error(
        MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
        `session ${callerName} was reassigned from task pair ${pair.taskId} and is no longer an active participant (current executor: ${pair.executor}, auditor: ${pair.auditor})`,
      );
    }
    return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'only the project Brain or a current pair participant may query this task pair');
  }
  return error(MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE, 'task pair not found');
}

function isCallbackCallerAuthorized(
  caller: McpRuntimeCaller,
  record: CallbackTaskRecord,
  sessions: readonly SessionRecord[],
): boolean {
  const callerName = caller.sessionName?.trim();
  if (!callerName) return false;
  if (callerName === record.targetSession) {
    return true;
  }
  const callerRecord = sessions.find((s) => s.name === callerName);
  const targetRecord = sessions.find((s) => s.name === record.targetSession);
  const callerProject = callerRecord
    ? resolveEffectiveProjectName(callerRecord, sessions)
    : (caller.projectName ?? projectOfSession(callerName));
  const targetProject = targetRecord
    ? resolveEffectiveProjectName(targetRecord, sessions)
    : projectOfSession(record.targetSession);
  const isBrain = callerRecord?.role === 'brain'
    || (!callerRecord && !!callerProject && callerName === projectBrainSession(callerProject));
  if (!isBrain) return false;
  if (callerRecord?.projectDir && callerRecord.projectDir === record.scopeKey) {
    return true;
  }
  if (callerProject && callerProject === record.scopeKey) {
    return true;
  }
  if (callerProject && targetProject && callerProject === targetProject) {
    return true;
  }
  return false;
}

function pairChecklistView(pair: ReturnType<typeof pairChecklistTarget>) {
  if (!pair) return undefined;
  const markdown = pair.state.brief ?? '';
  const resourceClaims = getTaskPairStore().listResourceClaimsForPair(pair.project, pair.state.taskId);
  return { taskId: pair.state.taskId, scheduling: pair.state.scheduling ?? null, title: pair.state.title ?? null, markdown, status: pair.state.status, executor: pair.state.executor, auditor: pair.state.auditor, brain: pair.state.brain, round: pair.state.round, flags: pair.state.flags, blocking: pair.state.blocking, previousAuditors: pair.state.previousAuditors, previousExecutors: pair.state.previousExecutors ?? [], capCounts: pair.state.capCounts, workspaceKind: pair.state.workspaceKind, lastVerdict: pair.state.lastVerdict, createdAt: pair.state.createdAt, updatedAt: pair.state.updatedAt, workspace: pair.state.workspace, material: pair.state.material, output: pair.state.output, resourceClaims, resourceCleanup: pair.state.resourceCleanup ?? null, ...taskPairChecklistCounts(markdown) };
}

function savePairBrief(pair: NonNullable<ReturnType<typeof pairChecklistTarget>>, markdown: string, writer: string) {
  const store = getTaskPairStore();
  const previous = pair.state;
  const saved = store.patchPairMetadata(pair.project, previous.taskId, writer, { brief: markdown }, Date.now());
  if (!saved) return undefined;
  const next = saved.state;
  const eventId = `pair-brief:${pair.state.taskId}:${randomUUID()}`;
  const role = taskPairRoleOf(previous, writer);
  store.recordEvent({ id: eventId, project: pair.project, taskId: pair.state.taskId, writer, role, verb: 'BRIEF_UPDATED', attrs: {}, effect: 'brief_updated', unusual: false, source: 'mcp', fromStatus: previous.status, toStatus: next.status, at: next.updatedAt });
  emitTaskPairDaemonEvent(next, { eventId, verb: 'BRIEF_UPDATED', effect: 'brief_updated', source: 'mcp', fromStatus: previous.status, toStatus: next.status, unusual: false });
  return saved;
}

function createSendSessionsLoader(caller: McpRuntimeCaller, deps: MemoryMcpToolDeps): () => Promise<SessionRecord[]> {
  let lastGoodSendSessions: SessionRecord[] | null = null;
  return async (): Promise<SessionRecord[]> => {
    // Keep the in-memory directory before disk refresh. A valid but stale
    // sessions.json snapshot can omit one live SDK/tmux session without being
    // empty or malformed; replacing the whole store made that target vanish
    // from both list and send until a later writer restored it.
    const beforeRefresh = deps.sendDeps?.listSessions
      ? []
      : listStoredSessions();
    if (!deps.sendDeps?.listSessions) await loadStore({ probe: false });
    const current = deps.sendDeps?.listSessions
      ? deps.sendDeps.listSessions()
      : listStoredSessions();
    const priorCandidates = [...beforeRefresh, ...(lastGoodSendSessions ?? [])];
    const selected = await mergeAuthoritativelyActiveSendSessions(
      current,
      priorCandidates,
      deps.sendDeps?.isSessionAuthoritativelyActive ?? defaultSessionAuthorityActive,
    );
    if (hasSendCaller(caller, selected) || sendVisibleSiblingCount(caller, selected) > 0) {
      lastGoodSendSessions = selected;
    }
    return selected;
  };
}

interface TrustedEnterpriseDelegationCreateContext {
  dispatchId: string;
}

const PAIR_CREATE_EXECUTION_POOL_RECOMMENDATION_TIMEOUT_MS = 2_000;
const PAIR_CREATE_COLLAB_SCAN_TIMEOUT_MS = 1_200;
const PAIR_CREATE_COLLAB_SCAN_CACHE_TTL_MS = 15_000;

export interface PairCollabProviderQuotaSummary {
  agentType: string;
  groupLabel?: string;
  sevenDayUsedPercent: number | null;
  fiveHourUsedPercent: number | null;
}

export interface PairCollabNodeSummary {
  serverId: string;
  serverName: string;
  online?: boolean;
  brainSession: string | null;
  projectDir: string | null;
  sevenDayUsedPercent: number | null;
  providers: PairCollabProviderQuotaSummary[];
}

export interface PairCollabPeersSummary {
  self: PairCollabNodeSummary;
  peers: PairCollabNodeSummary[];
}

export interface PairCollabIdentitySyncResult {
  synced: boolean;
  changed?: boolean;
  peersCount: number;
  reason?: string;
}

function summarizeServerSevenDayQuota(quotaSummary: CollabServerQuotaSummary | null | undefined): {
  avgSevenDayUsedPercent: number | null;
  maxSevenDayUsedPercent: number | null;
  sortRank: number;
  providers: PairCollabProviderQuotaSummary[];
} {
  const rawProviders = Array.isArray(quotaSummary?.providers) ? quotaSummary.providers : [];
  const providers: PairCollabProviderQuotaSummary[] = rawProviders
    .map((entry) => ({
      agentType: entry.agentType,
      ...(entry.groupLabel ? { groupLabel: entry.groupLabel } : {}),
      sevenDayUsedPercent: typeof entry.sevenDayUsedPercent === 'number' && Number.isFinite(entry.sevenDayUsedPercent)
        ? entry.sevenDayUsedPercent
        : null,
      fiveHourUsedPercent: typeof entry.fiveHourUsedPercent === 'number' && Number.isFinite(entry.fiveHourUsedPercent)
        ? entry.fiveHourUsedPercent
        : null,
    }))
    .sort((a, b) => {
      const cmp = a.agentType.localeCompare(b.agentType);
      return cmp !== 0 ? cmp : (a.groupLabel ?? '').localeCompare(b.groupLabel ?? '');
    });
  const values = providers
    .map((entry) => entry.sevenDayUsedPercent)
    .filter((v): v is number => v !== null);
  if (values.length === 0) {
    return { avgSevenDayUsedPercent: null, maxSevenDayUsedPercent: null, sortRank: Number.POSITIVE_INFINITY, providers };
  }
  const sum = values.reduce((acc, v) => acc + v, 0);
  const avg = Math.round((sum / values.length) * 10) / 10;
  const max = Math.max(...values);
  return { avgSevenDayUsedPercent: avg, maxSevenDayUsedPercent: max, sortRank: avg, providers };
}

function renderCollabTopologyMarkdown(nodes: readonly PairCollabNodeSummary[]): string {
  const byServerId = new Map<string, PairCollabNodeSummary>();
  for (const node of nodes) {
    if (!node.serverId) continue;
    const prev = byServerId.get(node.serverId);
    if (!prev || (!prev.brainSession && node.brainSession)) {
      byServerId.set(node.serverId, node);
    }
  }
  const ordered = [...byServerId.values()].sort((a, b) => a.serverId.localeCompare(b.serverId));
  return [
    '## Cross-Machine Collaboration Topology',
    'Online machines sharing this project (use `collab_send` when targeting a different `serverId`; use `send_im_message` when targeting the same `serverId` — `collab_send` rejects same-server targets):',
    ...ordered.map((node) => (
      `- ${node.serverName} (\`serverId=${node.serverId}\`) | brain: \`${node.brainSession ?? 'none'}\` | dir: \`${node.projectDir ?? 'unknown'}\``
    )),
    'Multi-machine 7d-quota balance: ordering on one machine authorizes only that machine by default. Inspect live `7d` usage (`pair_create.collabPeers` / `collab_list_targets`); if cross-machine/cross-account participation is not yet authorized in `project` identity (or new unconfirmed peers appear), ask the user once to confirm which scanned servers/accounts may participate, save the approved list into `project` identity via clean deduplicated, conflict-resolved overwrite preserving core semantics (no append; do not over-compress; preserve unrelated user rules and marked blocks; if `localOverride` may mask the synced `project` profile, call `session_identity_get` once before overwriting synced), and give a brief notice; once authorized, automatically route parallel/independent/heavy workstreams to lower-7d-usage authorized machines without asking again (`5h` is short-term burst only).',
  ].join('\n');
}

function createCollabSupportHelpers(
  caller: McpRuntimeCaller,
  deps: MemoryMcpToolDeps = {},
  knownServerIdsByActorAndName: Map<string, Map<string, string>> = new Map(),
) {
  const resolveActorScopeKey = async (): Promise<string> => {
    if (caller.participantAuthority?.trim()) {
      return `auth:${caller.participantAuthority.trim()}`;
    }
    try {
      const loaded = await deps.collabDeps?.clientDeps?.loadSharedMachineAuthority?.();
      if (typeof loaded === 'string' && loaded.trim()) {
        return `auth:${loaded.trim()}`;
      }
    } catch {
      return 'transient';
    }
    return caller.isParticipantTurn ? 'participant' : 'owner';
  };
  const getKnownServerIdsMap = (actorKey: string): Map<string, string> => {
    let map = knownServerIdsByActorAndName.get(actorKey);
    if (!map) {
      map = new Map<string, string>();
      knownServerIdsByActorAndName.set(actorKey, map);
    }
    return map;
  };
  const isOwnerScopeForLocalQuota = async (): Promise<boolean> => {
    if (caller.isParticipantTurn === true || Boolean(caller.participantAuthority?.trim())) {
      return false;
    }
    if (deps.collabDeps?.isOwnerTurnAuthority) {
      try {
        return await deps.collabDeps.isOwnerTurnAuthority();
      } catch {
        return false;
      }
    }
    if (deps.participantTurnRequired) {
      try {
        return !(await deps.participantTurnRequired());
      } catch {
        return false;
      }
    }
    if (deps.collabDeps?.hasParticipantSharedMachineAuthority) {
      try {
        return !(await deps.collabDeps.hasParticipantSharedMachineAuthority());
      } catch {
        return false;
      }
    }
    return true;
  };
  const resolveCallerProjectHint = (): string | null => (
    caller.projectName?.trim() || extractProjectBasename(caller.projectRoot) || null
  );
  const resolveCallerProjectRootHint = (): string | null => (
    caller.projectRoot?.trim() || null
  );
  const authorityOption = () => (
    caller.participantAuthority ? { sharedMachineAuthority: caller.participantAuthority } : {}
  );
  const assertCollabAllowed = (): ToolResult | null => {
    if (deps.nodeRole === NODE_ROLE.CONTROLLED) {
      return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, `${COLLAB_ERRORS.CONTROLLED_BLOCKED}: cross-machine collaboration requires a FULL daemon`);
    }
    return null;
  };
  const mapCollabError = (err: unknown): ToolResult => {
    if (err instanceof CollabClientError) {
      let reason: MCPErrorReason = MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
      if (
        err.code === COLLAB_ERRORS.PARTICIPANT_FORBIDDEN
        || err.code === COLLAB_ERRORS.SOURCE_SHARED_BLOCKED
        || err.code === COLLAB_ERRORS.TARGET_SHARED_BLOCKED
        || err.code === COLLAB_ERRORS.CONTROLLED_BLOCKED
      ) {
        reason = MCP_ERROR_REASONS.SCOPE_FORBIDDEN;
      } else if (err.code === COLLAB_ERRORS.TARGET_NOT_FOUND) {
        reason = MCP_ERROR_REASONS.MACHINE_NOT_FOUND;
      } else if (err.code === COLLAB_ERRORS.TARGET_AMBIGUOUS) {
        reason = MCP_ERROR_REASONS.MACHINE_AMBIGUOUS;
      } else if (
        err.code === COLLAB_ERRORS.SESSION_NOT_FOUND
        || err.code === COLLAB_ERRORS.SESSION_AMBIGUOUS
        || err.code === COLLAB_ERRORS.TARGET_OFFLINE
        || err.code === COLLAB_ERRORS.TIMEOUT
      ) {
        reason = MCP_ERROR_REASONS.TARGET_UNAVAILABLE;
      } else if (err.code === COLLAB_ERRORS.BODY_TOO_LARGE || err.code === COLLAB_ERRORS.INVALID_REQUEST || err.code === COLLAB_ERRORS.IDEMPOTENCY_CONFLICT) {
        reason = MCP_ERROR_REASONS.VALIDATION_FAILED;
      }
      const candidateSuffix = err.candidates && err.candidates.length > 0
        ? ` (candidates: ${err.candidates.map((c) => c.name).join(', ')})`
        : '';
      return error(reason, `${err.code}: ${err.message}${candidateSuffix}`);
    }
    return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, err instanceof Error ? err.message : String(err));
  };

  const fetchEnrichedCollabTargets = async (params: {
    project?: string;
    sameProjectOnly: boolean;
    server?: string;
    includeOffline: boolean;
  }): Promise<CollabListTargetsResponse> => {
    const listFn = deps.collabDeps?.listTargets ?? clientCollabListTargets;
    const res = await listFn({
      ...(params.project ? { project: params.project } : {}),
      callerProject: resolveCallerProjectHint(),
      callerProjectRoot: resolveCallerProjectRootHint(),
      sameProjectOnly: params.sameProjectOnly,
      includeOffline: params.includeOffline,
      ...(params.server ? { server: params.server } : {}),
      ...authorityOption(),
    }, deps.collabDeps?.clientDeps);
    const rawServers = Array.isArray(res?.servers) ? res.servers : [];
    const actorKey = await resolveActorScopeKey();
    const knownServerIdsByName = getKnownServerIdsMap(actorKey);
    const seenIdsByName = new Map<string, Set<string>>();
    for (const entry of rawServers) {
      const nameKey = entry.serverName?.trim().toLowerCase();
      const idVal = entry.serverId?.trim();
      if (!nameKey || !idVal) continue;
      const set = seenIdsByName.get(nameKey) ?? new Set<string>();
      set.add(idVal);
      seenIdsByName.set(nameKey, set);
    }
    for (const [nameKey, ids] of seenIdsByName) {
      if (ids.size === 1) {
        knownServerIdsByName.set(nameKey, [...ids][0]!);
      } else {
        knownServerIdsByName.delete(nameKey);
      }
    }
    const allowLocalQuotaEnrichment = await isOwnerScopeForLocalQuota();
    const localObservations: CollabQuotaObservationInput[] = [];
    if (allowLocalQuotaEnrichment) {
      const localSessions = deps.sendDeps?.listSessions ? deps.sendDeps.listSessions() : listStoredSessions();
      for (const s of localSessions) {
        if (!s || isIncognitoSessionName(s.name)) continue;
        if (s.state === 'stopped') continue;
        if (s.executionCloneMetadata?.kind === EXECUTION_CLONE_KIND) continue;
        if (isKnownTestSessionLike({ name: s.name, projectName: s.projectName, projectDir: s.projectDir })) continue;
        if (!s.quotaLabel && !s.quotaUsageLabel && !s.quotaMeta) continue;
        localObservations.push({
          agentType: s.agentType,
          quotaLabel: s.quotaLabel ?? null,
          quotaUsageLabel: s.quotaUsageLabel ?? null,
          quotaMeta: s.quotaMeta ?? null,
          sessionUpdatedAt: s.updatedAt ?? null,
        });
      }
    }
    const localSummaryNowMs = Date.now();
    let selfServer: CollabSelfServerSummary | null | undefined = res.selfServer;
    if (selfServer && localObservations.length > 0) {
      const existingSummary = selfServer.quotaSummary;
      if (!existingSummary || existingSummary.providers.length === 0) {
        selfServer = {
          ...selfServer,
          quotaSummary: buildCollabServerQuotaSummary(localObservations, localSummaryNowMs),
        };
      } else {
        const existingKeys = new Set(
          existingSummary.providers.map((entry) => `${entry.agentType}\0${entry.groupId ?? ''}`),
        );
        const localSummary = buildCollabServerQuotaSummary(localObservations, localSummaryNowMs);
        const missingLocal = localSummary.providers.filter(
          (entry) => !existingKeys.has(`${entry.agentType}\0${entry.groupId ?? ''}`),
        );
        if (missingLocal.length > 0) {
          selfServer = {
            ...selfServer,
            quotaSummary: {
              providers: [...existingSummary.providers, ...missingLocal].sort((a, b) => {
                const agentCmp = a.agentType.localeCompare(b.agentType);
                return agentCmp !== 0 ? agentCmp : (a.groupId ?? '').localeCompare(b.groupId ?? '');
              }),
              updatedAt: existingSummary.updatedAt ?? localSummary.updatedAt ?? null,
            },
          };
        }
      }
    } else if (!selfServer && localObservations.length > 0) {
      const creds = await (deps.collabDeps?.clientDeps?.loadCredential ?? loadDaemonCredential)();
      selfServer = {
        serverId: creds?.serverId ?? 'local',
        serverName: 'self',
        quotaSummary: buildCollabServerQuotaSummary(localObservations, localSummaryNowMs),
      };
    }
    return {
      sameProjectOnly: res.sameProjectOnly,
      filterProject: res.filterProject,
      ...(selfServer !== undefined ? { selfServer } : {}),
      servers: rawServers,
    };
  };

  const resolveCollabCacheActorScope = async (): Promise<{ actorKey: string; cacheEligible: boolean }> => {
    const [actorKey, isOwner] = await Promise.all([resolveActorScopeKey(), isOwnerScopeForLocalQuota()]);
    return {
      actorKey,
      cacheEligible: actorKey === 'owner' && isOwner,
    };
  };

  return {
    resolveActorScopeKey,
    resolveCollabCacheActorScope,
    getKnownServerIdsMap,
    isOwnerScopeForLocalQuota,
    resolveCallerProjectHint,
    resolveCallerProjectRootHint,
    authorityOption,
    assertCollabAllowed,
    mapCollabError,
    fetchEnrichedCollabTargets,
  };
}

function createIdentitySupportHelpers(
  caller: McpRuntimeCaller,
  sendSessions: () => Promise<SessionRecord[]>,
  deps: MemoryMcpToolDeps = {},
) {
  const identityOptions = deps.identityClientOptions ?? {};
  const identityGet = deps.getIdentityProfile ?? getSessionIdentityProfile;
  const identityGetEffective = deps.getEffectiveIdentityProfiles ?? getEffectiveSessionIdentityProfiles;
  const identitySet = deps.setIdentityProfile ?? setSessionIdentityProfile;
  const identityClear = deps.clearIdentityProfile ?? clearSessionIdentityProfile;
  const resolveIsSharedHost = async (): Promise<boolean> => {
    try {
      if (deps.isSharedHost) {
        return Boolean(await deps.isSharedHost());
      }
      return (await resolveBoundHostIdentityRestricted()).restricted;
    } catch {
      return true;
    }
  };
  const identityApply = deps.applyEffectiveIdentity ?? (async (sessionName, prompt, options) => {
    const { applyEffectiveSessionIdentity } = await import('../agent/session-manager.js');
    return applyEffectiveSessionIdentity(sessionName, prompt, options);
  });

  const identityScopeKey = (scope: SessionIdentityScope, target: SessionRecord, taskId?: string): string => {
    if (scope === SESSION_IDENTITY_SCOPES.USER) return '';
    if (scope === SESSION_IDENTITY_SCOPES.PROJECT) {
      return sessionIdentityProjectKey({ contextNamespace: target.contextNamespace, project: target.projectName });
    }
    if (scope === SESSION_IDENTITY_SCOPES.PAIR) {
      if (taskId?.trim()) return sessionIdentityPairKey(taskId);
      return '';
    }
    return sessionIdentitySessionKey(caller.serverId ?? 'local', target.name);
  };

  const identityProjectScopeKey = (target: SessionRecord, localOverride = false): string => {
    const baseKey = identityScopeKey(SESSION_IDENTITY_SCOPES.PROJECT, target);
    if (!localOverride || !baseKey || !isCanonicalProjectIdentityKey(baseKey)) return baseKey;
    return sessionIdentityLocalProjectOverrideKey(caller.serverId ?? 'local', baseKey);
  };

  const refreshIdentityTarget = async (target: SessionRecord, explicitPairTaskId?: unknown) => {
    try {
      const pairTaskId = typeof explicitPairTaskId === 'string' && explicitPairTaskId.trim()
        ? explicitPairTaskId.trim()
        : (await defaultActivePairTaskIdForSession(target.name));
      const effective = await identityGetEffective({
        projectKey: identityScopeKey(SESSION_IDENTITY_SCOPES.PROJECT, target),
        sessionKey: identityScopeKey(SESSION_IDENTITY_SCOPES.SESSION, target),
        ...(pairTaskId ? { pairKey: sessionIdentityPairKey(pairTaskId) } : {}),
      }, identityOptions);
      if (effective.status !== 'ok') {
        return { status: 'error' as const, target: target.name, state: 'stale' as const, error: effective.message };
      }
      const prompt = renderSessionIdentityProfiles(effective.profiles);
      const applied = await identityApply(target.name, prompt, { refresh: true });
      if (!applied.applied) {
        return { status: 'skipped' as const, target: target.name, reason: 'session became unavailable before refresh' };
      }
      return {
        status: applied.refreshPending ? 'pending' as const : 'applied' as const,
        target: target.name,
        runtimeType: applied.runtimeType ?? target.runtimeType ?? 'process',
        ...(applied.refreshPending ? { reason: 'process runtime applies identity on its next turn' } : {}),
      };
    } catch (err) {
      return {
        status: 'error' as const,
        target: target.name,
        state: 'stale' as const,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const sessionScopeSubSessions = async (target: SessionRecord): Promise<SessionRecord[]> => {
    const sessions = await sendSessions();
    return sessions.filter((session) => session.state !== 'stopped' && session.parentSession === target.name);
  };

  const affectedIdentitySessions = async (
    scope: SessionIdentityScope,
    target: SessionRecord,
    all: boolean,
    pair?: NonNullable<ReturnType<ReturnType<typeof getTaskPairStore>['getPair']>>,
  ): Promise<SessionRecord[]> => {
    if (scope === SESSION_IDENTITY_SCOPES.PAIR) {
      const sessions = await sendSessions();
      let pairRecord = pair;
      if (!pairRecord) {
        const activeTaskId = await defaultActivePairTaskIdForSession(target.name);
        if (activeTaskId) {
          const project = resolveEffectiveProjectName(target, sessions) ?? target.projectName;
          pairRecord = getTaskPairStore().getPair(project, activeTaskId) ?? undefined;
        }
      }
      if (pairRecord) {
        const participantNames = [pairRecord.state.executor, pairRecord.state.auditor].filter((name): name is string => Boolean(name));
        const matched = sessions.filter((session) => session.state !== 'stopped' && participantNames.includes(session.name));
        if (matched.length > 0) return matched;
      }
      return [target];
    }
    if (!all) return [target];
    if (scope === SESSION_IDENTITY_SCOPES.SESSION) return [target, ...(await sessionScopeSubSessions(target))];
    const sessions = await sendSessions();
    if (scope === SESSION_IDENTITY_SCOPES.USER) return sessions.filter((session) => session.state !== 'stopped');
    const targetProjectKey = identityScopeKey(SESSION_IDENTITY_SCOPES.PROJECT, target);
    return sessions.filter((session) => session.state !== 'stopped'
      && identityScopeKey(SESSION_IDENTITY_SCOPES.PROJECT, session) === targetProjectKey);
  };

  const refreshAffectedIdentities = async (
    scope: SessionIdentityScope,
    target: SessionRecord,
    all: boolean,
    pair?: NonNullable<ReturnType<ReturnType<typeof getTaskPairStore>['getPair']>>,
  ) => {
    const affected = await affectedIdentitySessions(scope, target, all, pair);
    return Promise.all(affected.map((session) => refreshIdentityTarget(session, pair?.state.taskId)));
  };
  const refreshedTargetNames = (results: readonly { status: string; target?: string }[]) => results
    .filter((item) => (item.status === 'applied' || item.status === 'pending') && item.target)
    .map((item) => item.target!);

  const defaultIdentityRefreshAll = (scope: SessionIdentityScope): boolean => scope !== SESSION_IDENTITY_SCOPES.SESSION;

  return {
    identityOptions,
    identityGet,
    identityGetEffective,
    identitySet,
    identityClear,
    identityApply,
    refreshIdentityTarget,
    identityScopeKey,
    identityProjectScopeKey,
    sessionScopeSubSessions,
    refreshAffectedIdentities,
    refreshedTargetNames,
    defaultIdentityRefreshAll,
    resolveIsSharedHost,
  };
}

export interface PairCreateExecutionPoolRecommendation {
  configured: false;
  recommendedPresets: ExecutionPoolRecommendationPreset[];
  brainModelHint?: string;
  guidance: string;
}

function runWithCancellationTimeout<T>(
  timeoutMs: number,
  work: (isExpired: () => boolean) => Promise<T>,
): Promise<T | undefined> {
  let expired = false;
  const isExpired = () => expired;
  if (!(timeoutMs > 0)) {
    return Promise.resolve().then(() => work(isExpired)).catch(() => undefined);
  }
  return new Promise<T | undefined>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      expired = true;
      if (settled) return;
      settled = true;
      resolve(undefined);
    }, timeoutMs);
    timer.unref?.();
    Promise.resolve()
      .then(() => work(isExpired))
      .then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(undefined);
        },
      );
  });
}

function withBoundedRecommendationTimeout<T>(work: () => Promise<T>, timeoutMs: number): Promise<T | null> {
  if (!(timeoutMs > 0)) {
    return Promise.resolve().then(work).catch(() => null);
  }
  return new Promise<T | null>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(null);
    }, timeoutMs);
    timer.unref?.();
    Promise.resolve()
      .then(work)
      .then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(null);
        },
      );
  });
}

function createPairSupportHelpers(
  caller: McpRuntimeCaller,
  sendSessions: () => Promise<SessionRecord[]>,
  deps: MemoryMcpToolDeps = {},
  sharedHelpers?: {
    collabHelpers?: ReturnType<typeof createCollabSupportHelpers>;
    identityHelpers?: ReturnType<typeof createIdentitySupportHelpers>;
  },
) {
  const collabHelpers = sharedHelpers?.collabHelpers ?? createCollabSupportHelpers(caller, deps);
  const identityHelpers = sharedHelpers?.identityHelpers ?? createIdentitySupportHelpers(caller, sendSessions, deps);
  const collabScanCache = new Map<string, { expiresAt: number; response: CollabListTargetsResponse }>();
  const pairCallerContext = async (): Promise<
    { status: 'ok'; project: string; sessions: SessionRecord[] } | { status: 'error'; result: ToolResult }
  > => {
    if (!caller.sessionName) return { status: 'error', result: error(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'bound caller session is unavailable') };
    const sessions = await sendSessions();
    const record = sessions.find((session) => session.name === caller.sessionName);
    if (!record) return { status: 'error', result: error(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'live caller session is unavailable') };
    const project = resolveEffectiveProjectName(record, sessions) ?? record.projectName;
    if (!project) return { status: 'error', result: error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'caller project is unavailable') };
    return { status: 'ok', project, sessions };
  };

  /** What the Brain can expect of a pair in this project: the supervision setting, whether the daemon watches it, and what that means. */
  const supervisionFields = (project: string): { supervision: 'on' | 'off'; heartbeat: boolean; supervisionNote?: string } => {
    const status = taskPairSupervisionStatus(project);
    return { ...status, ...(status.heartbeat ? {} : { supervisionNote: TASK_PAIR_MANUAL_MODE_NOTE }) };
  };

  /** The pair's assigned sessions that are not a live participant right now (missing from the store, stopped, errored, no runtime), by name. */
  const pairParticipantsNotLive = (state: { executor?: string; auditor?: string }): Array<{ role: 'executor' | 'auditor'; session: string; problem: string }> => {
    const problems: Array<{ role: 'executor' | 'auditor'; session: string; problem: string }> = [];
    for (const [role, session] of [['executor', state.executor], ['auditor', state.auditor]] as const) {
      if (!session || session === TASK_PAIR_NO_AUDITOR) continue;
      // Existing and restored sessions may restore their runtime lazily on the first delivery, so only existence and state are demanded here;
      // a session this call created had its runtime verified when it was created.
      const problem = pairSessionNotLiveReason(getSession(session), () => true);
      if (problem) problems.push({ role, session, problem });
    }
    return problems;
  };

  const sessionNotLiveError = (taskId: string, problems: ReturnType<typeof pairParticipantsNotLive>, extra: Record<string, unknown> = {}): ToolResult => ({
    ...error(
      MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
      `session_not_live: ${problems.map((entry) => `${entry.role} ${entry.session}: ${entry.problem}`).join('; ')}`,
    ),
    failure: 'session_not_live',
    taskId,
    sessionsNotLive: problems,
    ...extra,
  });

  /** A pair that was persisted but whose sessions turned out not to be live: cancelled (never left "dispatched" at a missing session), created sessions removed. */
  const cancelPairNotLive = async (
    project: string,
    brainName: string,
    taskId: string,
    eventId: string,
    problems: ReturnType<typeof pairParticipantsNotLive>,
    created: readonly import('./task-pairs/session-creation.js').CreatedPairSession[],
    options: { clearPairIdentity?: boolean } = {},
  ): Promise<ToolResult> => {
    let cancelled = false;
    try {
      cancelled = !!taskPairService.applyMarker({
        project, writer: brainName,
        marker: { verb: 'CANCEL', knownVerb: 'CANCEL', taskId, attrs: {} },
        source: 'mcp', eventId: `${eventId}:cancel-not-live`,
      });
    } catch (cancelError) {
      logger.warn({ err: cancelError, taskId }, 'pair_create: could not cancel a pair whose sessions are not live');
    }
    if (options.clearPairIdentity) {
      await identityHelpers.identityClear(
        SESSION_IDENTITY_SCOPES.PAIR,
        sessionIdentityPairKey(taskId),
        undefined,
        identityHelpers.identityOptions,
      ).catch(() => {});
    }
    await discardCreatedPairSessions(created);
    return sessionNotLiveError(taskId, problems, { pairCancelled: cancelled, nothingDispatched: true });
  };

  const openPairParticipantConflict = (
    sessionName: string,
    currentTaskId: string,
    dependencies: readonly string[] = [],
  ): { taskId: string; status: string; role: 'executor' | 'auditor' } | undefined => {
    const conflict = getTaskPairStore().findOpenPairParticipantConflict(sessionName, {
      exceptTaskId: currentTaskId,
      dependsOn: dependencies,
    });
    return conflict
      ? { taskId: conflict.pair.state.taskId, status: conflict.pair.state.status, role: conflict.role }
      : undefined;
  };

  const openPairReuseError = (
    role: 'executor' | 'auditor',
    sessionName: string,
    conflict: { taskId: string; status: string; role: 'executor' | 'auditor' },
  ): ToolResult => error(
    MCP_ERROR_REASONS.VALIDATION_FAILED,
    `${role} ${sessionName} is already assigned as ${conflict.role} in open pair ${conflict.taskId} (status: ${conflict.status}). Omit executor/auditor so the configured execution pool selects free idle sessions, or pick an idle session with inOpenPair=false.`,
  );

  const refreshPairParticipantsViaIdentityHelpers = async (
    pair: NonNullable<ReturnType<ReturnType<typeof getTaskPairStore>['getPair']>>,
    options: { sessionMap?: ReadonlyMap<string, SessionRecord>; requireStoredProfile?: boolean } = {},
  ): Promise<void> => {
    if (pair.state.status === 'queued' || isTerminalTaskPairStatus(pair.state.status)) return;
    if (options.requireStoredProfile !== false) {
      const pairProfile = await getLocalSessionIdentityProfile(
        SESSION_IDENTITY_SCOPES.PAIR,
        sessionIdentityPairKey(pair.state.taskId),
      ).catch(() => null);
      if (!pairProfile) return;
    }
    const participantRecords = [...new Set(
      [pair.state.executor, pair.state.auditor]
        .filter((name): name is string => Boolean(name) && name !== TASK_PAIR_NO_AUDITOR),
    )]
      .map((name) => options.sessionMap?.get(name) ?? getSession(name))
      .filter((record): record is SessionRecord => Boolean(record) && record!.state !== 'stopped');
    if (participantRecords.length === 0) return;
    await Promise.all(
      participantRecords.map((record) => identityHelpers.refreshIdentityTarget(record, pair.state.taskId)),
    ).catch((err) => {
      logger.warn({ err, taskId: pair.state.taskId }, 'pair_create: failed to refresh initial pairIdentity');
    });
  };

  const deliverStructuredPairBriefs = async (project: string, taskId: string, requestEventId: string) => {
    return runExclusive(`pair-brief-delivery:${project}:${taskId}:${requestEventId}`, async () => {
      const store = getTaskPairStore();
      if (store.getPair(project, taskId)?.state.status === 'queued') return [];
      const finalDeliveryEffects = ['sent', 'queued', 'skipped_pending'] as const;
      const retryRoles = new Set<'executor' | 'auditor'>();
      for (const role of ['executor', 'auditor'] as const) {
        const deliveryEvent = store.getEventById(`${requestEventId}:delivery:${role}`);
        const matchesDelivery = deliveryEvent !== null
          && deliveryEvent.project === project
          && deliveryEvent.taskId === taskId
          && deliveryEvent.verb === TASK_PAIR_MCP_DELIVERY_EVENT
          && deliveryEvent.attrs.requestEventId === requestEventId
          && deliveryEvent.attrs.role === role;
        const status = matchesDelivery ? deliveryEvent.attrs.status : undefined;
        if (!status || !(finalDeliveryEffects as readonly string[]).includes(status)) {
          retryRoles.add(role);
        }
      }
      if (retryRoles.size === 0) return [];
      const receipts = await taskPairService.briefParticipantsWithReceipts(project, taskId, retryRoles);
      for (const receipt of receipts) {
        store.upsertEvent(
          {
            id: `${requestEventId}:delivery:${receipt.role}`,
            project, taskId, writer: 'daemon', role: receipt.role,
            verb: TASK_PAIR_MCP_DELIVERY_EVENT,
            attrs: { requestEventId, role: receipt.role, target: receipt.target, status: receipt.status },
            effect: receipt.status, unusual: receipt.status === 'failed' || receipt.status === 'no_session',
            source: 'mcp', at: Date.now(),
          },
          { unlessExistingEffects: finalDeliveryEffects },
        );
      }
      // Each receipt says whether the target is a live session right now, so "queued" can never be read as "a session is there".
      return receipts.map((receipt) => ({ ...receipt, live: !pairSessionNotLiveReason(getSession(receipt.target), () => true) }));
    });
  };

  const executePairCreate = async (
    input: unknown,
    trustedDelegation?: TrustedEnterpriseDelegationCreateContext,
  ): Promise<ToolResult> => {
    const context = await pairCallerContext();
    if (context.status === 'error') return context.result;
    if (!caller.sessionName || projectBrainSession(context.project) !== caller.sessionName) {
      return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'pair_create requires the authoritative project Brain');
    }
    // Supervision mode never gates a manual pair: only a project without a Brain session cannot run one.
    if (!isTaskPairsAvailable(context.project)) {
      return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, `project '${context.project}' has no Brain session, so pair_create cannot start a pair here`);
    }
    const brainName = caller.sessionName;
    const args = pickAllowedMcpArgs(input, ['taskId', 'title', 'brief', 'pairIdentity', 'executor', 'auditor', 'executorModel', 'auditorModel', 'createExecutor', 'createAuditor', 'executionPool', 'workspace', 'baseCommit', 'executionPoolHandled', 'idempotencyKey', 'dependsOn']);
    const executorArg = stringArg(args, 'executor');
    const workspaceArg = stringArg(args, 'workspace');
    // An unknown value is refused before anything is created or persisted.
    if (workspaceArg !== undefined && !isTaskPairWorkspaceRequest(workspaceArg)) {
      return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `workspace must be one of ${TASK_PAIR_WORKSPACE_REQUESTS.join(', ')} (got "${workspaceArg}"). ${TASK_PAIR_WORKSPACE_PICK_GUIDANCE}`);
    }
    const workspaceRequest: TaskPairWorkspaceRequest = workspaceArg ?? 'auto';
    const rawBaseCommit = stringArg(args, 'baseCommit');
    let requestedBaseCommit: string | undefined;
    if (rawBaseCommit !== undefined) {
      if (workspaceRequest === 'dir' || workspaceRequest === TASK_PAIR_WORKSPACE_NONE) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `baseCommit is only supported for git worktree tasks (got workspace="${workspaceRequest}")`);
      }
      const baseProjectRoot = (executorArg ? getSession(executorArg)?.projectDir : undefined)
        || getSession(brainName)?.projectDir;
      const checkedBase = await validateExplicitBaseCommit(baseProjectRoot, rawBaseCommit);
      if (!checkedBase.ok) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, checkedBase.detail);
      }
      requestedBaseCommit = checkedBase.commit;
    }
    const brief = stringArg(args, 'brief');
    if (!brief) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'brief is required');
    const rawPairIdentity = args.pairIdentity;
    let normalizedPairIdentity: string | undefined;
    if (rawPairIdentity !== undefined) {
      const pairIdentityError = sessionIdentityContentError(rawPairIdentity, SESSION_IDENTITY_SCOPES.PAIR);
      if (pairIdentityError) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, pairIdentityError);
      }
      normalizedPairIdentity = normalizeSessionIdentityContent(rawPairIdentity as string);
    }
    const auditorArg = stringArg(args, 'auditor');
    const auditorModelArg = stringArg(args, 'auditorModel');
    if ((auditorArg !== undefined && auditorArg === executorArg) || (executorArg && executorArg === caller.sessionName) || (auditorArg && auditorArg !== TASK_PAIR_NO_AUDITOR && auditorArg === caller.sessionName)) {
      return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'executor, auditor, and Brain must be distinct');
    }
    const rawIdempotencyKey = stringArg(args, 'idempotencyKey');
    const rawTaskId = stringArg(args, 'taskId');
    if (!trustedDelegation) {
      if (isReservedEnterpriseDelegationKey(rawIdempotencyKey) || isReservedEnterpriseDelegationKey(rawTaskId)) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'ee_dispatch: key prefix is reserved for trusted enterprise delegation');
      }
    } else {
      const dispatchId = trustedDelegation.dispatchId.trim();
      const expectedKey = buildEnterpriseDelegationIdempotencyKey(dispatchId);
      if (!dispatchId || rawIdempotencyKey !== expectedKey || isReservedEnterpriseDelegationKey(rawTaskId)) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'invalid trusted enterprise delegation provenance parameters');
      }
    }
    const trustedEventAttrs: Record<string, string> | undefined = trustedDelegation
      ? {
          [ENTERPRISE_DELEGATION_ATTR_SOURCE]: ENTERPRISE_DELEGATION_TRUSTED_SOURCE,
          [ENTERPRISE_DELEGATION_ATTR_DISPATCH_ID]: trustedDelegation.dispatchId.trim(),
        }
      : undefined;
    const idempotencyKey = rawIdempotencyKey;
    const taskId = rawTaskId
      ?? taskPairService.mintTaskId(context.project, idempotencyKey ? `${caller.sessionName}\0${idempotencyKey}` : undefined);
    let dependencies: string[] = [];
    try { if (args.dependsOn !== undefined) dependencies = validatePairDependencies(context.project, taskId, args.dependsOn); } catch (err) { return error(MCP_ERROR_REASONS.VALIDATION_FAILED, err instanceof Error ? err.message : 'invalid dependencies'); }
    const eventId = `mcp:pair-create:${context.project}:${idempotencyKey ?? taskId}`;
    const store = getTaskPairStore();
    const isUnauditedPairCreate = auditorArg === TASK_PAIR_NO_AUDITOR
      || (!auditorArg && auditorModelArg === TASK_PAIR_NO_AUDITOR);
    const executionPoolHandled = args.executionPoolHandled === true;
    let postLockContext: {
      executorExplicit: boolean;
      auditorExplicit: boolean;
      fallbackSession: SessionRecord | undefined;
    } | null = null;
    const creationResult = await runExclusive(`pair-create:${context.project}:${brainName}`, async () => {
      if (store.hasEvent(eventId)) {
        if (trustedDelegation) {
          const existingEvent = store.getEventById(eventId);
          if (
            !existingEvent
            || existingEvent.taskId !== taskId
            || existingEvent.attrs?.[ENTERPRISE_DELEGATION_ATTR_SOURCE] !== ENTERPRISE_DELEGATION_TRUSTED_SOURCE
            || existingEvent.attrs?.[ENTERPRISE_DELEGATION_ATTR_DISPATCH_ID] !== trustedDelegation.dispatchId.trim()
          ) {
            return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'existing creation event lacks trusted enterprise delegation provenance');
          }
        }
        const replay = store.getPair(context.project, taskId);
        if (!replay) return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'pair create replay has no persisted pair');
        // A replay never reports success for a pair that was cancelled, or whose sessions are gone: it says so, by name.
        if (replay.state.status === 'cancelled') {
          return { ...error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'this pair_create was cancelled (its sessions were not live); retry with a new idempotencyKey'), failure: 'pair_cancelled', taskId, nothingDispatched: true };
        }
        const replayProblems = isTerminalTaskPairStatus(replay.state.status) ? [] : pairParticipantsNotLive(replay.state);
        if (replayProblems.length > 0) return sessionNotLiveError(taskId, replayProblems, { idempotentReplay: true });
        captureTaskPairCallerAuthority(context.project, taskId, caller.sessionName, { caller });
        const deliveries = await deliverStructuredPairBriefs(context.project, taskId, eventId);
        return { status: 'ok', taskId, idempotentReplay: true, state: replay.state.status, ...supervisionFields(context.project), deliveries };
      }
      if (store.getPair(context.project, taskId)) {
        return error(MCP_ERROR_REASONS.REVISION_CONFLICT, 'taskId already belongs to a different persisted pair; use its existing lifecycle');
      }
      if (!isUnauditedPairCreate && !hasAuditedPairChecklistItem(brief)) {
        return error(
          MCP_ERROR_REASONS.VALIDATION_FAILED,
          'audited pair_create brief must include at least one unchecked "- [ ][ ] <acceptance item>" line outside code fences (plus how to verify it); use auditor="none" only for intentionally unaudited tasks',
        );
      }
      const title = stringArg(args, 'title');
      const executorModel = stringArg(args, 'executorModel');
      const auditorModel = auditorModelArg;
      const executionPool = stringArg(args, 'executionPool') as 'primary' | 'economy' | undefined;
      for (const [role, named] of [['executor', executorArg], ['auditor', auditorArg]] as const) {
        if (!named || (role === 'auditor' && named === TASK_PAIR_NO_AUDITOR)) continue;
        const namedRecord = getSession(named);
        if (namedRecord && isSubSessionPinned(namedRecord)) {
          return error(
            MCP_ERROR_REASONS.VALIDATION_FAILED,
            `cannot assign ${role} '${named}': '${named}' is pinned and excluded from task pairs; unpin via session_pin(target="${named}", pinned=false) or choose another sub-session`,
          );
        }
        const conflict = openPairParticipantConflict(named, taskId, dependencies);
        if (conflict) return openPairReuseError(role, named, conflict);
      }
      // Settle every role the caller did not name: reuse idle sessions, or create the missing ones (the no-pool default rule, or an
      // explicit createExecutor/createAuditor). Failure creates nothing and persists nothing.
      const ensured = await ensurePairSessions({
        brain: brainName, project: context.project, taskId, title, dependsOn: dependencies,
        executionPool,
        executor: executorArg, auditor: auditorArg, executorModel, auditorModel,
        createExecutor: createSpecArg(args, 'createExecutor'), createAuditor: createSpecArg(args, 'createAuditor'),
      });
      if (!ensured.ok) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `pair_create did nothing: ${ensured.error}`);
      // From here on every failure removes the sessions this call created: nothing is persisted, so nothing may be left behind.
      const abort = async (result: ToolResult): Promise<ToolResult> => { await discardCreatedPairSessions(ensured.created); return result; };
      const executor = executorArg ?? ensured.executor;
      const auditor = auditorArg ?? ensured.auditor;
      if ((auditor !== undefined && auditor === executor) || (executor && executor === brainName) || (auditor && auditor !== TASK_PAIR_NO_AUDITOR && auditor === brainName)) {
        return abort(error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'executor, auditor, and Brain must be distinct'));
      }
      for (const [role, named] of [['executor', executor], ['auditor', auditor]] as const) {
        if (!named || (role === 'auditor' && named === TASK_PAIR_NO_AUDITOR)) continue;
        const conflict = openPairParticipantConflict(named, taskId, dependencies);
        if (conflict) return abort(openPairReuseError(role, named, conflict));
      }
      const byName = new Map(context.sessions.map((session) => [session.name, getSession(session.name) ?? session]));
      for (const entry of ensured.created) { const record = getSession(entry.session); if (record) byName.set(entry.session, record); }
      const executorRecord = executor ? byName.get(executor) : undefined;
      if (executor) {
        if (!executorRecord) return abort(error(MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE, 'executor session not found'));
        if (executorRecord.projectName !== context.project) return abort(error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'executor is outside the caller project'));
        if (executorRecord.state === 'stopped' || executorRecord.state === 'error') {
          return abort(error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, `executor is ${executorRecord.state}`));
        }
      }
      if (auditor && auditor !== TASK_PAIR_NO_AUDITOR) {
        const auditorRecord = byName.get(auditor);
        if (!auditorRecord) return abort(error(MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE, 'auditor session not found'));
        if (auditorRecord.projectName !== context.project) return abort(error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'auditor is outside the caller project'));
        if (auditorRecord.state === 'stopped' || auditorRecord.state === 'error') {
          return abort(error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, `auditor is ${auditorRecord.state}`));
        }
      }
      const busyTarget = executorRecord?.state === 'running'
        || (auditor && auditor !== TASK_PAIR_NO_AUDITOR && byName.get(auditor)?.state === 'running');
      const openSlotCount = store.listActivePairs(context.project).filter((pair) => (
        pair.state.brain === brainName
        && taskPairHoldsExecutionSlot(pair.state, (name) => isSessionBusy(name))
      )).length;
      const atConcurrencyCap = openSlotCount >= resolveTaskPairMaxConcurrency(brainName);
      let seededPairIdentity = false;
      const clearSeededPairIdentity = async () => {
        if (!seededPairIdentity) return;
        seededPairIdentity = false;
        await identityHelpers.identityClear(
          SESSION_IDENTITY_SCOPES.PAIR,
          sessionIdentityPairKey(taskId),
          undefined,
          identityHelpers.identityOptions,
        ).catch(() => {});
      };
      if (normalizedPairIdentity) {
        let savedIdentity: Awaited<ReturnType<typeof identityHelpers.identitySet>>;
        try {
          savedIdentity = await identityHelpers.identitySet({
            scope: SESSION_IDENTITY_SCOPES.PAIR,
            scopeKey: sessionIdentityPairKey(taskId),
            content: normalizedPairIdentity,
          }, identityHelpers.identityOptions);
        } catch (err) {
          return abort(error(
            MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
            `pairIdentity persistence failed: ${err instanceof Error ? err.message : String(err)}`,
          ));
        }
        if (savedIdentity.status !== 'ok') {
          return abort(error(
            savedIdentity.reason ?? MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
            `pairIdentity persistence failed: ${savedIdentity.message}`,
          ));
        }
        seededPairIdentity = true;
      }
      const transition = dependencies.length > 0 || busyTarget || atConcurrencyCap || !executor || !auditor
        ? taskPairService.applyMarker({
            project: context.project,
            writer: brainName,
            ...(dependencies.length ? { initialScheduling: initialPairWait(brainName, dependencies) } : {}),
            ...(requestedBaseCommit ? { requestedBaseCommit } : {}),
            marker: {
              verb: 'QUEUE', knownVerb: 'QUEUE', taskId,
              attrs: {
                ...(executor ? { executor } : {}),
                ...(auditor ? { auditor } : {}),
                ...(title ? { title } : {}),
                ...(executorModel ? { executormodel: executorModel } : {}),
                ...(auditorModel ? { auditormodel: auditorModel } : {}),
                ...(executionPool ? { pool: executionPool } : {}),
                ...(workspaceRequest !== 'auto' ? { workspace: workspaceRequest } : {}),
              },
              brief,
            },
            source: 'mcp', eventId,
            ...(trustedEventAttrs ? { trustedEventAttrs } : {}),
          })
        : taskPairService.implicitDispatch({
            project: context.project,
            sender: brainName,
            target: executor,
            taskId,
            auditor,
            title,
            titleExplicit: args.title !== undefined,
            executorModel,
            auditorModel,
            executionPool,
            workspace: workspaceRequest,
            ...(requestedBaseCommit ? { requestedBaseCommit } : {}),
            brief,
            hasObjective: true,
            structuredPairCreate: true,
            eventId,
            suppressAutomaticBrief: true,
            ...(trustedEventAttrs ? { trustedEventAttrs } : {}),
          });
      // Any unsettled role (executor or auditor) starts through the queue right away so the pool or no-pool default picks it.
      const persistedBeforeDelivery = store.getPair(context.project, taskId);
      if (!transition || !persistedBeforeDelivery) {
        await clearSeededPairIdentity();
        return abort(error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'pair creation was not persisted'));
      }
      captureTaskPairCallerAuthority(context.project, taskId, caller.sessionName, { caller });
      if (dependencies.length) await taskPairAutomation.reconcileSuspensions();
      const refreshedInQueueTasks = new Set<string>();
      if ((!executor || !auditor) && dependencies.length === 0 && !busyTarget && transition) {
        await taskPairAutomation.runQueue(context.project, brainName, {
          beforeDeliverBriefs: async (dispatchedPair) => {
            const persisted = store.getPair(context.project, dispatchedPair.taskId);
            if (persisted) {
              await refreshPairParticipantsViaIdentityHelpers(persisted, {
                sessionMap: byName,
                requireStoredProfile: !(dispatchedPair.taskId === taskId && seededPairIdentity),
              });
            } else {
              await refreshPairIdentityForParticipants(dispatchedPair);
            }
            refreshedInQueueTasks.add(dispatchedPair.taskId);
          },
        });
      }
      const stored = store.getPair(context.project, taskId);
      if (!stored) {
        await clearSeededPairIdentity();
        return abort(error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'pair creation was not persisted'));
      }
      // The gate between "persisted" and "dispatched": every assigned session is verified live NOW (it exists, is not stopped/errored,
      // a transport session has its runtime), and only then does a brief go out. A miss cancels the pair and says which session.
      const beforeDelivery = store.getPair(context.project, taskId) ?? stored;
      if (beforeDelivery.state.status !== 'queued') {
        const problems = pairParticipantsNotLive(beforeDelivery.state);
        if (problems.length > 0) return cancelPairNotLive(context.project, brainName, taskId, eventId, problems, ensured.created, { clearPairIdentity: seededPairIdentity });
        if (seededPairIdentity && !refreshedInQueueTasks.has(taskId)) {
          await refreshPairParticipantsViaIdentityHelpers(beforeDelivery, {
            sessionMap: byName,
            requireStoredProfile: false,
          });
        }
      }
      const deliveries = await deliverStructuredPairBriefs(context.project, taskId, eventId);
      const unreachable = deliveries.filter((receipt) => receipt.status === 'no_session');
      if (unreachable.length > 0) {
        return cancelPairNotLive(context.project, brainName, taskId, eventId, unreachable.map((receipt) => ({ role: receipt.role, session: receipt.target, problem: 'the session does not exist' })), ensured.created, { clearPairIdentity: seededPairIdentity });
      }
      const latest = store.getPair(context.project, taskId) ?? stored;
      const executionSelection = describeExecutionSelection(brainName, latest.state, { executorNamed: !!executorArg || !!executorModel, auditorNamed: !!auditorArg || !!auditorModel }, {}, ensured.created);
      postLockContext = {
        executorExplicit: Boolean(executorArg || executorModel || args.createExecutor !== undefined),
        auditorExplicit: Boolean(auditorArg || auditorModel || args.createAuditor !== undefined),
        fallbackSession: byName.get(brainName),
      };
      return {
        status: 'ok', taskId, idempotentReplay: false, created: transition.effect === 'created', state: latest.state.status,
        workspace: { requested: latest.state.workspaceKind ?? 'auto', note: taskPairWorkspaceCreateNote(latest.state.workspaceKind ?? 'auto') },
        ...supervisionFields(context.project), executionSelection,
        deliveries,
      };
    });
    if (!postLockContext) return creationResult;
    const postContext = postLockContext as {
      executorExplicit: boolean;
      auditorExplicit: boolean;
      fallbackSession: SessionRecord | undefined;
    };
    const getLatestSessionRecord = (name: string): SessionRecord | undefined => (
      getSession(name)
      ?? deps.sendDeps?.listSessions?.().find((session) => session.name === name)
      ?? (name === brainName ? postContext.fallbackSession : undefined)
      ?? context.sessions.find((session) => session.name === name)
    );
    const [executionPoolRecommendation, collabScanResult] = await Promise.all([
      resolvePairCreateExecutionPoolRecommendation({
        brainName,
        project: context.project,
        trustedDelegation,
        isUnauditedPairCreate,
        workspaceRequest,
        executionPoolHandled,
        executorExplicit: postContext.executorExplicit,
        auditorExplicit: postContext.auditorExplicit,
        getSessionRecord: getLatestSessionRecord,
        sessions: context.sessions,
      }),
      scanAndSyncPairCollabPeers({
        brainName,
        project: context.project,
        brainRecord: getLatestSessionRecord(brainName),
        sessions: context.sessions,
      }),
    ]);
    return {
      ...creationResult,
      ...(executionPoolRecommendation ? { executionPoolRecommendation } : {}),
      ...(collabScanResult ? collabScanResult : {}),
    };
  };

  async function scanAndSyncPairCollabPeers(input: {
    brainName: string;
    project: string;
    brainRecord: SessionRecord | undefined;
    sessions: SessionRecord[];
  }): Promise<{ collabPeers: PairCollabPeersSummary; collabIdentitySync: PairCollabIdentitySyncResult } | undefined> {
    if (deps.nodeRole === NODE_ROLE.CONTROLLED) return undefined;
    const timeoutMs = deps.pairCollabScanTimeoutMs ?? PAIR_CREATE_COLLAB_SCAN_TIMEOUT_MS;
    return runWithCancellationTimeout(timeoutMs, async (isExpired) => {
      let loadedCreds: { serverId?: string; serverUrl?: string; token?: string } | null = null;
      if (!deps.collabDeps?.listTargets) {
        loadedCreds = await (deps.collabDeps?.clientDeps?.loadCredential ?? loadDaemonCredential)().catch(() => null);
        if (isExpired() || !loadedCreds?.serverId || !loadedCreds?.serverUrl || !loadedCreds?.token) {
          return undefined;
        }
      }

      const ttlMs = deps.pairCollabScanCacheTtlMs ?? PAIR_CREATE_COLLAB_SCAN_CACHE_TTL_MS;
      const actorScope = await collabHelpers.resolveCollabCacheActorScope().catch(() => ({
        actorKey: 'transient',
        cacheEligible: false,
      }));
      if (isExpired()) return undefined;

      const cacheAllowed = ttlMs > 0 && actorScope.cacheEligible;
      const cacheKey = `${actorScope.actorKey}\0${caller.serverId ?? 'local'}\0${input.project}\0${input.brainRecord?.projectDir ?? ''}`;
      const now = Date.now();
      let response: CollabListTargetsResponse | null = null;
      if (cacheAllowed) {
        const cached = collabScanCache.get(cacheKey);
        if (cached && cached.expiresAt > now) {
          response = cached.response;
        }
      }
      if (!response) {
        try {
          response = await collabHelpers.fetchEnrichedCollabTargets({
            sameProjectOnly: true,
            includeOffline: false,
          });
        } catch {
          return undefined;
        }
        if (isExpired() || !response) {
          return undefined;
        }
        if (cacheAllowed) {
          collabScanCache.set(cacheKey, { expiresAt: Date.now() + ttlMs, response });
        }
      }

      const selfServerId = response.selfServer?.serverId?.trim()
        || caller.serverId?.trim()
        || loadedCreds?.serverId?.trim()
        || 'local';
      const selfServerName = response.selfServer?.serverName?.trim() || selfServerId;
      const selfQuota = summarizeServerSevenDayQuota(response.selfServer?.quotaSummary);
      const selfNode: PairCollabNodeSummary = {
        serverId: selfServerId,
        serverName: selfServerName,
        brainSession: input.brainName,
        projectDir: input.brainRecord?.projectDir ?? caller.projectRoot ?? null,
        sevenDayUsedPercent: selfQuota.avgSevenDayUsedPercent,
        providers: selfQuota.providers,
      };

      const rawServers = Array.isArray(response.servers) ? response.servers : [];
      const matchingOnlinePeers = rawServers
        .filter((entry): entry is CollabTargetServer => (
          Boolean(entry)
          && typeof entry === 'object'
          && typeof entry.serverId === 'string'
          && entry.matchesProject === true
          && entry.online === true
          && entry.serverId !== selfServerId
        ))
        .map((entry: CollabTargetServer) => {
          const rawSessions = Array.isArray(entry.sessions) ? entry.sessions : [];
          const matchingSessions = rawSessions.filter((sess) => Boolean(sess) && typeof sess === 'object' && sess.matchesProject === true);
          const brainMatches = matchingSessions.filter(
            (sess) => sess.role === 'brain' || (typeof sess.name === 'string' && sess.name.endsWith('_brain')),
          );
          const brainSessionObj = brainMatches.length === 1 ? brainMatches[0] : undefined;
          const projectDir = brainSessionObj?.projectDir
            ?? matchingSessions.find((sess) => typeof sess.projectDir === 'string' && sess.projectDir.trim())?.projectDir
            ?? null;
          const quota = summarizeServerSevenDayQuota(entry.quotaSummary);
          return {
            sortRank: quota.sortRank,
            maxRank: quota.maxSevenDayUsedPercent ?? Number.POSITIVE_INFINITY,
            node: {
              serverId: entry.serverId,
              serverName: entry.serverName,
              online: entry.online,
              brainSession: brainSessionObj?.name ?? null,
              projectDir,
              sevenDayUsedPercent: quota.avgSevenDayUsedPercent,
              providers: quota.providers,
            } satisfies PairCollabNodeSummary,
          };
        })
        .sort((a, b) => {
          if (a.sortRank !== b.sortRank) return a.sortRank - b.sortRank;
          if (a.maxRank !== b.maxRank) return a.maxRank - b.maxRank;
          return a.node.serverId.localeCompare(b.node.serverId);
        });

      const peers = matchingOnlinePeers.map((entry) => entry.node);
      const collabPeers: PairCollabPeersSummary = { self: selfNode, peers };
      if (peers.length === 0) {
        return {
          collabPeers,
          collabIdentitySync: { synced: false, peersCount: 0, reason: 'no_online_peers' },
        };
      }

      if (await identityHelpers.resolveIsSharedHost()) {
        const reason = !deps.isSharedHost && getDaemonSharedHostConfirmedState() === 'unknown'
          ? 'shared_host_unconfirmed'
          : 'shared_host';
        return {
          collabPeers,
          collabIdentitySync: { synced: false, peersCount: peers.length, reason },
        };
      }

      const projectTarget = input.brainRecord ?? input.sessions.find((s) => s.projectName === input.project);
      const projectKey = projectTarget ? identityHelpers.identityScopeKey(SESSION_IDENTITY_SCOPES.PROJECT, projectTarget) : '';
      if (!projectTarget || !projectKey) {
        return {
          collabPeers,
          collabIdentitySync: { synced: false, peersCount: peers.length, reason: 'project_key_unavailable' },
        };
      }

      const existing = await identityHelpers.identityGet(
        SESSION_IDENTITY_SCOPES.PROJECT,
        projectKey,
        identityHelpers.identityOptions,
      ).catch(() => null);
      if (isExpired()) return undefined;
      if (!existing || existing.status !== 'ok') {
        return {
          collabPeers,
          collabIdentitySync: { synced: false, peersCount: peers.length, reason: 'identity_read_error' },
        };
      }

      const topologyMarkdown = renderCollabTopologyMarkdown([selfNode, ...peers]);
      const upserted = upsertCollabTopologyBlock(existing.profile?.content, topologyMarkdown);
      if (!upserted.changed) {
        return {
          collabPeers,
          collabIdentitySync: { synced: true, changed: false, peersCount: peers.length },
        };
      }
      const contentError = sessionIdentityContentError(upserted.content, SESSION_IDENTITY_SCOPES.PROJECT);
      if (contentError) {
        return {
          collabPeers,
          collabIdentitySync: { synced: false, peersCount: peers.length, reason: contentError },
        };
      }

      if (isExpired()) return undefined;
      const saved = await identityHelpers.identitySet({
        scope: SESSION_IDENTITY_SCOPES.PROJECT,
        scopeKey: projectKey,
        content: upserted.content,
        expectedRevision: existing.profile?.revision ?? null,
        expectedContentHash: existing.profile?.contentHash ?? null,
        internalManagedBlock: SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS.COLLAB_TOPOLOGY,
        reportTimeoutMs: 1_000,
      }, identityHelpers.identityOptions).catch(() => null);
      if (!saved || saved.status !== 'ok') {
        const reason = saved?.status === 'error' && saved.reason === MCP_ERROR_REASONS.REVISION_CONFLICT
          ? 'concurrent_modification'
          : 'identity_write_error';
        return {
          collabPeers,
          collabIdentitySync: { synced: false, peersCount: peers.length, reason },
        };
      }

      if (!isExpired()) {
        await identityHelpers.refreshAffectedIdentities(SESSION_IDENTITY_SCOPES.PROJECT, projectTarget, true).catch(() => []);
      }
      return {
        collabPeers,
        collabIdentitySync: { synced: true, changed: true, peersCount: peers.length },
      };
    });
  }

  async function resolvePairCreateExecutionPoolRecommendation(input: {
    brainName: string;
    project: string;
    trustedDelegation?: TrustedEnterpriseDelegationCreateContext;
    isUnauditedPairCreate: boolean;
    workspaceRequest: TaskPairWorkspaceRequest;
    executionPoolHandled: boolean;
    executorExplicit: boolean;
    auditorExplicit: boolean;
    getSessionRecord: (name: string) => SessionRecord | undefined;
    sessions: SessionRecord[];
  }): Promise<PairCreateExecutionPoolRecommendation | undefined> {
    if (getCachedNonDeveloperMode()) return undefined;
    if (input.trustedDelegation || input.executionPoolHandled) return undefined;
    if (input.isUnauditedPairCreate || input.workspaceRequest === 'none') return undefined;
    if (input.executorExplicit && input.auditorExplicit) return undefined;
    if (brainHasConfiguredPools(input.brainName, { getSession: input.getSessionRecord })) return undefined;

    const timeoutMs = deps.recommendExecutionPoolTimeoutMs ?? PAIR_CREATE_EXECUTION_POOL_RECOMMENDATION_TIMEOUT_MS;
    const recommendation = await withBoundedRecommendationTimeout(async () => {
      if (deps.recommendExecutionPool) {
        return await deps.recommendExecutionPool({ brain: input.brainName, project: input.project });
      }
      const [probe, knowledge] = await Promise.all([
        probeExecutionPoolSdks({
          callerSessionName: input.brainName,
          deps: {
            listSessions: () => input.sessions,
            getSession: input.getSessionRecord,
          },
        }),
        Promise.resolve(loadModelTierKnowledge()),
      ]);
      return computeExecutionPoolRecommendations(probe, knowledge as readonly LearnedModelTierRecord[]);
    }, timeoutMs);

    // Re-check after awaiting async probe in case pool defaults were saved concurrently outside the lock.
    if (brainHasConfiguredPools(input.brainName, { getSession: input.getSessionRecord })) {
      return undefined;
    }
    if (!recommendation || !Array.isArray(recommendation.recommendedPresets) || recommendation.recommendedPresets.length === 0) {
      return undefined;
    }
    const customGuidance = 'guidance' in recommendation && typeof recommendation.guidance === 'string' && recommendation.guidance.trim()
      ? recommendation.guidance
      : undefined;
    return {
      configured: false,
      recommendedPresets: recommendation.recommendedPresets,
      ...(recommendation.brainModelHint ? { brainModelHint: recommendation.brainModelHint } : {}),
      guidance: customGuidance ?? PAIR_CREATE_EXECUTION_POOL_RECOMMENDATION_GUIDANCE,
    };
  }

  return {
    pairCallerContext,
    supervisionFields,
    pairParticipantsNotLive,
    sessionNotLiveError,
    cancelPairNotLive,
    openPairParticipantConflict,
    openPairReuseError,
    refreshPairParticipantsViaIdentityHelpers,
    deliverStructuredPairBriefs,
    executePairCreate,
  };
}

/**
 * Trusted internal TS-only entry point for WS `enterprise.delegation`.
 * Never exposed on MCP tool handlers or schemas; injects reserved trusted provenance attrs
 * into the persisted pair creation event inside the atomic creation transaction.
 */
export async function createTrustedEnterpriseDelegationPair(
  caller: McpRuntimeCaller,
  deps: MemoryMcpToolDeps,
  input: {
    dispatchId: string;
    taskId?: string;
    title?: string;
    brief: string;
    workspace?: string;
    executor?: string;
    auditor?: string;
    executorModel?: string;
    auditorModel?: string;
    executionPool?: 'primary' | 'economy';
  },
): Promise<ToolResult> {
  const dispatchId = input.dispatchId.trim();
  if (!dispatchId) {
    return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'dispatchId is required');
  }
  const sendSessions = createSendSessionsLoader(caller, deps);
  const { executePairCreate } = createPairSupportHelpers(caller, sendSessions, deps);
  return executePairCreate(
    {
      title: input.title,
      brief: input.brief,
      idempotencyKey: buildEnterpriseDelegationIdempotencyKey(dispatchId),
      ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
      ...(input.workspace !== undefined ? { workspace: input.workspace } : {}),
      ...(input.executor !== undefined ? { executor: input.executor } : {}),
      ...(input.auditor !== undefined ? { auditor: input.auditor } : {}),
      ...(input.executorModel !== undefined ? { executorModel: input.executorModel } : {}),
      ...(input.auditorModel !== undefined ? { auditorModel: input.auditorModel } : {}),
      ...(input.executionPool !== undefined ? { executionPool: input.executionPool } : {}),
    },
    { dispatchId },
  );
}

export function createMemoryMcpToolHandlers(caller: McpRuntimeCaller, deps: MemoryMcpToolDeps = {}): Record<MemoryMcpToolName, MemoryMcpToolHandler> {
  const participantSearchOptions: MemoryMcpSearchOptions | undefined = caller.isParticipantTurn
    ? {
      requireSharedMachineAuthority: true,
      loadSharedMachineAuthority: async () => caller.participantAuthority ?? null,
      ...(deps.memorySearchOptions ?? {}),
    }
    : deps.memorySearchOptions;
  const searchMemory: MemoryMcpSearch = deps.searchMemory
    ?? ((q) => searchMcpMemoryRecall(q, participantSearchOptions));
  const listMemorySummaries: MemoryMcpListSummaries = deps.listMemorySummaries
    ?? ((q) => listMcpMemorySummaries(q, participantSearchOptions));
  const sendSessions = createSendSessionsLoader(caller, deps);
  const knownServerIdsByActorAndName = new Map<string, Map<string, string>>();
  const collabHelpers = createCollabSupportHelpers(caller, deps, knownServerIdsByActorAndName);
  const identityHelpers = createIdentitySupportHelpers(caller, sendSessions, deps);
  const {
    pairCallerContext,
    supervisionFields,
    pairParticipantsNotLive,
    sessionNotLiveError,
    cancelPairNotLive,
    openPairParticipantConflict,
    openPairReuseError,
    refreshPairParticipantsViaIdentityHelpers,
    deliverStructuredPairBriefs,
    executePairCreate,
  } = createPairSupportHelpers(caller, sendSessions, deps, { collabHelpers, identityHelpers });
  const sendDepsWithSessions = (sessions: SessionRecord[], extra: Partial<SendToolDeps> = {}): SendToolDeps => ({
    hasLiveRuntime: defaultHasBoundRuntime,
    ...deps.sendDeps,
    ...extra,
    // Keep the authority-filtered call snapshot stable, but admit sessions
    // created by auto-provisioning during this same send. Without this merge,
    // provisioning succeeded and the immediately following exact-target
    // resolution falsely returned `target not found`.
    listSessions: () => {
      const current = deps.sendDeps?.listSessions
        ? deps.sendDeps.listSessions()
        : listStoredSessions();
      const combined = [...sessions];
      const names = new Set(combined.map((session) => session.name));
      for (const session of current) {
        if (!names.has(session.name)) combined.push(session);
      }
      return combined;
    },
  });
  const isSameRoundLegacyLifecycleMatch = (
    store: ReturnType<typeof getTaskPairStore>,
    project: string,
    taskId: string,
    verb: 'PASS' | 'REWORK' | 'NEXT_ROUND' | 'REASSIGN',
    attrs: Record<string, string>,
    state: TaskPairState,
    legacy: TaskPairEventRecord,
  ): boolean => {
    if (legacy.verb !== verb || (legacy.unusual && legacy.effect === 'recorded')) return false;
    if (verb === 'PASS' || verb === 'REWORK') {
      const appliedVerdict = legacy.effect === 'verdict' || legacy.effect === 'verdict_held';
      if (!appliedVerdict) return false;
      if (legacy.attrs.__round !== String(state.round)) return false;
      if ((legacy.attrs.__head ?? '') !== (state.material?.head ?? '')) return false;
      if (state.status === 'in_audit' && legacy.effect !== 'verdict_held') return false;
      return true;
    }
    if (verb === 'NEXT_ROUND') {
      if (legacy.effect !== 'next_round') return false;
      if (state.status === 'passed' || state.material !== undefined || state.passRound !== undefined) return false;
      const newerNextRound = store.listEvents(project, taskId).some((event) =>
        event.id !== legacy.id && event.verb === 'NEXT_ROUND' && event.effect === 'next_round' && event.at > legacy.at,
      );
      return !newerNextRound;
    }
    if (legacy.effect !== 'reassigned' && legacy.effect !== 'reassigned_auditor') return false;
    if (attrs.executor !== undefined && state.executor !== attrs.executor) return false;
    if (attrs.auditor !== undefined && state.auditor !== attrs.auditor) return false;
    if (attrs.executormodel !== undefined && state.executorModel !== attrs.executormodel) return false;
    if (attrs.auditormodel !== undefined && state.auditorModel !== attrs.auditormodel) return false;
    if (attrs.pool !== undefined && state.executorPool !== attrs.pool) return false;
    const superseded = store.listEvents(project, taskId).some((event) => {
      if (event.id === legacy.id) return false;
      if ((event.verb === 'REASSIGN' && (event.effect === 'reassigned' || event.effect === 'reassigned_auditor')) && event.at >= legacy.at) {
        return true;
      }
      if ((event.verb === 'READY_FOR_AUDIT' && event.toStatus === 'in_audit') && event.at > legacy.at) {
        return true;
      }
      if ((event.verb === 'NEXT_ROUND' && event.effect === 'next_round') && event.at > legacy.at) {
        return true;
      }
      return false;
    });
    return !superseded;
  };
  const resolveNonRejectedCanonicalEvent = (
    store: ReturnType<typeof getTaskPairStore>,
    canonicalEventId: string,
  ): { eventId: string; replay: boolean } => {
    let candidateId = canonicalEventId;
    for (let hop = 0; hop < 8; hop += 1) {
      const existing = store.getEventById(candidateId);
      if (!existing) return { eventId: candidateId, replay: false };
      if (!(existing.unusual && existing.effect === 'recorded')) {
        return { eventId: candidateId, replay: true };
      }
      candidateId = `${canonicalEventId}:after-rejected:${existing.at}${hop > 0 ? `:${hop}` : ''}`;
    }
    return { eventId: `${canonicalEventId}:after-rejected:${Date.now()}:${randomUUID()}`, replay: false };
  };
  const resolveStructuredPairLifecycleEvent = (input: {
    project: string;
    taskId: string;
    verb: 'DONE' | 'CANCEL' | 'REASSIGN' | 'NEXT_ROUND' | 'PASS' | 'REWORK';
    attrs: Record<string, string>;
    idempotencyKey?: string;
    pair?: StoredTaskPair;
  }): { eventId: string; replay: boolean } => {
    const store = getTaskPairStore();
    const explicitKey = input.idempotencyKey?.trim();
    if (explicitKey) {
      const eventId = `mcp:pair-${input.verb.toLowerCase()}:${input.project}:${input.taskId}:${explicitKey}`;
      return { eventId, replay: store.hasEvent(eventId) };
    }
    const stableAttrs = Object.entries(input.attrs).sort(([left], [right]) => left.localeCompare(right));
    const attrsKey = JSON.stringify(stableAttrs);
    const state = input.pair?.state;
    const deliveryRound = state ? taskPairDeliveryRound(state) : 1;
    const round = state?.round ?? 0;

    let canonicalEventId: string;
    if (input.verb === 'PASS' || input.verb === 'REWORK') {
      const material = state?.material;
      const materialScope = material
        ? {
            ...(material.worktree ? { worktree: material.worktree } : {}),
            ...(material.head ? { head: material.head } : {}),
            ...(material.base ? { base: material.base } : {}),
            ...(material.path ? { path: material.path } : {}),
            ...(material.files ? { files: material.files } : {}),
            ...(material.report ? { report: true } : {}),
          }
        : null;
      canonicalEventId = `mcp:pair-${input.verb.toLowerCase()}:${input.project}:${input.taskId}:${JSON.stringify({
        deliveryRound,
        round,
        material: materialScope,
        attrs: stableAttrs,
      })}`;
    } else if (input.verb === 'NEXT_ROUND') {
      // NEXT_ROUND increments deliveryRound and clears material/passRound while keeping round unchanged until the next READY_FOR_AUDIT.
      const effectiveDeliveryRound = state && state.status !== 'passed'
        && deliveryRound > 1 && !state.material && state.passRound === undefined
        ? deliveryRound - 1
        : deliveryRound;
      canonicalEventId = `mcp:pair-next_round:${input.project}:${input.taskId}:${JSON.stringify({
        deliveryRound: effectiveDeliveryRound,
        round,
        attrs: stableAttrs,
      })}`;
    } else if (input.verb === 'REASSIGN') {
      canonicalEventId = `mcp:pair-reassign:${input.project}:${input.taskId}:${JSON.stringify({
        deliveryRound,
        round,
        attrs: stableAttrs,
      })}`;
    } else {
      canonicalEventId = `mcp:pair-${input.verb.toLowerCase()}:${input.project}:${input.taskId}:${attrsKey}`;
    }

    const canonical = resolveNonRejectedCanonicalEvent(store, canonicalEventId);
    if (canonical.replay) {
      return canonical;
    }

    // Bounded upgrade compatibility: recognize a pre-upgrade default key ONLY when
    // its persisted transition still matches this exact same round/result.
    if (state && (input.verb === 'PASS' || input.verb === 'REWORK' || input.verb === 'NEXT_ROUND' || input.verb === 'REASSIGN')) {
      const legacyEventId = `mcp:pair-${input.verb.toLowerCase()}:${input.project}:${input.taskId}:${attrsKey}`;
      const legacy = store.getEventById(legacyEventId);
      if (legacy && isSameRoundLegacyLifecycleMatch(store, input.project, input.taskId, input.verb, input.attrs, state, legacy)) {
        return { eventId: legacyEventId, replay: true };
      }
    }

    return canonical;
  };
  const applyStructuredPairLifecycle = async (input: {
    project: string;
    taskId: string;
    verb: 'DONE' | 'CANCEL' | 'REASSIGN' | 'NEXT_ROUND' | 'PASS' | 'REWORK';
    attrs: Record<string, string>;
    idempotencyKey?: string;
    turnText?: string;
    structuredAuditDetails?: import('../../shared/task-pair.js').TaskPairAuditDetails;
    authorize: (pair: StoredTaskPair) => ToolResult | undefined;
  }): Promise<ToolResult> => {
    const store = getTaskPairStore();
    const stored = store.getPair(input.project, input.taskId);
    if (!stored) return error(MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE, 'task pair not found');
    const authorization = input.authorize(stored);
    if (authorization) return authorization;
    const { eventId, replay } = resolveStructuredPairLifecycleEvent({
      project: input.project,
      taskId: input.taskId,
      verb: input.verb,
      attrs: input.attrs,
      idempotencyKey: input.idempotencyKey,
      pair: stored,
    });
    captureTaskPairCallerAuthority(input.project, input.taskId, caller.sessionName, { caller });
    const transition = taskPairService.applyMarker({
      project: input.project,
      writer: caller.sessionName!,
      marker: { verb: input.verb, knownVerb: input.verb, taskId: input.taskId, attrs: input.attrs },
      source: 'mcp',
      eventId,
      ...(!input.idempotencyKey?.trim() ? { isolateRejectedEventId: true } : {}),
      suppressAutomaticBrief: false,
      ...(input.turnText ? { turnText: input.turnText } : {}),
      ...(input.structuredAuditDetails ? { structuredAuditDetails: input.structuredAuditDetails } : {}),
    });
    if (transition.settled) await transition.settled;
    const after = store.getPair(input.project, input.taskId);
    if (!after) return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'pair disappeared during lifecycle operation');
    if (!replay && transition.unusual && transition.effect === 'recorded') {
      return error(
        MCP_ERROR_REASONS.VALIDATION_FAILED,
        transition.rejectionReason ?? `pair ${input.verb} was rejected by the lifecycle state machine`,
      );
    }
    return {
      status: 'ok',
      taskId: input.taskId,
      state: after.state.status,
      effect: transition.effect,
      idempotentReplay: replay || transition.effect === 'replayed',
      ...(transition.verdict ? { judgement: transition.verdict.judgement, counts: transition.verdict.counts } : {}),
    };
  };
  const pairParticipant = (sessionName: string | undefined, sessions: SessionRecord[]) => {
    if (!sessionName || sessionName === 'none') return null;
    const record = sessions.find((session) => session.name === sessionName);
    return {
      session: sessionName,
      label: record?.label ?? null,
      state: record?.state ?? 'unknown',
    };
  };
  // 1-based position within the same urgent-first, then-FIFO order the
  // scheduler dispatches queued pairs in (compareQueuedTaskPairs). Built once
  // per call over every queued pair the caller can see; absent (not queued)
  // pairs are simply not in the map.
  const queuePositionsOf = (pairs: StoredTaskPair[]): Map<string, number> => {
    const queued = pairs.filter((pair) => pair.state.status === 'queued').sort(compareQueuedTaskPairs);
    return new Map(queued.map((pair, index) => [pair.state.taskId, index + 1]));
  };
  /**
   * Whether the current turn was started by a shared-session participant -- the SAME question the tool gate asks
   * (shared/participant-turn-tool-policy.ts via `participantTurnRequired`), never a second predicate. An unanswerable question reads as a
   * participant turn (fail closed). No turn context (tests, unscoped callers) is no gate, exactly as for the gate; production always wires
   * the dependency (memory-mcp-server.ts builds it from the daemon's shared-machine-authority hook).
   */
  const participantViewRequired = async (): Promise<boolean> => {
    if (!deps.participantTurnRequired) return false;
    try { return await deps.participantTurnRequired(); } catch { return true; }
  };
  // Task/session access is checked before projection. A title is part of an
  // admitted task's identity, including legacy tasks with no titleAccess.
  const pairProjection = (
    stored: StoredTaskPair,
    sessions: SessionRecord[],
    queuePositions: Map<string, number> = new Map(),
    options?: { includeBrief?: boolean },
  ) => {
    const state = stored.state;
    return {
      taskId: state.taskId,
      scheduling: state.scheduling ?? null,
      title: state.title ?? null,
      status: state.status,
      round: state.round,
      blocking: state.blocking,
      executor: pairParticipant(state.executor, sessions),
      auditor: pairParticipant(state.auditor, sessions),
      executorModel: state.executorModel ?? null,
      auditorModel: state.auditor === 'none' ? 'none' : (state.auditorModel ?? null),
      queuePosition: state.status === 'queued' ? (queuePositions.get(state.taskId) ?? null) : null,
      urgent: (state as TaskPairState & { urgent?: boolean }).urgent === true,
      queuedAt: state.createdAt,
      startedAt: state.status === 'queued' ? null : (state.startedAt ?? state.createdAt),
      updatedAt: state.updatedAt,
      flags: filterVisibleTaskPairFlags(state),
      ...(options?.includeBrief ? { brief: state.brief ?? null } : {}),
      // What Brain asked for (auto when it left the choice to the daemon) and what exists on disk now.
      workspace: {
        requested: state.workspaceKind ?? 'auto',
        kind: state.workspace?.kind ?? null,
        path: state.workspace && state.workspace.status !== 'removed' ? state.workspace.path : null,
        status: state.workspace?.status ?? null,
      },
      waitingReason: isTaskPairWaitingForCapacity(state) ? (state.capacityWaitReason ?? null) : null,
    };
  };
    // Orchestrated path is the production wiring; the legacy `getMemorySources`
  // dep is retained for tests that only want to verify the local SQLite
  // branch without involving cache/cloud resolution.
  const orchestrator = deps.getMemorySourcesOrchestrator
    ?? ((projectionId, mcpCaller, orchDeps) => getMemorySourcesOrchestrated(
      projectionId,
      mcpCaller,
      {
        ...(caller.isParticipantTurn
          ? {
            loadSharedMachineAuthority: async () => caller.participantAuthority ?? null,
            ...(!caller.participantAuthority ? { skipCloudLookup: true } : {}),
          }
          : {}),
        ...(deps.orchestratorDeps ?? {}),
        ...(orchDeps ?? {}),
      },
    ));
  const saveObservationTool = deps.saveObservation ?? saveObservation;
  const getMemoryInjectionEnabledTool = deps.getMemoryInjectionEnabled ?? isMemoryInjectionEnabled;
  const setMemoryInjectionEnabledTool = deps.setMemoryInjectionEnabled ?? setMemoryInjectionEnabled;
  const contextStoreClient = () => getContextStoreClient();
  const getProcessedProjectionById = deps.getProcessedProjectionById
    ?? ((id: string) => contextStoreClient().run<ProcessedContextProjection | undefined>('getProcessedProjectionById', [id]));
  const archiveMemory = deps.archiveMemory
    ?? ((id: string) => contextStoreClient().run<boolean>('archiveMemory', [id]));
  const restoreArchivedMemory = deps.restoreArchivedMemory
    ?? ((id: string) => contextStoreClient().run<boolean>('restoreArchivedMemory', [id]));
  const deleteMemory = deps.deleteMemory
    ?? ((id: string) => contextStoreClient().run<boolean>('deleteMemory', [id]));

  async function requestCloudProjection(path: string, body?: Record<string, unknown>): Promise<Response | ToolResult | null> {
    const options: MemoryMcpSearchOptions = {
      ...participantSearchOptions,
      loadSharedMachineAuthority: participantSearchOptions?.loadSharedMachineAuthority ?? deps.cronOptions?.loadSharedMachineAuthority,
      refreshSharedMachineAuthority: participantSearchOptions?.refreshSharedMachineAuthority ?? deps.cronOptions?.refreshSharedMachineAuthority,
    };
    try {
      const credentials = await resolveMemoryMcpCredentials(options);
      const requireAuthority = caller.isParticipantTurn || options.requireSharedMachineAuthority;
      if (!credentials?.workerUrl || !credentials.serverId || !credentials.token) {
        return requireAuthority ? error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'shared machine authority unavailable') : null;
      }
      let currentAuthority = await resolveDaemonSharedMachineAuthority(options.loadSharedMachineAuthority);
      if (requireAuthority && !currentAuthority) {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'shared machine authority unavailable');
      }
      const fetchImpl = options.fetchImpl ?? fetch;
      const url = `${credentials.workerUrl.replace(/\/+$/, '')}${path}`;
      const signal = AbortSignal.timeout(10_000);
      const runCloudFetch = async (method: 'GET' | 'POST', payload?: Record<string, unknown>): Promise<Response> =>
        withSharedMachineAuthorityRetry(
          {
            initialAuthority: currentAuthority,
            loadSharedMachineAuthority: options.loadSharedMachineAuthority,
            refreshSharedMachineAuthority: options.refreshSharedMachineAuthority,
          },
          async (authority) => {
            currentAuthority = authority;
            const headers = daemonServerAuthHeaders(
              { serverId: credentials.serverId, token: credentials.token, sharedMachineAuthority: authority },
              payload ? { 'Content-Type': 'application/json' } : undefined,
            );
            const res = await fetchImpl(url, {
              method,
              headers,
              ...(payload ? { body: JSON.stringify(payload) } : {}),
              redirect: 'error',
              signal,
            });
            return {
              result: res,
              authorityInvalidated: await readSharedMachineAuthorityInvalidationFromResponse(res),
            };
          },
        );
      if (body) {
        const capability = await runCloudFetch('GET');
        if (capability.status === 401 || capability.status === 403) {
          return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'cloud memory mutation not authorized');
        }
        if (capability.status !== 204 || capability.headers.get('Allow') !== MEMORY_RETIREMENT_ALLOW) {
          return error(MCP_ERROR_REASONS.INTERNAL_ERROR, 'cloud server does not confirm project-scoped memory retirement');
        }
      }
      const response = await runCloudFetch(body ? 'POST' : 'GET', body);
      if (response.status === 401 || response.status === 403) {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'cloud memory mutation not authorized');
      }
      return response;
    } catch (err) {
      return err instanceof DaemonSharedMachineAuthorityError
        ? error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'shared machine authority unavailable')
        : error(MCP_ERROR_REASONS.INTERNAL_ERROR, 'cloud memory request failed');
    }
  }

  async function retireProjection(
    projectionId: string,
    scopedCaller: McpRuntimeCaller,
    action: 'archive' | 'delete',
    options: { reason?: string; expectedScope?: ContextNamespace['scope'] } = {},
  ): Promise<ToolResult> {
    const projectId = callerProjectId(scopedCaller);
    if (!projectId) return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, MEMORY_PROJECT_SCOPE_REASON.UNAVAILABLE);
    if (scopedCaller.isParticipantTurn && (!scopedCaller.userId.trim() || scopedCaller.userId === AMBIGUOUS_PARTICIPANT_ACTOR)) {
      return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'participant identity is ambiguous');
    }
    const projection = await getProcessedProjectionById(projectionId);
    const scope = projection?.namespace.scope ?? options.expectedScope;
    if (scopedCaller.isParticipantTurn && scope === 'personal') {
      return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'personal memory cannot be retired during a shared-session participant turn');
    }
    if (projection) {
      const validated = validateManageableProjection(projection, scopedCaller, projectId);
      if (isToolResultValue(validated)) return validated;
      if (options.expectedScope && scope !== options.expectedScope) {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'projection scope changed before retirement');
      }
    }

    const response = await requestCloudProjection(`/api/shared-context/memory/${encodeURIComponent(projectionId)}/retire`, {
      action,
      expectedProjectId: projectId,
      ...(scope ? { expectedScope: scope } : {}),
      ...(options.reason ? { reason: options.reason } : {}),
    });
    if (response && !(response instanceof Response)) return response;
    let cloudChanged = false;
    let cloudRetired = false;
    if (!response || response.status === 404) {
      if (!projection || scopedCaller.isParticipantTurn) {
        return error(MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE, 'projection is not available in the caller project');
      }
    } else {
      const body = await response.json().catch(() => null) as { ok?: boolean; id?: string; changed?: boolean; error?: string } | null;
      if (response.ok && body?.ok === true && body.id === projectionId) {
        cloudChanged = body.changed !== false;
        cloudRetired = true;
      } else if (response.status === 409 && body?.error === MEMORY_RETIREMENT_ALREADY_DELETED) {
        cloudRetired = true;
      } else {
        return error(MCP_ERROR_REASONS.INTERNAL_ERROR, 'cloud memory retirement could not be confirmed');
      }
    }

    let localChanged = false;
    try {
      if (projection) localChanged = await (action === 'archive' ? archiveMemory : deleteMemory)(projectionId);
    } catch {
      return error(MCP_ERROR_REASONS.INTERNAL_ERROR, 'local memory retirement failed');
    } finally {
      if (cloudRetired || localChanged) {
        projectionOwnerCache.delete(projectionId);
        publishRuntimeMemoryCacheInvalidation({ kind: 'projection', projectionId, namespace: projection?.namespace });
      }
    }
    return { status: 'ok', projectionId, changed: cloudChanged || localChanged };
  }

  const updateProcessedProjectionSummary = deps.updateProcessedProjectionSummary
    ?? ((input: Parameters<NonNullable<MemoryMcpToolDeps['updateProcessedProjectionSummary']>>[0]) => (
      contextStoreClient().run<ProcessedContextProjection | null>('updateProcessedProjectionSummary', [input])
    ));
  const recordMemoryHits = deps.recordMemoryHits
    ?? ((ids: string[]) => contextStoreClient().run<void>('recordMemoryHits', [ids]));
  const cronCreate = deps.cronCreate ?? cronMcpCreate;
  const createSelfCron = deps.cronCreateSelf ?? cronMcpCreateSelf;
  const updateSelfCron = deps.cronUpdateSelf ?? cronMcpUpdateSelf;
  const cronUpdate = deps.cronUpdate ?? cronMcpUpdate;
  const cronDelete = deps.cronDelete ?? cronMcpDelete;
  const cronList = deps.cronList ?? cronMcpList;
  const pauseCron = deps.cronPause ?? cronMcpPause;
  const resumeCron = deps.cronResume ?? cronMcpResume;

  const memoryCaller = () => deriveMemoryToolCaller(scopedCallerForDeps(caller, deps));

  const {
    identityOptions,
    identityGet,
    identityGetEffective,
    identitySet,
    identityClear,
    refreshIdentityTarget,
    resolveIsSharedHost,
  } = identityHelpers;
  const verificationList: typeof listVerificationMachineProfiles = deps.listVerificationMachines
    ?? ((projectKey, opts) => listVerificationMachineProfiles(projectKey, { ...(deps.verificationClientOptions ?? {}), ...(opts ?? {}) }));
  const verificationSet: typeof setVerificationMachineProfile = deps.setVerificationMachine
    ?? ((input, opts) => setVerificationMachineProfile(input, { ...(deps.verificationClientOptions ?? {}), ...(opts ?? {}) }));
  const verificationRemove: typeof removeVerificationMachineProfile = deps.removeVerificationMachine
    ?? ((id, expectedRevision, opts) => removeVerificationMachineProfile(id, expectedRevision, { ...(deps.verificationClientOptions ?? {}), ...(opts ?? {}) }));
  const verificationRecordStatus: typeof recordVerificationMachineProfileStatus = deps.recordVerificationMachineStatus
    ?? ((id, status, opts) => recordVerificationMachineProfileStatus(id, status, { ...(deps.verificationClientOptions ?? {}), ...(opts ?? {}) }));
  const verificationAliasList: typeof aliasMcpList = deps.listVerificationAliases
    ?? ((opts, query) => aliasMcpList({ ...(deps.aliasClientOptions ?? {}), ...(opts ?? {}) }, query));

  const resolveIdentityTarget = async (rawTarget: string | undefined): Promise<
    { status: 'ok'; target: SessionRecord } | { status: 'error'; result: ToolResult }
  > => {
    const sessions = await sendSessions();
    const callerRecord = caller.sessionName
      ? sessions.find((session) => session.name === caller.sessionName)
      : undefined;
    if (!callerRecord) return { status: 'error', result: error(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'current session identity is unavailable') };
    const targetName = rawTarget?.trim() || callerRecord.name;
    const target = sessions.find((session) => session.name === targetName && session.state !== 'stopped');
    if (!target) return { status: 'error', result: error(MCP_ERROR_REASONS.VALIDATION_FAILED, `target "${targetName}" not found`) };
    if (target.projectName !== callerRecord.projectName) {
      return { status: 'error', result: error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'target is outside the caller project') };
    }
    if (target.name !== callerRecord.name && callerRecord.role !== 'brain') {
      return { status: 'error', result: error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'only the project Brain may change a sibling identity') };
    }
    return { status: 'ok', target };
  };

  const resolveRestartTarget = async (rawTarget: string | undefined): Promise<
    { status: 'ok'; target: SessionRecord } | { status: 'error'; result: ToolResult }
  > => {
    const targetName = rawTarget?.trim();
    if (!targetName) {
      return { status: 'error', result: error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'target is required') };
    }
    const sessions = await sendSessions();
    const callerRecord = caller.sessionName
      ? sessions.find((session) => session.name === caller.sessionName)
      : undefined;
    if (!callerRecord) {
      return { status: 'error', result: error(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'current session identity is unavailable') };
    }
    const target = sessions.find((session) => session.name === targetName);
    if (!target) {
      return { status: 'error', result: error(MCP_ERROR_REASONS.VALIDATION_FAILED, `target "${targetName}" not found`) };
    }
    const callerProject = resolveEffectiveProjectName(callerRecord, sessions);
    const targetProject = resolveEffectiveProjectName(target, sessions);
    if (!callerProject || targetProject !== callerProject) {
      return { status: 'error', result: error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'target is outside the caller project') };
    }
    return { status: 'ok', target };
  };

  const resolvePairForIdentity = async (
    rawTarget?: string,
    rawTaskId?: string,
  ): Promise<
    | { status: 'ok'; pair: NonNullable<ReturnType<ReturnType<typeof getTaskPairStore>['getPair']>>; taskId: string }
    | { status: 'error'; result: ToolResult }
  > => {
    const sessions = await sendSessions();
    const callerRecord = caller.sessionName
      ? sessions.find((session) => session.name === caller.sessionName)
      : undefined;
    if (!callerRecord) {
      return { status: 'error', result: error(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'current session identity is unavailable') };
    }
    const store = getTaskPairStore();
    const project = resolveEffectiveProjectName(callerRecord, sessions)
      ?? callerRecord.projectName
      ?? projectOfSession(caller.sessionName ?? '');
    if (!project) {
      return { status: 'error', result: error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'project is unavailable') };
    }

    const explicitTaskId = rawTaskId?.trim();
    const targetSessionMatches = rawTarget?.trim() ? sessions.some((s) => s.name === rawTarget.trim()) : false;
    const taskIdCandidate = explicitTaskId || (rawTarget?.trim() && !targetSessionMatches ? rawTarget.trim() : undefined);

    let pair: NonNullable<ReturnType<ReturnType<typeof getTaskPairStore>['getPair']>> | undefined;
    if (taskIdCandidate) {
      pair = store.getPair(project, taskIdCandidate) ?? undefined;
      if (!pair) {
        const allPairs = store.listPairs(project);
        pair = allPairs.find((p) => p.state.taskId === taskIdCandidate) ?? undefined;
      }
    } else {
      const targetSessionName = (targetSessionMatches ? rawTarget?.trim() : undefined) || caller.sessionName!;
      const pairs = store.pairsForSession(targetSessionName);
      const active = pairs.filter((p) => TASK_PAIR_PARTICIPANT_STATUSES.includes(p.state.status));
      const focus = taskPairFocusOf(targetSessionName);
      pair = (focus ? active.find((p) => p.state.taskId === focus) : undefined) ?? active[0] ?? pairs[0];
    }

    if (!pair) {
      return { status: 'error', result: error(MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE, 'task pair not found') };
    }

    const isAuthorized = callerRecord.role === 'brain'
      || pair.state.brain === caller.sessionName
      || pair.state.executor === caller.sessionName
      || pair.state.auditor === caller.sessionName;

    if (!isAuthorized) {
      return {
        status: 'error',
        result: error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'only the project Brain or a current pair participant may access this pair identity'),
      };
    }

    return { status: 'ok', pair, taskId: pair.state.taskId };
  };

  const {
    identityScopeKey,
    identityProjectScopeKey,
    sessionScopeSubSessions,
    refreshAffectedIdentities,
    refreshedTargetNames,
    defaultIdentityRefreshAll,
  } = identityHelpers;


  const supervisionTaskIdentity = async (): Promise<PersistedSupervisionTaskAssignmentIdentity | undefined> => {
    if (!caller.sessionName) return undefined;
    const sessions = await sendSessions();
    const record = sessions.find((session) => session.name === caller.sessionName);
    if (!record?.sessionInstanceId || !record.runtimeEpoch) return undefined;
    return {
      sessionName: record.name,
      sessionInstanceId: record.sessionInstanceId,
      runtimeEpoch: record.runtimeEpoch,
      agentType: record.agentType,
      providerFamily: resolvePeerAuditProviderFamily(record),
    };
  };

  const withProjectBrainResetGuidance = async (
    task: ReturnType<SupervisionTaskRegistry['get']>,
    identity: PersistedSupervisionTaskAssignmentIdentity,
    detail: string,
    input: { assignmentId?: string; toRevision?: string } = {},
  ): Promise<string> => {
    if (!task) return detail;
    const sessions = await sendSessions();
    const authoritativeBrain = resolveAuthoritativeBrainIdentity(task.projectName, sessions);
    if (!authoritativeBrain || !supervisionIdentityMatches(authoritativeBrain, identity)) return detail;
    const assignment = input.assignmentId
      ? task.assignments.find((candidate) => candidate.assignmentId === input.assignmentId)
      : task.assignments.find((candidate) => candidate.role === 'implementer')
        ?? task.assignments.find((candidate) => candidate.role === 'coordinator')
        ?? task.assignments[0];
    return `${detail}. ${buildSupervisionBrainRevisionResetGuidance({
      taskId: task.taskId,
      assignmentId: input.assignmentId || assignment?.assignmentId,
      toRevision: input.toRevision || assignment?.auditRevision || task.currentRevision,
    })}`;
  };

  const handleSendMessage: MemoryMcpToolHandler = async (input) => {
    const sessions = await sendSessions();
    const effectiveProjectRoot = sendIdentityProjectRoot(caller, sessions);
    const args = pickAllowedMcpArgs(input, ['target', 'message', 'files', 'reply', 'command', 'audit', 'task', 'identity', 'broadcast', 'idempotencyKey', 'deliveryMode', 'clone', 'emergency', 'enmergency', 'enmergacy', CROSS_PROJECT_FORCE_FIELD]);
    const clone = parseCloneArg(args.clone);
    if (clone === 'invalid') return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'clone request is invalid');
    const audit = parseAuditArg(args.audit);
    if (audit === 'invalid') return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'audit request is invalid');
    const task = parseTaskArg(args.task);
    if (task && 'error' in task) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, task.error);
    // A session's working project directory is authoritative even when the
    // directory is not a Git checkout. Older/restored MCP registrations can
    // omit PROJECT_ROOT, so recover it from the live session record before
    // resolving a relative identity document.
    const identity = await parseSendIdentityArg(args.identity, effectiveProjectRoot);
    if (identity === 'invalid') return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'identity is invalid');
    const deliveryMode = sendDeliveryModeArg(args.deliveryMode);
    if (deliveryMode === 'invalid') return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'deliveryMode is invalid');
    const emergency = boolArg(args, 'emergency') ?? boolArg(args, 'enmergency') ?? boolArg(args, 'enmergacy');
    let boundServerId: string | null | undefined = deps.sendDeps?.boundServerId;
    if (boundServerId === undefined && !deps.sendDeps?.isOrgSubordinateTarget) {
      try {
        const loaded = deps.memorySearchOptions?.loadCredentials
          ? await deps.memorySearchOptions.loadCredentials()
          : await (await import('../bind/bind-flow.js')).loadCredentials();
        boundServerId = typeof loaded?.serverId === 'string' && loaded.serverId.trim()
          ? loaded.serverId.trim()
          : null;
      } catch {
        boundServerId = null;
      }
    }
    return dispatchSendMessage({ ...caller, projectRoot: effectiveProjectRoot }, {
      target: stringArg(args, 'target'),
      message: stringArg(args, 'message'),
      files: stringArrayArg(args, 'files'),
      reply: boolArg(args, 'reply'),
      ...(boolArg(args, SEND_COMMAND_FIELD) === true ? { command: true } : {}),
      ...(emergency ? { emergency: true } : {}),
      ...(audit ? { audit } : {}),
      ...(task ? { task } : {}),
      ...(identity ? { identity } : {}),
      broadcast: boolArg(args, 'broadcast'),
      ...(boolArg(args, CROSS_PROJECT_FORCE_FIELD) === true ? { force: true } : {}),
      idempotencyKey: stringArg(args, 'idempotencyKey'),
      ...(deliveryMode ? { deliveryMode } : {}),
      ...(clone ? { clone } : {}),
    }, sendDepsWithSessions(sessions, {
      isDispatchEnabled: () => deps.sendDeps?.isDispatchEnabled?.() ?? true,
      exactTargetOnly: true,
      ...(boundServerId !== undefined ? { boundServerId } : {}),
      applyProvisionedIdentity: async (target, provisionedIdentity) => {
        const saved = await identitySet({
          scope: SESSION_IDENTITY_SCOPES.SESSION,
          scopeKey: identityScopeKey(SESSION_IDENTITY_SCOPES.SESSION, target),
          content: provisionedIdentity.content,
          ...(provisionedIdentity.sourceFile ? { sourceFile: provisionedIdentity.sourceFile } : {}),
        }, identityOptions);
        if (saved.status !== 'ok') return { ok: false, error: saved.message };
        const refreshed = await refreshIdentityTarget(target);
        return refreshed.status === 'applied' || refreshed.status === 'pending'
          ? { ok: true }
          : { ok: false, error: refreshed.error ?? refreshed.reason ?? 'identity refresh unavailable' };
      },
    })) as unknown as Promise<ToolResult>;
  };

  const resolveNonPairIdentityMutation = async (
    scopeValue: Exclude<SessionIdentityScope, 'pair'>,
    rawTarget: string | undefined,
    localOverride: boolean,
    action: 'modify' | 'clear',
  ): Promise<
    | { status: 'error'; result: ToolResult }
    | {
      status: 'ok';
      target: SessionRecord;
      sharedHost: boolean;
      effectiveLocalOverride: boolean;
      downgradedToLocalOverride: boolean;
    }
  > => {
    const resolved = await resolveIdentityTarget(rawTarget);
    if (resolved.status === 'error') return resolved;
    const { target } = resolved;
    const callerRecord = (await sendSessions()).find((session) => session.name === caller.sessionName);
    if (caller.isParticipantTurn && (
      scopeValue === SESSION_IDENTITY_SCOPES.USER
      || (scopeValue === SESSION_IDENTITY_SCOPES.PROJECT && !localOverride)
    )) {
      return {
        status: 'error',
        result: error(
          MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
          `shared-session participant turns may not ${action} user or canonical project identity`,
        ),
      };
    }
    if ((scopeValue === SESSION_IDENTITY_SCOPES.USER || scopeValue === SESSION_IDENTITY_SCOPES.PROJECT)
      && callerRecord?.role !== 'brain') {
      return {
        status: 'error',
        result: error(
          MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
          `only the project Brain may ${action === 'clear' ? 'clear' : 'change'} user/project identity defaults`,
        ),
      };
    }
    const sharedHost = await resolveIsSharedHost();
    if (sharedHost && scopeValue === SESSION_IDENTITY_SCOPES.USER) {
      return {
        status: 'error',
        result: error(
          MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
          `user-scope identity cannot be ${action === 'clear' ? 'cleared' : 'modified'} from a shared or contributed host; update user identity in IM.codes web settings or use local project/session identity instead`,
        ),
      };
    }
    const effectiveLocalOverride = scopeValue === SESSION_IDENTITY_SCOPES.PROJECT
      ? (localOverride || sharedHost)
      : false;
    const downgradedToLocalOverride = sharedHost
      && scopeValue === SESSION_IDENTITY_SCOPES.PROJECT
      && !localOverride;
    return {
      status: 'ok',
      target,
      sharedHost,
      effectiveLocalOverride,
      downgradedToLocalOverride,
    };
  };

  const handlers: Record<MemoryMcpToolName, MemoryMcpToolHandler> = {
    [MEMORY_MCP_TOOL_NAMES.PAIR_TASK_GET]: async (input) => {
      const taskId = typeof input === 'object' && input !== null && typeof (input as Record<string, unknown>).taskId === 'string' ? String((input as Record<string, unknown>).taskId) : undefined;
      const access = pairChecklistAccess(caller, await sendSessions(), taskId);
      if (access.status !== 'ok') return pairAccessError(access, caller);
      const current = refreshPairChecklistAccess(caller, access.pair);
      if (current.status !== 'ok') return pairAccessError(current, caller);
      const view = pairChecklistView(current.pair)!;
      const profile = await getLocalSessionIdentityProfile(SESSION_IDENTITY_SCOPES.PAIR, sessionIdentityPairKey(access.pair.state.taskId)).catch(() => null);
      return {
        ...view,
        pairIdentity: profile?.content ?? null,
      };
    },
    [MEMORY_MCP_TOOL_NAMES.PAIR_TASK_UPDATE]: async (input) => {
      const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
      const markdown = typeof args.markdown === 'string' ? args.markdown : undefined;
      const title = typeof args.title === 'string' ? args.title.trim() : undefined;
      const viewers = args.titleViewerUserIds;
      if (viewers !== undefined && (!Array.isArray(viewers) || viewers.length === 0 || viewers.length > TASK_PAIR_TITLE_ACCESS_MAX_USERS || viewers.some((id) => typeof id !== 'string' || !id.trim() || id.length > TASK_PAIR_TITLE_ACCESS_MAX_USER_CHARS))) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'titleViewerUserIds must contain 1..64 non-empty user ids');
      if (markdown === undefined && !title && viewers === undefined) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'markdown, title or titleViewerUserIds is required');
      const access = pairChecklistAccess(caller, await sendSessions(), typeof args.taskId === 'string' ? args.taskId : undefined);
      if (access.status !== 'ok') return pairAccessError(access, caller);
      const current = refreshPairChecklistAccess(caller, access.pair);
      if (current.status !== 'ok') return pairAccessError(current, caller);
      const pair = current.pair;
      captureTaskPairCallerAuthority(pair.project, pair.state.taskId, caller.sessionName, { caller });
      if (viewers !== undefined) {
        if (!caller.serverId || pair.state.brain !== caller.sessionName) return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'only the project Brain may update legacy title viewer metadata');
        if (!taskPairService.grantTaskPairTitle(pair.project, pair.state.taskId, caller.serverId, viewers as string[], caller.sessionName, title)) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'invalid title or title viewer grant');
      } else if (title) {
        const savedTitle = taskPairService.setTaskPairTitle(pair.project, pair.state.taskId, title, caller.sessionName ?? 'unknown');
        if (!savedTitle) return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'only the project Brain may set a valid task title');
      }
      const latest = getTaskPairStore().getPair(pair.project, pair.state.taskId);
      const saved = markdown !== undefined && latest ? savePairBrief(latest, markdown, caller.sessionName ?? 'unknown') : latest;
      if (!saved) return pairAccessError({ status: 'forbidden', pair }, caller);
      return pairChecklistView(saved)!;
    },
    [MEMORY_MCP_TOOL_NAMES.PAIR_TASK_CHECK]: async (input) => {
      const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
      const items = Array.isArray(args.items) && args.items.every((item) => Number.isInteger(item) && Number(item) > 0) ? args.items.map(Number) : undefined;
      const box = args.box === 'implemented' || args.box === 'audited' ? args.box : undefined;
      if (!items || !box || typeof args.checked !== 'boolean') return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'items, box and checked are required');
      const access = pairChecklistAccess(caller, await sendSessions(), typeof args.taskId === 'string' ? args.taskId : undefined);
      if (access.status !== 'ok') return pairAccessError(access, caller);
      const current = refreshPairChecklistAccess(caller, access.pair);
      if (current.status !== 'ok') return pairAccessError(current, caller);
      const pair = current.pair;
      captureTaskPairCallerAuthority(pair.project, pair.state.taskId, caller.sessionName, { caller });
      const markdown = updateTaskPairChecklist(pair.state.brief ?? '', items, box, args.checked);
      const saved = savePairBrief(pair, markdown, caller.sessionName ?? 'unknown');
      if (!saved) return pairAccessError({ status: 'forbidden', pair }, caller);
      const settled = taskPairService.settleResumedPairIfActive(pair.project, pair.state.taskId, { actor: caller.sessionName ?? undefined, now: Date.now() }) ?? saved;
      return pairChecklistView(settled)!;
    },
    [MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['taskId', 'action', 'resource', 'mode', 'ttlMs', 'renew']);
      const rawAction = args.action;
      const action = rawAction === undefined ? TASK_PAIR_RESOURCE_CLAIM_ACTIONS[0] : rawAction;
      if (typeof action !== 'string' || !(TASK_PAIR_RESOURCE_CLAIM_ACTIONS as readonly string[]).includes(action)) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'action must be claim or release');
      }
      const hasResourceArg = args.resource !== undefined;
      const resource = typeof args.resource === 'string' ? args.resource.trim() : '';
      if (hasResourceArg && !resource) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'resource must be a non-empty string');
      }
      const taskIdArg = typeof args.taskId === 'string' ? args.taskId : undefined;
      const resolvePairAccess = async () => {
        const access = pairChecklistAccess(caller, await sendSessions(), taskIdArg);
        if (access.status !== 'ok') return { ok: false as const, errorResult: pairAccessError(access, caller) };
        return { ok: true as const, pair: access.pair };
      };
      if (action === TASK_PAIR_RESOURCE_CLAIM_ACTIONS[1]) {
        const resolved = await resolvePairAccess();
        if (!resolved.ok) return resolved.errorResult;
        const result = taskPairService.releaseResource({
          project: resolved.pair.project,
          taskId: resolved.pair.state.taskId,
          actor: caller.sessionName ?? 'unknown',
          ...(resource ? { resource } : {}),
        });
        if (!result.ok) {
          const mcpReason = result.reason === 'forbidden'
            ? MCP_ERROR_REASONS.SCOPE_FORBIDDEN
            : result.reason === 'validation_failed'
              ? MCP_ERROR_REASONS.VALIDATION_FAILED
              : MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE;
          const msg = result.reason === 'forbidden'
            ? 'only the claim owner or task Brain may release this resource claim'
            : result.reason === 'validation_failed'
              ? 'resource must be a non-empty string'
              : 'task pair not found';
          return error(mcpReason, msg);
        }
        return {
          status: 'ok',
          released: true,
          releasedClaims: result.released,
          claims: result.pair.resourceClaims ?? [],
        };
      }
      const mode = (TASK_PAIR_RESOURCE_MODES as readonly string[]).includes(String(args.mode ?? ''))
        ? args.mode as import('../../shared/task-pair.js').TaskPairResourceMode
        : undefined;
      const ttlProvided = args.ttlMs !== undefined;
      const ttlValid = !ttlProvided || (typeof args.ttlMs === 'number' && Number.isInteger(args.ttlMs));
      const ttlMs = ttlProvided ? (typeof args.ttlMs === 'number' ? args.ttlMs : NaN) : TASK_PAIR_RESOURCE_DEFAULT_TTL_MS;
      if (!resource || !mode || !ttlValid || ttlMs < TASK_PAIR_RESOURCE_MIN_TTL_MS || ttlMs > TASK_PAIR_RESOURCE_MAX_TTL_MS) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'resource, mode and ttlMs (1m..24h) are required');
      }
      const resolved = await resolvePairAccess();
      if (!resolved.ok) return resolved.errorResult;
      const result = taskPairService.claimResource({
        project: resolved.pair.project,
        taskId: resolved.pair.state.taskId,
        owner: caller.sessionName ?? 'unknown',
        resource,
        mode,
        ttlMs,
      });
      if (!result.ok) return { status: 'error', reason: 'resource_conflict', message: 'resource is already held', conflict: result.conflict };
      return { status: 'ok', claimed: true, claim: result.claim, claims: result.pair.resourceClaims ?? [] };
    },
    [MEMORY_MCP_TOOL_NAMES.CALLBACK_UPDATE]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['callbackId', 'status', 'summary', 'source', 'relatedTaskId', 'metadata']);
      const callbackId = typeof args.callbackId === 'string' ? args.callbackId.trim() : '';
      if (!isValidCallbackId(callbackId)) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'valid callbackId (cb_...) is required');
      }
      if (!isCallbackUpdateStatus(args.status)) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `status must be one of: ${CALLBACK_UPDATE_STATUSES.join(', ')}`);
      }
      const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
      if (!summary || summary.length > CALLBACK_MAX_SUMMARY_CHARS) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `summary is required and must be <= ${CALLBACK_MAX_SUMMARY_CHARS} chars`);
      }
      let sourceFilter: string | undefined;
      if (args.source !== undefined) {
        const normalizedSource = normalizeCallbackSource(args.source);
        if (!normalizedSource) {
          return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'invalid callback source');
        }
        sourceFilter = normalizedSource;
      }
      let relatedTaskId: string | undefined;
      if (args.relatedTaskId !== undefined) {
        if (typeof args.relatedTaskId !== 'string' || !args.relatedTaskId.trim() || args.relatedTaskId.trim().length > CALLBACK_MAX_RELATED_TASK_ID_CHARS) {
          return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `relatedTaskId must be a non-empty string <= ${CALLBACK_MAX_RELATED_TASK_ID_CHARS} chars`);
        }
        relatedTaskId = args.relatedTaskId.trim();
      }
      const metaCheck = validateCallbackMetadata(args.metadata);
      if (!metaCheck.ok) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, metaCheck.error);
      }
      const callbackStore = deps.callbackStore ?? getCallbackTaskStore();
      const record = callbackStore.getCallback(callbackId);
      if (!record) {
        return error(MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE, 'callback not found');
      }
      if (sourceFilter && record.source !== sourceFilter) {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, `callback source mismatch: expected ${record.source}`);
      }
      const sessions = await sendSessions();
      if (!isCallbackCallerAuthorized(caller, record, sessions)) {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'only the matching project Brain or assigned callback targetSession may update this callback');
      }
      const updated = callbackStore.updateCallback({
        callbackId,
        status: args.status,
        summary,
        ...(sourceFilter ? { source: sourceFilter } : {}),
        ...(relatedTaskId !== undefined ? { relatedTaskId } : {}),
        ...(metaCheck.value !== undefined ? { metadata: metaCheck.value } : {}),
      });
      if (!updated.ok) {
        return error(
          updated.reason === 'not_found'
            ? MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE
            : updated.reason === 'source_mismatch'
              ? MCP_ERROR_REASONS.SCOPE_FORBIDDEN
              : MCP_ERROR_REASONS.VALIDATION_FAILED,
          updated.error,
        );
      }
      return { status: 'ok', callback: updated.record };
    },
    [MEMORY_MCP_TOOL_NAMES.SEARCH_MEMORY]: async (input) => {
      const gate = memoryGate(deps, MEMORY_FEATURE_FLAGS_BY_NAME.quickSearch, MEMORY_MCP_DISABLED_FLAGS.QUICK_SEARCH, { items: [] });
      if (gate) return gate;
      const args = pickAllowedMcpArgs(input, ['query', 'limit', 'sources', 'includeKnowledge']);
      const query = stringArg(args, 'query');
      if (!query) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'query is required');
      const limit = numberArg(args, 'limit');
      const hasExplicitSourceArgs = args.sources !== undefined || args.includeKnowledge !== undefined;
      try {
        const scopedCaller = memoryCaller();
        const projectId = callerProjectId(scopedCaller);
        const { resolveEffectiveSharedSession } = await import('../../shared/important-memory.js');
        const { SEARCH_MEMORY_SOURCES, normalizeSearchMemorySources } = await import('../../shared/knowledge-mounts.js');
        const activeSources = normalizeSearchMemorySources(args.sources, args.includeKnowledge);
        const wantMemory = activeSources.includes(SEARCH_MEMORY_SOURCES.MEMORY);
        const wantKnowledge = activeSources.includes(SEARCH_MEMORY_SOURCES.KNOWLEDGE);
        const wantHistory = activeSources.includes(SEARCH_MEMORY_SOURCES.HISTORY);
        const sharedSession = resolveEffectiveSharedSession({
          participantTurn: caller.isParticipantTurn,
          namespaceScope: scopedCaller.namespace.scope,
        });
        const { searchCachedImportantMemories } = await import('../context/important-memory-cache.js');
        const { getLocalOrgUnitsSnapshot } = await import('./org-units-local-store.js');
        const { extractSessionOrgProjectKeys, resolveOrgUnitAncestorChain, resolveSessionOrgUnitId } = await import('../../shared/org-units.js');
        const extractedOrgKeys = extractSessionOrgProjectKeys({
          projectName: caller.projectName,
          contextNamespace: scopedCaller.namespace,
        });
        let orgUnitIds: string[] = [];
        try {
          const orgSnap = getLocalOrgUnitsSnapshot();
          if (orgSnap && caller.sessionName) {
            const parentSession = (() => {
              try {
                return getSession(caller.sessionName!)?.parentSession?.trim() || null;
              } catch {
                return null;
              }
            })();
            const boundUnitId = resolveSessionOrgUnitId(orgSnap.bindings, {
              serverId: caller.serverId ?? null,
              sessionName: caller.sessionName,
              parentSession,
              projectKey: extractedOrgKeys.projectKey ?? (projectId || null),
              canonicalProjectKey: extractedOrgKeys.canonicalProjectKey ?? null,
            });
            if (boundUnitId) {
              orgUnitIds = resolveOrgUnitAncestorChain(orgSnap.units, boundUnitId).map((u) => u.id);
            }
          }
        } catch {
          orgUnitIds = [];
        }
        const effectiveLimit = Math.max(1, limit ?? 10);
        let importantHits: Array<Record<string, unknown>> = [];
        if (wantMemory) {
          try {
            // Always filter by owner userId even in shared sessions (and exclude user scope simultaneously).
            const found = searchCachedImportantMemories({
              query,
              userId: scopedCaller.userId,
              orgUnitIds,
              projectKey: projectId || null,
              sharedSession,
              limit: effectiveLimit,
              dbPath: deps.importantMemoryClientOptions?.dbPath,
            });
            importantHits = found.map(({ record, score }) => ({
              id: record.id,
              memoryId: record.id,
              recordKind: 'important_memory',
              scopeType: record.scopeType,
              scopeId: record.scopeId,
              tier: record.tier,
              title: record.title,
              content: record.content,
              summary: `${record.title}: ${record.content.slice(0, 200)}`,
              category: record.category,
              topicKey: record.topicKey,
              locked: record.locked,
              updatedAt: record.updatedAt,
              relevanceScore: score,
              source: 'important_memory',
            }));
          } catch {
            importantHits = [];
          }
        }
        const degradedReasons: string[] = [];
        let knowledgeHits: Array<Record<string, unknown>> = [];
        const knowledgePromise = wantKnowledge
          ? (async () => {
              try {
                const { searchMountedKnowledgeForMemoryTool } = await import('./search-memory-knowledge.js');
                const credentials = await resolveMemoryMcpCredentials(participantSearchOptions ?? {}).catch(() => null);
                const kRes = await searchMountedKnowledgeForMemoryTool({
                  query,
                  limit: effectiveLimit,
                  orgUnitIds,
                  projectKey: projectId || null,
                  sessionName: caller.sessionName ?? undefined,
                  sharedSession,
                  credentials: credentials ?? null,
                  loadSharedMachineAuthority: participantSearchOptions?.loadSharedMachineAuthority,
                  refreshSharedMachineAuthority: participantSearchOptions?.refreshSharedMachineAuthority,
                  requireSharedMachineAuthority: participantSearchOptions?.requireSharedMachineAuthority,
                  fetchImpl: participantSearchOptions?.fetchImpl,
                });
                if (kRes.degradedReason) degradedReasons.push(kRes.degradedReason);
                knowledgeHits = kRes.hits as unknown as Array<Record<string, unknown>>;
              } catch {
                degradedReasons.push('knowledge_search_failed');
              }
            })()
          : Promise.resolve();
        let historyItems: Array<Record<string, unknown>> = [];
        let localUnavailable = false;
        let historyResult: MemoryMcpSearchResult | null = null;
        if (wantHistory && projectId) {
          historyResult = await searchMemory({
            query,
            namespace: scopedCaller.namespace,
            currentEnterpriseId: scopedCaller.namespace.enterpriseId,
            repo: projectId,
            includeLegacyPersonalOwner: !caller.isParticipantTurn,
            limit,
          });
          localUnavailable = Boolean(historyResult.localUnavailable);
          historyItems = historyResult.items
            .filter((item) => item.projectId === projectId)
            .map((item) => compactSearchHit(item, scopedCaller.namespace));
        }
        await knowledgePromise;
        const mergedDegradedReasons: string[] = [];
        if (historyResult?.degradedReasons) {
          for (const r of historyResult.degradedReasons) {
            if (r && !mergedDegradedReasons.includes(r)) mergedDegradedReasons.push(r);
          }
        }
        for (const r of degradedReasons) {
          if (r && !mergedDegradedReasons.includes(r)) mergedDegradedReasons.push(r);
        }
        if (
          !projectId
          && (wantHistory || !hasExplicitSourceArgs)
          && importantHits.length === 0
          && knowledgeHits.length === 0
        ) {
          return {
            status: 'ok',
            reason: MEMORY_PROJECT_SCOPE_REASON.UNAVAILABLE,
            items: [],
            ...(hasExplicitSourceArgs ? { sources: activeSources } : {}),
          };
        }
        // Preserve important memories at top while guaranteeing room for knowledge & history hits.
        const buckets = [importantHits, knowledgeHits, historyItems].filter((b) => b.length > 0);
        const items: Array<Record<string, unknown>> = [];
        if (buckets.length === 1) {
          items.push(...buckets[0]!.slice(0, effectiveLimit));
        } else {
          const perBucketReserve = Math.max(1, Math.floor(effectiveLimit / buckets.length));
          const used = new Set<Record<string, unknown>>();
          for (const bucket of buckets) {
            for (const item of bucket.slice(0, perBucketReserve)) {
              if (items.length >= effectiveLimit) break;
              items.push(item);
              used.add(item);
            }
          }
          for (const bucket of buckets) {
            for (const item of bucket) {
              if (items.length >= effectiveLimit) break;
              if (used.has(item)) continue;
              items.push(item);
              used.add(item);
            }
          }
        }
        return {
          status: 'ok',
          sources: activeSources,
          ...(localUnavailable && historyResult ? localUnavailableToolFields(historyResult) : {}),
          ...(mergedDegradedReasons.length > 0 ? { degradedReasons: mergedDegradedReasons } : {}),
          items,
        };
      } catch (err) {
        return sanitizeCaughtError(err);
      }
    },
    [MEMORY_MCP_TOOL_NAMES.LIST_MEMORY_SUMMARIES]: async (input) => {
      const gate = memorySurfaceGate(deps, { items: [] });
      if (gate) return gate;
      const args = pickAllowedMcpArgs(input, ['projectionClass', 'limit']);
      const limit = numberArg(args, 'limit');
      const scopedCaller = memoryCaller();
      try {
        const projectId = callerProjectId(scopedCaller);
        if (!projectId) return { status: 'ok', reason: MEMORY_PROJECT_SCOPE_REASON.UNAVAILABLE, items: [] };
        const result = await listMemorySummaries({
          namespace: scopedCaller.namespace,
          currentEnterpriseId: scopedCaller.namespace.enterpriseId,
          repo: projectId,
          userId: scopedCaller.userId,
          includeLegacyPersonalOwner: !caller.isParticipantTurn,
          projectionClass: listProjectionClassArg(args),
          limit,
        });
        const items = result.items
          .filter((item) => item.projectId === projectId)
          .map((item) => compactSearchHit(item, scopedCaller.namespace));
        return {
          status: 'ok',
          ...(result.localUnavailable ? localUnavailableToolFields(result) : {}),
          items,
        };
      } catch (err) {
        return sanitizeCaughtError(err);
      }
    },
    [MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES]: async (input) => {
      const gate = memorySurfaceGate(deps, { sources: [] });
      if (gate) return gate;
      // `serverId` stays in MEMORY_MCP_FORBIDDEN_ARG_NAMES — see
      // shared/memory-mcp-contracts.ts. Callers cannot influence routing
      // by supplying any identity-binding field; the orchestrator resolves
      // `originServerId` from cache or cloud, never from input.
      const args = pickAllowedMcpArgs(input, ['projectionId', 'observationId', 'kind', 'ref']);
      let projectionId = stringArg(args, 'projectionId');
      let observationId = stringArg(args, 'observationId');
      let kind = stringArg(args, 'kind');
      const ref = stringArg(args, 'ref');
      if (kind && kind !== 'projection' && kind !== 'observation') {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'kind must be projection or observation');
      }
      if (ref && (projectionId || observationId)) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'ref cannot be combined with projectionId or observationId');
      }
      const scopedCaller = memoryCaller();
      const projectId = callerProjectId(scopedCaller);
      const emptySources = () => ({
        status: 'ok',
        reason: MEMORY_PROJECT_SCOPE_REASON.UNAVAILABLE,
        ...(ref ? { ref } : {}),
        ...(projectionId ? { projectionId } : {}),
        ...(observationId ? { observationId } : {}),
        sourceEventCount: 0,
        sources: [],
      });
      if (!projectId && !ref && !projectionId && !observationId) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'projectionId, observationId, or ref is required');
      }
      if (!projectId) return emptySources();
      if (ref) {
        const candidates = await resolveMemoryShortRefCandidatesWithStore(ref, scopedCaller.namespace);
        if (candidates.length === 0) return { status: 'ok', ref, sourceEventCount: 0, sources: [] };
        // A digest collision (two records deriving one handle) should never
        // happen at 65 bits. If it does, answering with one of them would be a
        // silently wrong memory — but refusing outright throws away information
        // the caller can use. Expand every candidate and let the caller judge,
        // flagged so it is never mistaken for a single authoritative answer.
        if (candidates.length > 1) {
          // The single-candidate path below rejects a kind that disagrees with
          // the ref; the ambiguous path must enforce the same contract rather
          // than quietly ignoring the caller's constraint.
          if (kind && candidates.some((candidate) => candidate.kind !== kind)) {
            return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'source lookup kind does not match the supplied ref');
          }
          const expanded = [];
          for (const candidate of candidates.slice(0, AMBIGUOUS_REF_CANDIDATE_CAP)) {
            const identity = candidate.kind === 'observation'
              ? { kind: candidate.kind, observationId: candidate.id }
              : { kind: candidate.kind, projectionId: candidate.id };
            try {
              if (candidate.kind === 'observation') {
                expanded.push({ ...identity, ...(await memoryGetSources({ observationId: candidate.id, kind: 'observation' }, scopedCaller)) });
                continue;
              }
              const candidateResult = await orchestrator(candidate.id, scopedCaller);
              if (candidateResult.status === 'error') {
                expanded.push({ ...identity, unavailable: candidateResult.message });
                continue;
              }
              const { status: _candidateStatus, ...candidatePayload } = candidateResult;
              expanded.push({ ...identity, ...candidatePayload });
            } catch {
              expanded.push({ ...identity, unavailable: 'expansion failed' });
            }
          }
          return {
            status: 'ok',
            ref,
            ambiguousRef: true,
            // Expansion is bounded, so say how many records the handle actually
            // covers. Reporting only the expanded subset while calling it every
            // match would send the caller away believing it had seen them all.
            candidateCount: candidates.length,
            truncated: candidates.length > expanded.length,
            candidates: expanded,
            sourceEventCount: 0,
            sources: [],
          };
        }
        const resolved = candidates[0]!;
        if (kind && kind !== resolved.kind) {
          return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'source lookup kind does not match the supplied ref');
        }
        kind = resolved.kind;
        if (resolved.kind === 'observation') observationId = resolved.id;
        else projectionId = resolved.id;
      }
      if ((projectionId && observationId) || (!projectionId && !observationId)) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'projectionId, observationId, or ref is required');
      }
      if ((kind === 'observation' && !observationId) || (kind === 'projection' && !projectionId)) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'source lookup kind does not match the supplied id');
      }
      try {
        if (observationId) {
          return { status: 'ok', ...(await memoryGetSources({ observationId, kind: 'observation' }, scopedCaller)) };
        }
        const result = await orchestrator(projectionId!, scopedCaller);
        if (result.status === 'error') {
          // Orchestrator reason values are the same string literals declared
          // in MCP_ERROR_REASONS, so they are valid MCPErrorReason values.
          return error(result.reason as MCPErrorReason, result.message);
        }
        // status === 'ok' branch. Spread directly so output preserves
        // `originServerId`, `partial`, `sources`, etc.
        const { status: _status, ...payload } = result;
        return { status: 'ok', ...payload };
      } catch (err) {
        return sanitizeCaughtError(err);
      }
    },
    [MEMORY_MCP_TOOL_NAMES.ARCHIVE_MEMORY]: async (input) => {
      const gate = memorySurfaceGate(deps);
      if (gate) return gate;
      const args = pickAllowedMcpArgs(input, ['projectionId', 'ref']);
      const scopedCaller = scopedCallerForDeps(caller, deps);
      const projectionId = await resolveProjectionRefArg(args, scopedCaller.namespace);
      if (typeof projectionId !== 'string') return projectionId;
      return retireProjection(projectionId, scopedCaller, 'archive');
    },
    [MEMORY_MCP_TOOL_NAMES.RESTORE_MEMORY]: async (input) => {
      const gate = memorySurfaceGate(deps);
      if (gate) return gate;
      const args = pickAllowedMcpArgs(input, ['projectionId', 'ref']);
      const scopedCaller = scopedCallerForDeps(caller, deps);
      const projectionId = await resolveProjectionRefArg(args, scopedCaller.namespace);
      if (typeof projectionId !== 'string') return projectionId;
      const projection = await loadManageableProjection(projectionId, scopedCaller, getProcessedProjectionById);
      if (isToolResultValue(projection)) return projection;
      const changed = await restoreArchivedMemory(projectionId);
      if (changed) publishRuntimeMemoryCacheInvalidation({ kind: 'projection', projectionId, namespace: projection.namespace });
      return { status: 'ok', projectionId, changed };
    },
    [MEMORY_MCP_TOOL_NAMES.DELETE_MEMORY]: async (input) => {
      const gate = memorySurfaceGate(deps);
      if (gate) return gate;
      const args = pickAllowedMcpArgs(input, ['projectionId', 'observationId', 'ref']);
      const scopedCaller = scopedCallerForDeps(caller, deps);
      const target = await resolveMemoryRefArg(args, scopedCaller.namespace);
      if (!isMemoryRefTarget(target)) return target;
      if (target.kind === 'observation') {
        const observation = await getContextStoreClient().run<ContextObservationRow | null>('getContextObservationById', [target.id]);
        if (!observation) {
          return error(MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE, 'observation not found');
        }
        const scopeError = await checkObservationMutationScope(observation, scopedCaller);
        if (scopeError) return scopeError;
        const changed = await getContextStoreClient().run<boolean>('deleteContextObservation', [target.id]);
        if (changed) {
          publishRuntimeMemoryCacheInvalidation({
            kind: 'observation',
            observationId: target.id,
            namespace: scopedCaller.namespace,
          });
        }
        return { status: 'ok', observationId: target.id, changed };
      }
      return retireProjection(target.id, scopedCaller, 'delete');
    },
    [MEMORY_MCP_TOOL_NAMES.UPDATE_MEMORY]: async (input) => {
      const gate = memorySurfaceGate(deps);
      if (gate) return gate;
      const args = pickAllowedMcpArgs(input, ['projectionId', 'observationId', 'ref', 'text']);
      const text = stringArg(args, 'text');
      if (!text) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'text is required');
      const scopedCaller = scopedCallerForDeps(caller, deps);
      const target = await resolveMemoryRefArg(args, scopedCaller.namespace);
      if (!isMemoryRefTarget(target)) return target;
      if (target.kind === 'observation') {
        const observation = await getContextStoreClient().run<ContextObservationRow | null>('getContextObservationById', [target.id]);
        if (!observation) {
          return error(MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE, 'observation not found');
        }
        const scopeError = await checkObservationMutationScope(observation, scopedCaller);
        if (scopeError) return scopeError;
        const updated = await getContextStoreClient().run<ContextObservationRow | null>('updateContextObservationText', [{
          observationId: target.id,
          text,
          updatedByUserId: scopedCaller.userId,
        }]);
        if (!updated) return error(MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE, 'observation could not be updated');
        publishRuntimeMemoryCacheInvalidation({
          kind: 'observation',
          observationId: target.id,
          namespace: scopedCaller.namespace,
        });
        return { status: 'ok', observationId: target.id, changed: true };
      }
      const projection = await loadManageableProjection(target.id, scopedCaller, getProcessedProjectionById);
      if (isToolResultValue(projection)) return projection;
      const updated = await updateProcessedProjectionSummary({
        projectionId: target.id,
        summary: text,
        ownerUserId: scopedCaller.userId,
        updatedByUserId: scopedCaller.userId,
      });
      if (!updated) return error(MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE, 'projection is not available in the caller namespace');
      publishRuntimeMemoryCacheInvalidation({ kind: 'projection', projectionId: target.id, namespace: updated.namespace });
      return { status: 'ok', projectionId: target.id, changed: true };
    },
    [MEMORY_MCP_TOOL_NAMES.MEMORY_FEEDBACK]: async (input) => {
      const gate = memorySurfaceGate(deps);
      if (gate) return gate;
      const args = pickAllowedMcpArgs(input, ['projectionId', 'ref', 'feedback', 'reason']);
      const feedback = stringArg(args, 'feedback');
      if (feedback !== 'not_relevant' && feedback !== 'relevant') {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'feedback must be not_relevant or relevant');
      }
      const scopedCaller = scopedCallerForDeps(caller, deps);
      const projectionId = await resolveProjectionRefArg(args, scopedCaller.namespace);
      if (typeof projectionId !== 'string') return projectionId;
      if (feedback === 'not_relevant') {
        const retired = await retireProjection(projectionId, scopedCaller, 'archive', {
          reason: stringArg(args, 'reason') ?? feedback,
        });
        return retired.status === 'ok' ? { ...retired, feedback, action: 'archived' } : retired;
      }
      const projection = await loadManageableProjection(projectionId, scopedCaller, getProcessedProjectionById);
      if (isToolResultValue(projection)) return projection;
      await recordMemoryHits([projectionId]);
      publishRuntimeMemoryCacheInvalidation({ kind: 'projection', projectionId, namespace: projection.namespace });
      return { status: 'ok', projectionId, feedback, action: 'hit_recorded', changed: true };
    },
    [MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION]: async (input) => {
      const gate = memoryGate(deps, MEMORY_FEATURE_FLAGS_BY_NAME.observationStore, MEMORY_MCP_DISABLED_FLAGS.OBSERVATION_STORE);
      if (gate) return gate;
      if (caller.isParticipantTurn && (!caller.userId.trim() || caller.userId === AMBIGUOUS_PARTICIPANT_ACTOR)) {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'participant identity is ambiguous or unavailable for saving observations');
      }
      const args = pickAllowedMcpArgs(input, ['content', 'tags', 'turnId', 'idempotencyKey', 'replacesRef', 'targetScope']);
      const targetScopeArg = stringArg(args, 'targetScope');
      if (caller.isParticipantTurn && targetScopeArg === 'personal') {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'personal observations are not available during a shared-session participant turn');
      }
      const replacesRef = stringArg(args, 'replacesRef');
      let pendingReplaces: { kind: 'observation' | 'projection'; id: string; scope?: string; namespace?: ContextNamespace } | null = null;
      let scopedCallerForReplaces: ReturnType<typeof scopedCallerForDeps> | null = null;
      if (replacesRef) {
        const scopedCaller = scopedCallerForDeps(caller, deps);
        scopedCallerForReplaces = scopedCaller;
        let resolvedReplaces = await resolveMemoryRefArg({ ref: replacesRef }, scopedCaller.namespace);
        if (!isMemoryRefTarget(resolvedReplaces) && scopedCaller.namespace.projectId) {
          const sharedScopes: Array<'project_shared' | 'workspace_shared' | 'org_shared'> = ['project_shared', 'workspace_shared', 'org_shared'];
          for (const candidateScope of sharedScopes) {
            if (candidateScope === scopedCaller.namespace.scope) continue;
            const candidateNs: ContextNamespace = { ...scopedCaller.namespace, scope: candidateScope };
            const alt = await resolveMemoryRefArg({ ref: replacesRef }, candidateNs);
            if (isMemoryRefTarget(alt)) {
              resolvedReplaces = alt;
              break;
            }
          }
        }
        if (!isMemoryRefTarget(resolvedReplaces)) {
          return resolvedReplaces;
        }
        if (resolvedReplaces.kind === 'observation') {
          if (targetScopeArg && isMemoryScope(targetScopeArg) && isSharedProjectionScope(targetScopeArg)) {
            return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, `targetScope (${targetScopeArg}) conflicts with local observation replacement`);
          }
          const observation = await getContextStoreClient().run<ContextObservationRow | null>('getContextObservationById', [resolvedReplaces.id]);
          if (observation) {
            const scopeError = await checkObservationMutationScope(observation, scopedCaller);
            if (scopeError) return scopeError;
            if (targetScopeArg && targetScopeArg !== observation.scope) {
              return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, `targetScope (${targetScopeArg}) conflicts with replaced observation scope (${observation.scope})`);
            }
            pendingReplaces = { kind: 'observation', id: resolvedReplaces.id };
          }
        } else {
          const projection = await getProcessedProjectionById(resolvedReplaces.id);
          if (projection) {
            if (scopedCaller.isParticipantTurn && projection.namespace.scope === 'personal') {
              return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'personal memory cannot be replaced during a shared-session participant turn');
            }
            const effectiveManageCaller = (
              isSharedProjectionScope(projection.namespace.scope)
              && projection.namespace.scope !== scopedCaller.namespace.scope
            )
              ? { ...scopedCaller, namespace: { ...scopedCaller.namespace, scope: projection.namespace.scope } }
              : scopedCaller;
            const manageable = await loadManageableProjection(resolvedReplaces.id, effectiveManageCaller, getProcessedProjectionById);
            if (isToolResultValue(manageable)) return manageable;
            if (targetScopeArg && targetScopeArg !== projection.namespace.scope) {
              return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, `targetScope (${targetScopeArg}) conflicts with replaced projection scope (${projection.namespace.scope})`);
            }
            pendingReplaces = { kind: 'projection', id: resolvedReplaces.id, scope: projection.namespace.scope, namespace: projection.namespace };
          } else if (
            (resolvedReplaces.namespace && isSharedProjectionScope(resolvedReplaces.namespace.scope))
            || isSharedProjectionScope(scopedCaller.namespace.scope)
            || (targetScopeArg && isMemoryScope(targetScopeArg) && isSharedProjectionScope(targetScopeArg))
          ) {
            const inferredRemoteNs = resolvedReplaces.namespace ?? (
              isSharedProjectionScope(scopedCaller.namespace.scope) ? scopedCaller.namespace : undefined
            );
            if (targetScopeArg && inferredRemoteNs && targetScopeArg !== inferredRemoteNs.scope) {
              return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, `targetScope (${targetScopeArg}) conflicts with replaced projection scope (${inferredRemoteNs.scope})`);
            }
            // Remote-origin shared projection may live on cloud without a local SQLite row.
            const effectiveRemoteScope = targetScopeArg ?? inferredRemoteNs?.scope ?? scopedCaller.namespace.scope;
            pendingReplaces = {
              kind: 'projection',
              id: resolvedReplaces.id,
              scope: effectiveRemoteScope,
              ...(inferredRemoteNs ? { namespace: inferredRemoteNs } : {}),
            };
          } else {
            if (scopedCaller.isParticipantTurn || (targetScopeArg && targetScopeArg !== 'personal')) {
              return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'personal projection replacement is outside the caller scope');
            }
            const projectId = callerProjectId(scopedCaller);
            if (!projectId) return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, MEMORY_PROJECT_SCOPE_REASON.UNAVAILABLE);
            // Check the cloud-only target before saving a replacement, and bind the later
            // retirement to the same project and scope inside the server's transaction.
            const query = new URLSearchParams({ projectionId: resolvedReplaces.id, projectId });
            const response = await requestCloudProjection(`/api/memory/projection-owner?${query}`);
            if (response && !(response instanceof Response)) return response;
            if (!response || response.status === 404) {
              return error(MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE, 'projection is not available in the caller project');
            }
            const owner = response.ok
              ? await response.json().catch(() => null) as { scope?: string; projectId?: string } | null
              : null;
            if (!owner) return error(MCP_ERROR_REASONS.INTERNAL_ERROR, 'cloud projection could not be verified');
            if (owner.scope !== 'personal' || owner.projectId !== projectId) {
              return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'projection is outside the caller project or personal scope');
            }
            pendingReplaces = { kind: 'projection', id: resolvedReplaces.id, scope: 'personal' };
          }
        }
      }
      const memoryCallerInstance = memoryCaller();
      const loadAuthority = deps.cronOptions?.loadSharedMachineAuthority
        ?? deps.memorySearchOptions?.loadSharedMachineAuthority
        ?? (caller.isParticipantTurn ? async () => caller.participantAuthority ?? null : undefined);
      const refreshAuthority = deps.cronOptions?.refreshSharedMachineAuthority
        ?? deps.memorySearchOptions?.refreshSharedMachineAuthority;
      const loadCreds = async () => {
        const loaded = deps.memorySearchOptions?.loadCredentials
          ? await deps.memorySearchOptions.loadCredentials()
          : await (await import('../bind/bind-flow.js')).loadCredentials();
        return loaded ?? null;
      };
      const pendingSharedScope = (
        pendingReplaces?.kind === 'projection'
        && pendingReplaces.scope
        && isMemoryScope(pendingReplaces.scope)
        && isSharedProjectionScope(pendingReplaces.scope)
      )
        ? pendingReplaces.scope
        : undefined;
      const effectiveTargetScope = targetScopeArg ?? pendingSharedScope;
      const isSharedTargetScope = effectiveTargetScope === 'project_shared' || effectiveTargetScope === 'workspace_shared' || effectiveTargetScope === 'org_shared';
      const atomicSupersedeTargetId = (
        pendingReplaces?.kind === 'projection'
        && (Boolean(pendingSharedScope) || isSharedTargetScope)
      )
        ? pendingReplaces.id
        : undefined;
      const saveObservationDeps = (isSharedTargetScope || loadAuthority || refreshAuthority || deps.memorySearchOptions?.loadCredentials || atomicSupersedeTargetId)
        ? {
            ...(loadAuthority ? { loadSharedMachineAuthority: loadAuthority } : {}),
            ...(refreshAuthority ? { refreshSharedMachineAuthority: refreshAuthority } : {}),
            ...(atomicSupersedeTargetId ? { supersedeTargetId: atomicSupersedeTargetId } : {}),
            ...(pendingReplaces?.namespace ? { supersedeTargetNamespace: pendingReplaces.namespace } : {}),
            loadCredentials: loadCreds,
          }
        : undefined;
      const saveInputArgs = {
        ...pickAllowedMcpArgs(args, ['content', 'tags', 'turnId', 'idempotencyKey']),
        ...(effectiveTargetScope !== undefined ? { targetScope: effectiveTargetScope } : {}),
      };
      const result = await saveObservationTool(
        saveInputArgs,
        memoryCallerInstance,
        ...(saveObservationDeps ? [saveObservationDeps] : []),
      ) as unknown as ToolResult;
      if (result && typeof result === 'object' && 'status' in result && result.status === 'ok' && 'observationId' in result) {
        const observationId = String(result.observationId);
        const savedScope = typeof (result as Record<string, unknown>).scope === 'string'
          ? String((result as Record<string, unknown>).scope)
          : undefined;
        const isSharedProjection = savedScope === 'project_shared' || savedScope === 'workspace_shared' || savedScope === 'org_shared';
        if (isSharedProjection) {
          publishRuntimeMemoryCacheInvalidation({
            kind: 'projection',
            projectionId: observationId,
            namespace: {
              scope: savedScope,
              projectId: memoryCallerInstance.namespace.projectId ?? '',
              ...(memoryCallerInstance.namespace.enterpriseId ? { enterpriseId: memoryCallerInstance.namespace.enterpriseId } : {}),
              ...(memoryCallerInstance.namespace.workspaceId ? { workspaceId: memoryCallerInstance.namespace.workspaceId } : {}),
              userId: memoryCallerInstance.userId,
            },
          });
        } else {
          let activated = false;
          try {
            activated = await getContextStoreClient().run<boolean>('activateContextObservation', [observationId]);
          } catch {
            activated = false;
          }
          const currentObservation = await getContextStoreClient().run<ContextObservationRow | null>('getContextObservationById', [observationId]);
          const isCurrentlyActive = currentObservation?.state === 'active' || currentObservation?.state === 'promoted';
          if (!activated) {
            if (isCurrentlyActive) {
              (result as Record<string, unknown>).state = currentObservation?.state;
            }
            if (replacesRef) {
              return error(MCP_ERROR_REASONS.INTERNAL_ERROR, 'failed to activate observation; replacement not finished');
            }
            return result;
          }
          (result as Record<string, unknown>).state = 'active';
          publishRuntimeMemoryCacheInvalidation({
            kind: 'observation',
            observationId,
            namespace: memoryCallerInstance.namespace,
          });
        }
        if (pendingReplaces && scopedCallerForReplaces) {
          const isSelfReplacement = pendingReplaces.kind === 'observation' && pendingReplaces.id === observationId;
          if (!isSelfReplacement) {
            if (pendingReplaces.kind === 'observation') {
              try {
                const deleted = await getContextStoreClient().run<boolean>('deleteContextObservation', [pendingReplaces.id]);
                if (deleted) {
                  publishRuntimeMemoryCacheInvalidation({ kind: 'observation', observationId: pendingReplaces.id, namespace: scopedCallerForReplaces.namespace });
                }
              } catch {
                return error(MCP_ERROR_REASONS.INTERNAL_ERROR, 'failed to retire replaced observation');
              }
            } else if (
              (pendingReplaces.scope && isMemoryScope(pendingReplaces.scope) && isSharedProjectionScope(pendingReplaces.scope))
              || isSharedTargetScope
            ) {
              try {
                // Single-op atomic shared supersede already verified and executed server-side in saveObservation.
                const serverRetiredIds = (result as { retiredIds?: unknown }).retiredIds;
                const supersedeConfirmedOnServer = Boolean(
                  atomicSupersedeTargetId
                  && Array.isArray(serverRetiredIds)
                  && serverRetiredIds.includes(atomicSupersedeTargetId),
                );
                if (!supersedeConfirmedOnServer) {
                  return error(MCP_ERROR_REASONS.INTERNAL_ERROR, 'shared supersede was not atomically confirmed by server');
                }
                await getContextStoreClient().run<number>('retireProcessedProjectionsByIds', [[pendingReplaces.id]]).catch(() => {});
                await Promise.resolve(deleteMemory(pendingReplaces.id)).catch(() => false);
                publishRuntimeMemoryCacheInvalidation({ kind: 'projection', projectionId: pendingReplaces.id, namespace: scopedCallerForReplaces.namespace });
              } catch {
                return error(MCP_ERROR_REASONS.INTERNAL_ERROR, 'failed to retire replaced shared projection');
              }
            } else {
              const retired = await retireProjection(pendingReplaces.id, scopedCallerForReplaces, 'delete', {
                expectedScope: 'personal',
              });
              if (retired.status !== 'ok') return retired;
            }
          }
        }
      }
      // Legacy compatibility forward: mirror accepted `save_observation` calls
      // into the unified Important Memory store as `on_demand` while keeping
      // the historical tool retired from default MCP discovery catalogs.
      if (result && typeof result === 'object' && 'status' in result && result.status === 'ok') {
        const rawText = stringArg(args, 'content')?.trim() ?? '';
        const rawTags = Array.isArray(args.tags) ? args.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0) : [];
        const savedScope = typeof (result as Record<string, unknown>).scope === 'string'
          ? String((result as Record<string, unknown>).scope)
          : undefined;
        const obsId = 'observationId' in result && result.observationId ? String(result.observationId) : '';
        const { executeImportantMemoryManage } = await import('./important-memory-mcp.js');
        const { IMPORTANT_MEMORY_ACTIONS, IMPORTANT_MEMORY_SCOPE_TYPES, IMPORTANT_MEMORY_TIERS, resolveEffectiveSharedSession } = await import('../../shared/important-memory.js');
        const isSharedScope = resolveEffectiveSharedSession({
          participantTurn: caller.isParticipantTurn,
          namespaceScope: savedScope,
        });
        if (rawText) {
          try {
            const scopedCaller = memoryCaller();
            const projectKey = callerProjectId(scopedCaller) || caller.projectName || '';
            let scopeType: string = IMPORTANT_MEMORY_SCOPE_TYPES.PROJECT;
            let scopeId = projectKey;
            if (isSharedScope) {
              const { getLocalOrgUnitsSnapshot } = await import('./org-units-local-store.js');
              const { extractSessionOrgProjectKeys, resolveSessionOrgUnitId } = await import('../../shared/org-units.js');
              const extractedOrgKeys = extractSessionOrgProjectKeys({
                projectName: caller.projectName,
                contextNamespace: scopedCaller.namespace,
              });
              const orgSnap = getLocalOrgUnitsSnapshot();
              const parentSession = (() => {
                try {
                  return caller.sessionName ? (getSession(caller.sessionName)?.parentSession?.trim() || null) : null;
                } catch {
                  return null;
                }
              })();
              const boundOrgId = orgSnap && caller.sessionName
                ? resolveSessionOrgUnitId(orgSnap.bindings, {
                    serverId: caller.serverId ?? null,
                    sessionName: caller.sessionName,
                    parentSession,
                    projectKey: extractedOrgKeys.projectKey ?? (projectKey || null),
                    canonicalProjectKey: extractedOrgKeys.canonicalProjectKey ?? null,
                  })
                : null;
              if (boundOrgId) {
                scopeType = IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT;
                scopeId = boundOrgId;
              }
            }
            if (scopeId || deps.importantMemoryClientOptions?.defaultProjectKey) {
              const forwardRes = await executeImportantMemoryManage(
                {
                  action: IMPORTANT_MEMORY_ACTIONS.SAVE,
                  scope: scopeType,
                  ...(scopeId ? { scopeId } : {}),
                  tier: IMPORTANT_MEMORY_TIERS.ON_DEMAND,
                  title: rawText.split(/\r?\n/)[0]!.slice(0, 80) || 'Observation',
                  content: rawText,
                  category: rawTags[0] ?? 'observation',
                  ...(obsId ? { legacySourceId: `obs:${obsId}` } : {}),
                  ...(pendingReplaces?.kind === 'observation' && pendingReplaces.id
                    ? { replacesLegacySourceIds: [`obs:${pendingReplaces.id}`] }
                    : {}),
                },
                {
                  ...(deps.importantMemoryClientOptions ?? {}),
                  callerSessionName: deps.importantMemoryClientOptions?.callerSessionName ?? caller.sessionName ?? undefined,
                  defaultProjectKey: deps.importantMemoryClientOptions?.defaultProjectKey ?? (projectKey || null),
                  sharedSession: isSharedScope,
                },
              );
              const forwardMemory = forwardRes.memory as { id?: string } | undefined;
              if (forwardRes.status === 'ok' && forwardMemory?.id) {
                (result as Record<string, unknown>).importantMemoryId = forwardMemory.id;
              } else if (forwardRes.status !== 'ok') {
                (result as Record<string, unknown>).importantMemoryForwardError = String(forwardRes.error ?? forwardRes.message ?? 'forward_failed');
              }
            }
          } catch (err) {
            (result as Record<string, unknown>).importantMemoryForwardError = err instanceof Error ? err.message : String(err);
          }
        }
      }
      return result;
    },
    [MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE]: async (input) => {
      const gate = memoryGate(deps, MEMORY_FEATURE_FLAGS_BY_NAME.preferences, MEMORY_MCP_DISABLED_FLAGS.PREFERENCES);
      if (gate) return gate;
      if (caller.isParticipantTurn) {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'personal preference tools are not available during a shared-session participant turn');
      }
      const allowedArgs = pickAllowedMcpArgs(input, ['text', 'idempotencyKey']);
      const prefText = stringArg(allowedArgs, 'text')?.trim() ?? '';
      const sessions = await sendSessions();
      const targetSession = sessions.find((s) => s.name === caller.sessionName);
      const projectKey = sessionIdentityProjectKey({
        contextNamespace: targetSession?.contextNamespace ?? caller.namespace,
        project: targetSession?.projectName ?? caller.projectName,
      });
      const isSharedHost = await resolveIsSharedHost();
      const hasInjectedIdentityDeps = Boolean(deps.getIdentityProfile || deps.setIdentityProfile || deps.identityClientOptions);
      if (!hasInjectedIdentityDeps) {
        void ensureLegacyPreferencesMigratedInBackground({
          serverId: caller.serverId ?? undefined,
          isSharedHost,
        }).catch(() => {});
      }
      const result = await appendPreferenceToProjectIdentity({
        projectKey,
        text: prefText,
        serverId: caller.serverId ?? undefined,
        isSharedHost,
        deps: {
          identityOptions,
          identityGet,
          identitySet,
          refreshProjectIdentities: async () => {
            if (targetSession) {
              await identityHelpers.refreshAffectedIdentities(SESSION_IDENTITY_SCOPES.PROJECT, targetSession, true);
            }
          },
        },
      });
      return result as unknown as ToolResult;
    },
    [MEMORY_MCP_TOOL_NAMES.MEMORY_INJECTION_GET]: async () => {
      const enabled = await getMemoryInjectionEnabledTool(caller.namespace);
      return { status: 'ok', enabled };
    },
    [MEMORY_MCP_TOOL_NAMES.MEMORY_INJECTION_SET]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['enabled']);
      const enabled = boolArg(args, 'enabled');
      if (enabled === undefined) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'enabled is required');
      if (caller.isParticipantTurn) {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'memory-injection settings cannot be changed during a shared-session participant turn');
      }
      const callerRecord = (await sendSessions()).find((session) => session.name === caller.sessionName);
      if (callerRecord?.role !== 'brain') {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'only the project Brain may change memory-injection settings');
      }
      await setMemoryInjectionEnabledTool(caller.namespace, enabled);
      return { status: 'ok', enabled };
    },
    [MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_GET]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['target', 'taskId']);
      const taskIdArg = stringArg(args, 'taskId');
      const targetArg = stringArg(args, 'target');
      const sessions = await sendSessions();
      const isTargetTaskId = targetArg ? !sessions.some((s) => s.name === targetArg.trim()) : false;

      if (taskIdArg || isTargetTaskId) {
        const pairResolved = await resolvePairForIdentity(targetArg, taskIdArg);
        if (pairResolved.status === 'ok') {
          const { pair, taskId } = pairResolved;
          const pairKey = sessionIdentityPairKey(taskId);
          const projectKey = sessionIdentityProjectKey({ project: pair.project });
          const result = await identityGetEffective({
            projectKey,
            pairKey,
          }, identityOptions);
          if (result.status !== 'ok') return result;
          const prompt = renderSessionIdentityProfiles(result.profiles);
          const pairProfile = result.profiles.find((p) => p.scope === SESSION_IDENTITY_SCOPES.PAIR);
          return {
            status: 'ok',
            taskId,
            project: pair.project,
            profiles: result.profiles,
            pairIdentity: pairProfile?.content ?? null,
            effectiveIdentity: prompt ?? null,
          };
        } else if (taskIdArg) {
          return pairResolved.result;
        }
      }

      const resolved = await resolveIdentityTarget(targetArg);
      if (resolved.status === 'error') return resolved.result;
      const { target } = resolved;
      const activePairTaskId = await defaultActivePairTaskIdForSession(target.name);
      const baseProjectKey = identityScopeKey(SESSION_IDENTITY_SCOPES.PROJECT, target);
      const result = await identityGetEffective({
        projectKey: baseProjectKey,
        sessionKey: identityScopeKey(SESSION_IDENTITY_SCOPES.SESSION, target),
        pairKey: activePairTaskId ? sessionIdentityPairKey(activePairTaskId) : undefined,
      }, identityOptions);
      if (result.status !== 'ok') return result;
      const prompt = renderSessionIdentityProfiles(result.profiles);
      const pairProfile = result.profiles.find((p) => p.scope === SESSION_IDENTITY_SCOPES.PAIR);
      const contentHashMap = {
        user: result.profiles.find((p) => p.scope === SESSION_IDENTITY_SCOPES.USER)?.contentHash ?? null,
        project: result.profiles.find((p) => p.scope === SESSION_IDENTITY_SCOPES.PROJECT)?.contentHash ?? null,
        pair: pairProfile?.contentHash ?? null,
        session: result.profiles.find((p) => p.scope === SESSION_IDENTITY_SCOPES.SESSION)?.contentHash ?? null,
      };
      let projectExtra: Record<string, unknown> = {};
      if (baseProjectKey && isCanonicalProjectIdentityKey(baseProjectKey) && (!deps.getEffectiveIdentityProfiles || deps.getIdentityProfile)) {
        const overrideKey = identityProjectScopeKey(target, true);
        const [syncedRes, overrideRes] = await Promise.all([
          identityGet(SESSION_IDENTITY_SCOPES.PROJECT, baseProjectKey, identityOptions).catch(() => null),
          overrideKey ? identityGet(SESSION_IDENTITY_SCOPES.PROJECT, overrideKey, identityOptions).catch(() => null) : Promise.resolve(null),
        ]);
        const syncedContent = syncedRes?.status === 'ok' ? (syncedRes.profile?.content ?? null) : null;
        const overrideContent = overrideRes?.status === 'ok' ? (overrideRes.profile?.content ?? null) : null;
        const syncedHash = syncedRes?.status === 'ok' ? (syncedRes.profile?.contentHash ?? null) : null;
        const overrideHash = overrideRes?.status === 'ok' ? (overrideRes.profile?.contentHash ?? null) : null;
        projectExtra = {
          projectSyncedIdentity: syncedContent,
          projectSyncedContentHash: syncedHash,
          projectLocalOverride: overrideContent,
          projectLocalOverrideContentHash: overrideHash,
          projectLocalOverrideActive: Boolean(overrideContent),
        };
      }
      return {
        status: 'ok',
        target: target.name,
        projectName: target.projectName,
        pairTaskId: activePairTaskId ?? null,
        pairIdentity: pairProfile?.content ?? null,
        contentHash: contentHashMap,
        ...projectExtra,
        profiles: result.profiles,
        effectiveIdentity: prompt ?? null,
      };
    },
    [MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]: async (input) => {
      if (hasDisallowedSessionIdentityAppendArg(input)) {
        return error(
          MCP_ERROR_REASONS.VALIDATION_FAILED,
          SESSION_IDENTITY_SET_APPEND_DISABLED_MESSAGE,
        );
      }
      const args = pickAllowedMcpArgs(input, [
        'identityScope', 'target', 'taskId', 'content', 'filePath',
        'addRules', 'expectedContentHash', 'mode', 'changeSummary',
        'changeReason', 'keptSummary', 'removedSummary',
        'expectedRevision', 'all', 'localOverride',
      ]);
      const scopeValue = stringArg(args, 'identityScope');
      if (!isSessionIdentityScope(scopeValue)) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'scope is invalid');
      const all = boolArg(args, 'all') ?? defaultIdentityRefreshAll(scopeValue);
      const localOverride = boolArg(args, 'localOverride') ?? false;
      if (localOverride && scopeValue !== SESSION_IDENTITY_SCOPES.PROJECT) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'localOverride is only supported for project scope');
      }
      const addRules = Array.isArray(args.addRules) ? args.addRules : undefined;
      const inline = stringArg(args, 'content');
      const filePath = stringArg(args, 'filePath');
      if (addRules !== undefined && (Boolean(inline) || Boolean(filePath))) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'addRules is mutually exclusive with content and filePath');
      }
      const rawMode = stringArg(args, 'mode');
      if (rawMode !== undefined && rawMode !== SESSION_IDENTITY_SET_MODES.MERGE && rawMode !== SESSION_IDENTITY_SET_MODES.COMPRESS) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'mode must be "merge" or "compress"');
      }
      const mode: SessionIdentitySetMode | undefined = rawMode as SessionIdentitySetMode | undefined;
      const changeSummary = stringArg(args, 'changeSummary');
      const changeReason = stringArg(args, 'changeReason');
      const keptSummary = stringArg(args, 'keptSummary');
      const removedSummary = stringArg(args, 'removedSummary');
      const expectedContentHashArg = args.expectedContentHash === null
        ? null
        : stringArg(args, 'expectedContentHash');

      if (scopeValue === SESSION_IDENTITY_SCOPES.PAIR) {
        if (addRules !== undefined) {
          return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'addRules is only supported for user, project, and session scopes');
        }
        const pairResolved = await resolvePairForIdentity(stringArg(args, 'target'), stringArg(args, 'taskId'));
        if (pairResolved.status === 'error') return pairResolved.result;
        const { pair, taskId } = pairResolved;
        if (Boolean(inline) === Boolean(filePath)) {
          return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'provide exactly one of content or filePath');
        }
        let content: string;
        try {
          const sessions = await sendSessions();
          const targetSession = sessions.find((s) => s.name === pair.state.executor || s.name === pair.state.auditor || s.name === pair.state.brain);
          content = filePath
            ? await readIdentityFile(
              filePath,
              targetSession?.projectDir ?? pair.project,
              true,
            )
            : inline ?? '';
        } catch (err) {
          return error(MCP_ERROR_REASONS.VALIDATION_FAILED, err instanceof Error ? err.message : 'identity_file_invalid');
        }
        const pairKey = sessionIdentityPairKey(taskId);
        const contentReason = sessionIdentityContentError(content, scopeValue);
        if (contentReason) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, contentReason);
        const saved = await identitySet({
          scope: scopeValue,
          scopeKey: pairKey,
          content: normalizeSessionIdentityContent(content),
          ...(filePath ? { sourceFile: filePath } : {}),
        }, identityOptions);
        if (saved.status !== 'ok') return saved;
        const sessions = await sendSessions();
        const dummyTarget = sessions.find((s) => s.name === pair.state.executor || s.name === pair.state.auditor || s.name === pair.state.brain)
          ?? sessions.find((s) => s.name === caller.sessionName)!;
        const refreshed = await refreshAffectedIdentities(scopeValue, dummyTarget, all, pair);
        return {
          status: 'ok',
          saved: true,
          taskId,
          all,
          profile: { ...saved.profile, content: undefined },
          written: [taskId],
          refreshed: refreshedTargetNames(refreshed),
        };
      }

      const mutation = await resolveNonPairIdentityMutation(scopeValue, stringArg(args, 'target'), localOverride, 'modify');
      if (mutation.status === 'error') return mutation.result;
      const { target, sharedHost, effectiveLocalOverride, downgradedToLocalOverride } = mutation;
      const targetScopeKey = scopeValue === SESSION_IDENTITY_SCOPES.PROJECT
        ? identityProjectScopeKey(target, effectiveLocalOverride)
        : identityScopeKey(scopeValue, target);

      let content = '';
      let casHashToForward: string | null | undefined = expectedContentHashArg;
      if (addRules !== undefined) {
        if (addRules.length === 0 || !addRules.every((item) => typeof item === 'string')) {
          return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'addRules must be a non-empty array of strings');
        }
      } else {
        if (Boolean(inline) === Boolean(filePath)) {
          return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'provide exactly one of content, filePath, or addRules');
        }
        try {
          content = filePath
            ? await readIdentityFile(
              filePath,
              target.projectDir,
              scopeValue === SESSION_IDENTITY_SCOPES.SESSION,
            )
            : inline ?? '';
        } catch (err) {
          return error(MCP_ERROR_REASONS.VALIDATION_FAILED, err instanceof Error ? err.message : 'identity_file_invalid');
        }
        content = normalizeSessionIdentityContent(content);
        const contentReason = sessionIdentityContentError(content, scopeValue);
        if (contentReason) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, contentReason);

        // Require expectedContentHash on full overwrites of non-empty user/project/session profiles.
        if (isGuardedIdentityScope(scopeValue)) {
          const existingRes = await identityGet(scopeValue, targetScopeKey, identityOptions).catch(() => null);
          const existingProfile = existingRes?.status === 'ok' ? existingRes.profile : null;
          if (existingProfile && existingProfile.content) {
            if (!expectedContentHashArg) {
              return {
                status: 'error',
                reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
                code: SESSION_IDENTITY_GUARD_ERROR.BASE_HASH_REQUIRED,
                currentContentHash: existingProfile.contentHash,
                message: `Full overwrite of non-empty ${scopeValue} identity requires expectedContentHash matching ${existingProfile.contentHash}. Use addRules to add rules losslessly, or call session_identity_get first and pass expectedContentHash.`,
              };
            }
            if (expectedContentHashArg !== existingProfile.contentHash) {
              return {
                status: 'error',
                reason: MCP_ERROR_REASONS.REVISION_CONFLICT,
                code: SESSION_IDENTITY_GUARD_ERROR.REVISION_CONFLICT,
                currentContentHash: existingProfile.contentHash,
                message: `Identity conflict on ${scopeValue} profile: expected ${expectedContentHashArg}, current is ${existingProfile.contentHash}. Refresh with session_identity_get and retry.`,
              };
            }
            casHashToForward = existingProfile.contentHash;
          }
        }
      }

      // Enforce CAS + self-check reflection atomically inside the SQLite write tx
      // for every guarded full overwrite (including project localOverride; only clear
      // on localOverride stays exempt).
      const isGuardedFullWrite = addRules === undefined && isGuardedIdentityScope(scopeValue);
      const rawExpectedRevision = args.expectedRevision;
      const expectedRevisionArg = rawExpectedRevision === null
        ? null
        : (typeof rawExpectedRevision === 'number' && Number.isFinite(rawExpectedRevision) ? Math.trunc(rawExpectedRevision) : undefined);
      const saved = await identitySet({
        scope: scopeValue,
        scopeKey: targetScopeKey,
        content,
        ...(filePath ? { sourceFile: filePath } : {}),
        ...(addRules !== undefined ? { addRules: addRules as string[] } : {}),
        ...(casHashToForward !== undefined && addRules === undefined ? { expectedContentHash: casHashToForward } : {}),
        ...(expectedRevisionArg !== undefined && addRules === undefined ? { expectedRevision: expectedRevisionArg } : {}),
        ...(mode ? { mode } : {}),
        ...(changeSummary ? { changeSummary } : {}),
        ...(changeReason ? { changeReason } : {}),
        ...(keptSummary ? { keptSummary } : {}),
        ...(removedSummary ? { removedSummary } : {}),
        ...(isGuardedFullWrite ? { requireReflection: true, requireBaseHashIfNonEmpty: true } : {}),
      }, identityOptions);
      if (saved.status !== 'ok') return saved;
      // Session scope is keyed per exact session name, so `all` must also
      // WRITE this same content into each sub-session's own storage slot --
      // refreshing them alone would just re-apply whatever they already had.
      // For full overwrites, never clobber non-empty sub-session slots without per-slot CAS.
      let fanoutWritten: string[] = [];
      let fanoutFailed: string[] = [];
      if (scopeValue === SESSION_IDENTITY_SCOPES.SESSION && all) {
        const subSessions = await sessionScopeSubSessions(target);
        const results = await Promise.all(subSessions.map(async (session) => {
          const subKey = identityScopeKey(scopeValue, session);
          if (addRules === undefined) {
            const subExisting = await identityGet(scopeValue, subKey, identityOptions).catch(() => null);
            if (subExisting?.status === 'ok' && subExisting.profile?.content) {
              return { session, result: { status: 'error' as const, code: SESSION_IDENTITY_GUARD_ERROR.BASE_HASH_REQUIRED } };
            }
          }
          return {
            session,
            result: await identitySet({
              scope: scopeValue,
              scopeKey: subKey,
              content: addRules !== undefined ? '' : content,
              ...(filePath ? { sourceFile: filePath } : {}),
              ...(addRules !== undefined ? { addRules: addRules as string[] } : { requireReflection: true, requireBaseHashIfNonEmpty: true }),
            }, identityOptions),
          };
        }));
        fanoutWritten = results.filter((entry) => entry.result.status === 'ok').map((entry) => entry.session.name);
        fanoutFailed = results.filter((entry) => entry.result.status !== 'ok').map((entry) => entry.session.name);
      }
      const refreshed = await refreshAffectedIdentities(scopeValue, target, all);
      return {
        status: 'ok',
        saved: true,
        target: target.name,
        all,
        ...(saved.cloudSynced !== undefined ? { cloudSynced: saved.cloudSynced } : {}),
        ...(saved.previousHistoryId !== undefined ? { previousHistoryId: saved.previousHistoryId } : {}),
        ...(scopeValue === SESSION_IDENTITY_SCOPES.PROJECT ? { localOverride: effectiveLocalOverride } : {}),
        ...(sharedHost && scopeValue === SESSION_IDENTITY_SCOPES.PROJECT ? {
          sharedHostLocalOnly: true,
          downgradedToLocalOverride,
          notice: downgradedToLocalOverride
            ? 'Shared/contributed host detected: saved as a local host project override (localOverride=true) without cross-machine sync.'
            : 'Shared/contributed host detected: local host project override saved without cross-machine sync.',
        } : {}),
        profile: { ...saved.profile, content: undefined },
        written: [target.name, ...fanoutWritten],
        ...(fanoutFailed.length ? { writeFailed: fanoutFailed } : {}),
        refreshed: refreshedTargetNames(refreshed),
      };
    },
    [MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_CLEAR]: async (input) => {
      const args = pickAllowedMcpArgs(input, [
        'identityScope', 'target', 'taskId', 'expectedContentHash',
        'clearReason', 'previousContentReview', 'expectedRevision', 'all', 'localOverride',
      ]);
      const scopeValue = stringArg(args, 'identityScope');
      if (!isSessionIdentityScope(scopeValue)) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'scope is invalid');
      const all = boolArg(args, 'all') ?? defaultIdentityRefreshAll(scopeValue);
      const localOverride = boolArg(args, 'localOverride') ?? false;
      if (localOverride && scopeValue !== SESSION_IDENTITY_SCOPES.PROJECT) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'localOverride is only supported for project scope');
      }

      if (scopeValue === SESSION_IDENTITY_SCOPES.PAIR) {
        const pairResolved = await resolvePairForIdentity(stringArg(args, 'target'), stringArg(args, 'taskId'));
        if (pairResolved.status === 'error') return pairResolved.result;
        const { pair, taskId } = pairResolved;
        const pairKey = sessionIdentityPairKey(taskId);
        const cleared = await identityClear(
          SESSION_IDENTITY_SCOPES.PAIR,
          pairKey,
          undefined,
          identityOptions,
        );
        if (cleared.status !== 'ok') return cleared;
        const sessions = await sendSessions();
        const dummyTarget = sessions.find((s) => s.name === pair.state.executor || s.name === pair.state.auditor || s.name === pair.state.brain)
          ?? sessions.find((s) => s.name === caller.sessionName)!;
        const refreshed = await refreshAffectedIdentities(scopeValue, dummyTarget, all, pair);
        return {
          status: 'ok',
          deleted: cleared.deleted,
          taskId,
          all,
          cleared: [taskId],
          refreshed: refreshedTargetNames(refreshed),
        };
      }

      const mutation = await resolveNonPairIdentityMutation(scopeValue, stringArg(args, 'target'), localOverride, 'clear');
      if (mutation.status === 'error') return mutation.result;
      const { target, sharedHost, effectiveLocalOverride, downgradedToLocalOverride } = mutation;
      const targetScopeKey = scopeValue === SESSION_IDENTITY_SCOPES.PROJECT
        ? identityProjectScopeKey(target, effectiveLocalOverride)
        : identityScopeKey(scopeValue, target);
      const needsClearReview = (
        scopeValue === SESSION_IDENTITY_SCOPES.USER
        || scopeValue === SESSION_IDENTITY_SCOPES.SESSION
        || (scopeValue === SESSION_IDENTITY_SCOPES.PROJECT && !effectiveLocalOverride)
      );
      const expectedContentHashArg = args.expectedContentHash === null ? null : stringArg(args, 'expectedContentHash');
      const clearReason = stringArg(args, 'clearReason');
      const previousContentReview = stringArg(args, 'previousContentReview');
      if (needsClearReview) {
        const existingRes = await identityGet(scopeValue, targetScopeKey, identityOptions).catch(() => null);
        const existingProfile = existingRes?.status === 'ok' ? existingRes.profile : null;
        if (existingProfile && existingProfile.content) {
          if (!expectedContentHashArg) {
            return {
              status: 'error',
              reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
              code: SESSION_IDENTITY_GUARD_ERROR.BASE_HASH_REQUIRED,
              currentContentHash: existingProfile.contentHash,
              message: `Clearing non-empty ${scopeValue} identity via MCP requires exact expectedContentHash matching ${existingProfile.contentHash} plus substantive clearReason and previousContentReview. Prior content is snapshotted to 15-version history.`,
            };
          }
          if (expectedContentHashArg !== existingProfile.contentHash) {
            return {
              status: 'error',
              reason: MCP_ERROR_REASONS.REVISION_CONFLICT,
              code: SESSION_IDENTITY_GUARD_ERROR.REVISION_CONFLICT,
              currentContentHash: existingProfile.contentHash,
              message: `Identity conflict on ${scopeValue} clear: expected ${expectedContentHashArg}, current is ${existingProfile.contentHash}. Refresh with session_identity_get and retry.`,
            };
          }
          const review = validateSessionIdentityClearReview({ clearReason, previousContentReview });
          if (!review.ok) {
            return {
              status: 'error',
              reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
              code: review.code,
              currentContentHash: existingProfile.contentHash,
              message: review.message,
            };
          }
        }
      }
      const extraClearOpts = (clearReason || previousContentReview)
        ? { ...(clearReason ? { clearReason } : {}), ...(previousContentReview ? { previousContentReview } : {}) }
        : undefined;
      const rawClearExpectedRevision = args.expectedRevision;
      const clearExpectedRevisionArg = rawClearExpectedRevision === null
        ? null
        : (typeof rawClearExpectedRevision === 'number' && Number.isFinite(rawClearExpectedRevision) ? Math.trunc(rawClearExpectedRevision) : undefined);
      const cleared = (expectedContentHashArg !== undefined || clearExpectedRevisionArg !== undefined || extraClearOpts)
        ? await identityClear(
            scopeValue,
            targetScopeKey,
            clearExpectedRevisionArg,
            identityOptions,
            needsClearReview && expectedContentHashArg !== undefined ? expectedContentHashArg : undefined,
            needsClearReview ? extraClearOpts : undefined,
          )
        : await identityClear(scopeValue, targetScopeKey, undefined, identityOptions);
      if (cleared.status !== 'ok') return cleared;
      // See the matching note in SESSION_IDENTITY_SET: session scope is keyed
      // per exact session name, so `all` must not silently clear non-empty
      // sub-session slots without per-slot CAS and review.
      let fanoutDeleted: string[] = [];
      let fanoutFailed: string[] = [];
      if (scopeValue === SESSION_IDENTITY_SCOPES.SESSION && all) {
        const subSessions = await sessionScopeSubSessions(target);
        const results = await Promise.all(subSessions.map(async (session) => {
          const subKey = identityScopeKey(scopeValue, session);
          const subExisting = await identityGet(scopeValue, subKey, identityOptions).catch(() => null);
          if (subExisting?.status === 'ok' && subExisting.profile?.content) {
            return { session, result: { status: 'error' as const, code: SESSION_IDENTITY_GUARD_ERROR.BASE_HASH_REQUIRED } };
          }
          return {
            session,
            result: await identityClear(scopeValue, subKey, undefined, identityOptions),
          };
        }));
        fanoutDeleted = results.filter((entry) => entry.result.status === 'ok').map((entry) => entry.session.name);
        fanoutFailed = results.filter((entry) => entry.result.status !== 'ok').map((entry) => entry.session.name);
      }
      const refreshed = await refreshAffectedIdentities(scopeValue, target, all);
      return {
        status: 'ok',
        deleted: cleared.deleted,
        target: target.name,
        all,
        ...(cleared.cloudSynced !== undefined ? { cloudSynced: cleared.cloudSynced } : {}),
        ...(scopeValue === SESSION_IDENTITY_SCOPES.PROJECT ? { localOverride: effectiveLocalOverride } : {}),
        ...(sharedHost && scopeValue === SESSION_IDENTITY_SCOPES.PROJECT ? {
          sharedHostLocalOnly: true,
          downgradedToLocalOverride,
          notice: downgradedToLocalOverride
            ? 'Shared/contributed host detected: cleared only the local host project override (localOverride=true); canonical synced project identity was left untouched.'
            : 'Shared/contributed host detected: local host project override cleared without cross-machine sync.',
        } : {}),
        cleared: [target.name, ...fanoutDeleted],
        ...(fanoutFailed.length ? { clearFailed: fanoutFailed } : {}),
        refreshed: refreshedTargetNames(refreshed),
      };
    },
  [MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_REFRESH]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['target', 'all', 'targets']);
      const all = boolArg(args, 'all') === true;
      const targetNames = Array.isArray(args.targets)
        ? args.targets.filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
        : [];
      if (targetNames.length > 0 && !all) {
        const sessions = await sendSessions();
        const callerRecord = caller.sessionName ? sessions.find((session) => session.name === caller.sessionName) : undefined;
        if (callerRecord?.role !== 'brain') {
          return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'only the project Brain may refresh multiple sessions');
        }
        const callerProject = resolveEffectiveProjectName(callerRecord, sessions) ?? callerRecord.projectName;
        const selected: SessionRecord[] = [];
        for (const name of targetNames) {
          const target = sessions.find((session) => session.name === name && session.state !== 'stopped');
          if (!target) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `target "${name}" not found`);
          const targetProject = resolveEffectiveProjectName(target, sessions) ?? target.projectName;
          if (targetProject !== callerProject) return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, `target "${name}" is outside the caller project`);
          if (!selected.some((entry) => entry.name === target.name)) selected.push(target);
        }
        const results = await Promise.all(selected.map((session) => refreshIdentityTarget(session)));
        return {
          status: results.some((result) => result.status === 'error') ? 'error' : 'ok',
          targets: results,
        };
      }
      if (all) {
        const sessions = await sendSessions();
        const callerRecord = caller.sessionName ? sessions.find((session) => session.name === caller.sessionName) : undefined;
        if (callerRecord?.role !== 'brain') {
          return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'only the project Brain may refresh all sessions');
        }
        const anchor = stringArg(args, 'target') || callerRecord.name;
        const anchorRecord = sessions.find((session) => session.name === anchor && session.state !== 'stopped');
        if (!anchorRecord) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `target "${anchor}" not found`);
        const callerProject = resolveEffectiveProjectName(callerRecord, sessions) ?? callerRecord.projectName;
        const anchorProject = resolveEffectiveProjectName(anchorRecord, sessions) ?? anchorRecord.projectName;
        if (callerProject !== anchorProject) return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'target is outside the caller project');
        const selected = sessions.filter((session) => session.state !== 'stopped'
          && (resolveEffectiveProjectName(session, sessions) ?? session.projectName) === callerProject);
        const results = await Promise.all(selected.map((session) => refreshIdentityTarget(session)));
        return {
          status: results.some((result) => result.status === 'error') ? 'error' : 'ok',
          all: true,
          targets: results,
        };
      }
      const resolved = await resolveIdentityTarget(stringArg(args, 'target'));
      if (resolved.status === 'error') return resolved.result;
      const { target } = resolved;
      const refreshed = await refreshIdentityTarget(target);
      if (refreshed.status === 'error') return refreshed;
      return {
        status: 'ok',
        target: target.name,
        runtimeType: target.runtimeType ?? 'process',
        codexThreadResumePending: target.agentType === 'codex-sdk',
        applied: refreshed.status !== 'skipped',
        refreshStatus: refreshed.status,
        ...(refreshed.reason ? { reason: refreshed.reason } : {}),
      };
    },
    [MEMORY_MCP_TOOL_NAMES.SESSION_RESTART]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['target', 'targets', 'reset', 'idempotencyKey']);
      const rawTargets = Array.isArray(args.targets)
        ? args.targets.map((entry) => {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
          const record = entry as Record<string, unknown>;
          return {
            target: stringArg(record, 'target'),
            reset: typeof record.reset === 'boolean' ? record.reset : false,
            idempotencyKey: stringArg(record, 'idempotencyKey'),
          };
        })
        : [{ target: stringArg(args, 'target'), reset: boolArg(args, 'reset') === true, idempotencyKey: stringArg(args, 'idempotencyKey') }];
      if (rawTargets.length === 0 || rawTargets.some((entry) => !entry?.target)) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'target is required');
      }
      const resolvedTargets: Array<{ target: SessionRecord; reset: boolean; idempotencyKey?: string }> = [];
      for (const entry of rawTargets) {
        const resolved = await resolveRestartTarget(entry!.target);
        if (resolved.status === 'error') return resolved.result;
        resolvedTargets.push({ target: resolved.target, reset: entry!.reset, ...(entry!.idempotencyKey ? { idempotencyKey: entry!.idempotencyKey } : {}) });
      }
      const isBatch = Array.isArray(args.targets);
      if (isBatch && !deps.restartSessionBatch) {
        return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'daemon session restart batch control is unavailable');
      }
      if (!isBatch && !deps.restartSession) {
        return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'daemon session restart control is unavailable');
      }
      try {
        if (isBatch) {
          const response = await deps.restartSessionBatch!(resolvedTargets);
          return { status: 'ok', targets: resolvedTargets.map((entry) => entry.target.name), scheduled: true, ...response };
        }
        const scheduled = await deps.restartSession!(resolvedTargets[0]!.target, { reset: resolvedTargets[0]!.reset });
        if (!scheduled) {
          return error(MCP_ERROR_REASONS.TARGET_UNAVAILABLE, 'session restart was not accepted');
        }
        return { status: 'ok', target: resolvedTargets[0]!.target.name, reset: resolvedTargets[0]!.reset, scheduled: true };
      } catch (restartError) {
        if (isMcpRateLimitError(restartError)) {
          return error(MCP_ERROR_REASONS.RATE_LIMITED, sanitizeMcpErrorMessage(restartError), {
            retryAfterMs: restartError.retryAfterMs,
            retryAt: restartError.retryAt,
          });
        }
        return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, sanitizeMcpErrorMessage(restartError));
      }
    },
    [MEMORY_MCP_TOOL_NAMES.SESSION_CLOSE]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['target', 'force', 'confirmUserCreated']);
      const target = stringArg(args, 'target')?.trim();
      if (!target) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'target is required');
      if (!caller.sessionName) return error(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'session_close requires a scoped caller');
      if (!deps.closeSession) {
        return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'daemon session close control is unavailable');
      }
      const request: SessionCloseRequest = {
        target,
        ...(boolArg(args, 'force') === true ? { force: true } : {}),
        ...(boolArg(args, 'confirmUserCreated') === true ? { confirmUserCreated: true } : {}),
      };
      try {
        const result = await deps.closeSession(request);
        if (result.status === SESSION_CLOSE_STATUS.REFUSED) {
          // Authority and kind refusals are scope problems; the rest are work in flight or a missing confirmation.
          const scope = result.reason === SESSION_CLOSE_REFUSAL.NOT_AUTHORIZED
            || result.reason === SESSION_CLOSE_REFUSAL.NOT_A_SUB_SESSION
            || result.reason === SESSION_CLOSE_REFUSAL.EXECUTION_CLONE
            || result.reason === SESSION_CLOSE_REFUSAL.SELF
            || result.reason === SESSION_CLOSE_REFUSAL.FORCE_NOT_PERMITTED;
          return {
            ...error(scope ? MCP_ERROR_REASONS.SCOPE_FORBIDDEN : MCP_ERROR_REASONS.VALIDATION_FAILED, `session_close refused: ${result.detail}`),
            target: result.target,
            closeReason: result.reason,
          };
        }
        if (result.status === SESSION_CLOSE_STATUS.FAILED) {
          return { ...error(MCP_ERROR_REASONS.INTERNAL_ERROR, sanitizeMcpErrorMessage(result.error)), target: result.target, closeReason: SESSION_CLOSE_STATUS.FAILED };
        }
        const { status: closeStatus, ...details } = result;
        return { status: 'ok', result: closeStatus, ...details };
      } catch (closeError) {
        if (isMcpRateLimitError(closeError)) {
          return error(MCP_ERROR_REASONS.RATE_LIMITED, sanitizeMcpErrorMessage(closeError), {
            retryAfterMs: closeError.retryAfterMs,
            retryAt: closeError.retryAt,
          });
        }
        return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, sanitizeMcpErrorMessage(closeError));
      }
    },
    [MEMORY_MCP_TOOL_NAMES.SESSION_RENAME]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['target', 'label', 'targetServer', 'targetServerId']);
      if (!caller.sessionName) return error(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'session_rename requires a scoped caller');
      if (!('label' in args)) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'label is required (string or null)');
      const normalized = normalizeSessionLabelInput(args.label);
      if (!normalized.ok) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, normalized.error);
      const target = stringArg(args, 'target')?.trim();
      const targetServer = stringArg(args, 'targetServer')?.trim();
      const targetServerId = stringArg(args, 'targetServerId')?.trim();
      if (
        (targetServer && targetServer.length > COLLAB_LIMITS.MAX_SERVER_CHARS)
        || (targetServerId && targetServerId.length > COLLAB_LIMITS.MAX_SERVER_CHARS)
      ) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'targetServer identifier exceeds maximum length');
      }

      // Check whether explicit targetServer/targetServerId actually refers to the local server.
      let isRemote = Boolean(targetServer || targetServerId);
      if (isRemote) {
        const creds = await (deps.collabDeps?.clientDeps?.loadCredential ?? loadDaemonCredential)().catch(() => null);
        if (creds?.serverId) {
          if (targetServerId) {
            if (targetServerId === creds.serverId && (!targetServer || targetServer === creds.serverId)) {
              isRemote = false;
            }
          } else if (targetServer === creds.serverId) {
            isRemote = false;
          }
        }
      }

      if (isRemote) {
        const hasRemoteExplicitId = Boolean(targetServerId);
        if (hasRemoteExplicitId && isSubSessionName(caller.sessionName)) {
          return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'Sub-sessions may not rename sessions on remote servers');
        }
        if (hasRemoteExplicitId && !target) {
          return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'target is required for cross-server session_rename');
        }
        const {
          assertCollabAllowed,
          mapCollabError,
          resolveCallerProjectHint,
          resolveCallerProjectRootHint,
        } = createCollabSupportHelpers(caller, deps);
        const denied = assertCollabAllowed();
        if (denied) return denied;
        try {
          const authorityToken = await deps.collabDeps?.clientDeps?.loadSharedMachineAuthority?.();
          const renameFn = deps.collabDeps?.renameSession ?? clientCollabRenameSession;
          const result = await renameFn({
            targetSession: target ?? caller.sessionName,
            label: normalized.label,
            ...(targetServer ? { targetServer } : {}),
            ...(targetServerId ? { targetServerId } : {}),
            callerProject: resolveCallerProjectHint() ?? undefined,
            callerProjectRoot: resolveCallerProjectRootHint() ?? undefined,
            callerSessionName: caller.sessionName,
            ...(authorityToken ? { sharedMachineAuthority: authorityToken } : {}),
          }, deps.collabDeps?.clientDeps);
          if (!result.ok) {
            const reason = result.error === SESSION_RENAME_ERROR.SCOPE_FORBIDDEN
              ? MCP_ERROR_REASONS.SCOPE_FORBIDDEN
              : result.error === SESSION_RENAME_ERROR.SESSION_NOT_FOUND
                ? MCP_ERROR_REASONS.TARGET_UNAVAILABLE
                : MCP_ERROR_REASONS.VALIDATION_FAILED;
            return error(reason, result.message);
          }
          return {
            status: 'ok',
            sessionName: result.sessionName,
            sessionKind: result.sessionKind,
            label: result.label,
            ...(result.serverId ? { serverId: result.serverId } : {}),
            ...(result.serverName ? { serverName: result.serverName } : {}),
          };
        } catch (err) {
          if (err instanceof CollabClientError) {
            return mapCollabError(err);
          }
          return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, sanitizeMcpErrorMessage(err));
        }
      }

      if (!deps.renameSession) {
        return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'daemon session rename control is unavailable');
      }
      try {
        const result = await deps.renameSession({
          ...(target ? { target } : {}),
          label: normalized.label,
        });
        if (!result.ok) {
          const reason = result.error === SESSION_RENAME_ERROR.SCOPE_FORBIDDEN
            ? MCP_ERROR_REASONS.SCOPE_FORBIDDEN
            : result.error === SESSION_RENAME_ERROR.SESSION_NOT_FOUND
              ? MCP_ERROR_REASONS.TARGET_UNAVAILABLE
              : MCP_ERROR_REASONS.VALIDATION_FAILED;
          return error(reason, result.message);
        }
        return {
          status: 'ok',
          sessionName: result.sessionName,
          sessionKind: result.sessionKind,
          label: result.label,
        };
      } catch (renameError) {
        return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, sanitizeMcpErrorMessage(renameError));
      }
    },
    [MEMORY_MCP_TOOL_NAMES.SESSION_PIN]: async (input) => {
      if (!caller.sessionName) return error(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'session_pin requires a scoped caller');
      const args = pickAllowedMcpArgs(input, ['target', 'pinned']);
      const normalized = normalizeSubSessionPinInput(args);
      if (!normalized.ok) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, normalized.error);
      if (!deps.setSubSessionPin) {
        return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'daemon session pin control is unavailable');
      }
      try {
        const result = await deps.setSubSessionPin(normalized.value);
        if (!result.ok) {
          const reason = result.error === SESSION_PIN_ERROR.SCOPE_FORBIDDEN
            ? MCP_ERROR_REASONS.SCOPE_FORBIDDEN
            : result.error === SESSION_PIN_ERROR.SESSION_NOT_FOUND
              ? MCP_ERROR_REASONS.TARGET_UNAVAILABLE
              : result.error === SESSION_PIN_ERROR.INTERNAL_ERROR
                ? MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE
                : MCP_ERROR_REASONS.VALIDATION_FAILED;
          return error(reason, result.message);
        }
        return {
          status: 'ok',
          target: result.target,
          pinned: result.pinned,
          changed: result.changed,
          ...(result.syncPending ? { syncPending: true } : {}),
          ...(result.activeOpenPairs?.length ? { activeOpenPairs: result.activeOpenPairs } : {}),
        };
      } catch (pinError) {
        return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, sanitizeMcpErrorMessage(pinError));
      }
    },
    [MEMORY_MCP_TOOL_NAMES.SESSION_CREATE]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['kind', 'project', 'dir', 'agentType', 'label', 'model', 'effort', 'pin', 'identity', 'targetServer', 'targetServerId']);
      if (!caller.sessionName) return error(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'session_create requires a scoped caller');
      if (isSubSessionName(caller.sessionName)) {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'Only main (Brain) sessions may create sessions');
      }
      const rawKind = stringArg(args, 'kind')?.trim();
      if (rawKind && rawKind !== SESSION_CREATE_KINDS.MAIN && rawKind !== SESSION_CREATE_KINDS.SUB) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `Unsupported kind: ${rawKind}`);
      }
      const kind = rawKind === SESSION_CREATE_KINDS.SUB ? SESSION_CREATE_KINDS.SUB : SESSION_CREATE_KINDS.MAIN;
      const project = stringArg(args, 'project')?.trim();
      if (kind === SESSION_CREATE_KINDS.MAIN && !project) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'project is required');
      }
      if (project && project.length > COLLAB_LIMITS.MAX_PROJECT_CHARS) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'project exceeds maximum length');
      }
      if (kind === SESSION_CREATE_KINDS.MAIN && (args.pin !== undefined || args.identity !== undefined)) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'pin and identity are only supported when kind="sub"');
      }
      if (args.pin !== undefined && typeof args.pin !== 'boolean') {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'pin must be a boolean');
      }
      let identity: string | undefined;
      if (args.identity !== undefined) {
        if (typeof args.identity !== 'string') {
          return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'identity must be a non-empty string describing the role responsibilities');
        }
        const identityErr = sessionIdentityContentError(args.identity, SESSION_IDENTITY_SCOPES.SESSION);
        if (identityErr) {
          return error(MCP_ERROR_REASONS.VALIDATION_FAILED, identityErr);
        }
        identity = args.identity.trim();
      }
      const dir = stringArg(args, 'dir');
      if (args.dir !== undefined && (typeof args.dir !== 'string' || args.dir.includes('\0'))) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'dir must be a valid path string');
      }
      const agentType = stringArg(args, 'agentType')?.trim();
      if (agentType && !isSessionAgentType(agentType)) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `Unsupported agentType: ${agentType}`);
      }
      let label: string | null | undefined;
      if ('label' in args && args.label !== undefined) {
        const normalized = normalizeSessionLabelInput(args.label);
        if (!normalized.ok) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, normalized.error);
        label = normalized.label;
      }
      const model = stringArg(args, 'model')?.trim();
      const effort = stringArg(args, 'effort')?.trim();
      const targetServer = stringArg(args, 'targetServer')?.trim();
      const targetServerId = stringArg(args, 'targetServerId')?.trim();
      if (
        (targetServer && targetServer.length > COLLAB_LIMITS.MAX_SERVER_CHARS)
        || (targetServerId && targetServerId.length > COLLAB_LIMITS.MAX_SERVER_CHARS)
      ) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'targetServer identifier exceeds maximum length');
      }

      let isRemote = Boolean(targetServer || targetServerId);
      if (isRemote) {
        const creds = await (deps.collabDeps?.clientDeps?.loadCredential ?? loadDaemonCredential)().catch(() => null);
        if (creds?.serverId) {
          if (targetServerId) {
            if (targetServerId === creds.serverId && (!targetServer || targetServer === creds.serverId)) {
              isRemote = false;
            }
          } else if (targetServer === creds.serverId) {
            isRemote = false;
          }
        }
      }

      if (kind === SESSION_CREATE_KINDS.SUB && isRemote) {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'session_create(kind="sub") can only create sub-sessions under the local current Brain');
      }

      if (isRemote) {
        const {
          assertCollabAllowed,
          mapCollabError,
          resolveCallerProjectHint,
          resolveCallerProjectRootHint,
        } = createCollabSupportHelpers(caller, deps);
        const denied = assertCollabAllowed();
        if (denied) return denied;
        try {
          const authorityToken = await deps.collabDeps?.clientDeps?.loadSharedMachineAuthority?.();
          const createFn = deps.collabDeps?.createSession ?? clientCollabCreateSession;
          const result = await createFn({
            project: project!,
            ...(dir !== undefined ? { dir } : {}),
            ...(agentType ? { agentType } : {}),
            ...(label !== undefined ? { label } : {}),
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
            ...(targetServer ? { targetServer } : {}),
            ...(targetServerId ? { targetServerId } : {}),
            callerProject: resolveCallerProjectHint() ?? undefined,
            callerProjectRoot: resolveCallerProjectRootHint() ?? undefined,
            callerSessionName: caller.sessionName,
            ...(authorityToken ? { sharedMachineAuthority: authorityToken } : {}),
          }, deps.collabDeps?.clientDeps);
          if (!result.ok) {
            const reason = result.error === SESSION_CREATE_ERROR.SCOPE_FORBIDDEN
              ? MCP_ERROR_REASONS.SCOPE_FORBIDDEN
              : MCP_ERROR_REASONS.VALIDATION_FAILED;
            return error(reason, result.message);
          }
          return {
            status: 'ok',
            sessionName: result.sessionName,
            projectName: result.projectName,
            projectDir: result.projectDir,
            agentType: result.agentType,
            label: result.label,
            model: result.model ?? null,
            effort: result.effort ?? null,
            ...(result.serverId ? { serverId: result.serverId } : {}),
            ...(result.serverName ? { serverName: result.serverName } : {}),
          };
        } catch (err) {
          if (err instanceof CollabClientError) {
            return mapCollabError(err);
          }
          return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, sanitizeMcpErrorMessage(err));
        }
      }

      if (!deps.createSession) {
        return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'daemon session create control is unavailable');
      }
      try {
        const result = await deps.createSession({
          ...(kind === SESSION_CREATE_KINDS.SUB ? { kind } : {}),
          ...(project ? { project } : {}),
          ...(dir !== undefined ? { dir } : {}),
          ...(agentType ? { agentType } : {}),
          ...(label !== undefined ? { label } : {}),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          ...(kind === SESSION_CREATE_KINDS.SUB && args.pin !== undefined ? { pin: args.pin as boolean } : {}),
          ...(kind === SESSION_CREATE_KINDS.SUB && identity !== undefined ? { identity } : {}),
        });
        if (!result.ok) {
          const reason = result.error === SESSION_CREATE_ERROR.SCOPE_FORBIDDEN
            ? MCP_ERROR_REASONS.SCOPE_FORBIDDEN
            : result.error === SESSION_CREATE_ERROR.INTERNAL_ERROR
              ? MCP_ERROR_REASONS.INTERNAL_ERROR
              : MCP_ERROR_REASONS.VALIDATION_FAILED;
          return error(reason, result.message);
        }
        return {
          status: 'ok',
          ...(result.kind ? { kind: result.kind } : {}),
          ...(result.id ? { id: result.id } : {}),
          sessionName: result.sessionName,
          ...(result.parentSession ? { parentSession: result.parentSession } : {}),
          projectName: result.projectName,
          projectDir: result.projectDir,
          agentType: result.agentType,
          label: result.label,
          model: result.model ?? null,
          effort: result.effort ?? null,
          ...(result.pinned !== undefined ? { pinned: result.pinned } : {}),
          ...(result.identityApplied !== undefined ? { identityApplied: result.identityApplied } : {}),
          ...(result.identityHint ? { identityHint: result.identityHint } : {}),
        };
      } catch (createError) {
        return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, sanitizeMcpErrorMessage(createError));
      }
    },
    [MEMORY_MCP_TOOL_NAMES.SESSION_MODEL]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['target', 'model', 'thinking']);
      const target = stringArg(args, 'target')?.trim() || caller.sessionName;
      const model = stringArg(args, 'model')?.trim();
      const thinking = stringArg(args, 'thinking')?.trim();
      if (!target) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'target is required');
      const control = model || thinking ? deps.setSessionModel : deps.listSessionModels;
      if (!control) return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'daemon model control is unavailable');
      try {
        return model || thinking
          ? await deps.setSessionModel!(target, model || undefined, thinking || undefined)
          : await deps.listSessionModels!(target);
      } catch (controlError) {
        if (isMcpRateLimitError(controlError)) {
          return error(MCP_ERROR_REASONS.RATE_LIMITED, sanitizeMcpErrorMessage(controlError), {
            retryAfterMs: controlError.retryAfterMs,
            retryAt: controlError.retryAt,
          });
        }
        return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, sanitizeMcpErrorMessage(controlError));
      }
    },
    [MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_LIST]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['includeDisabled']);
      const scoped = scopedCallerForDeps(caller, deps);
      const projectKey = scoped.namespace.projectId?.trim() || scoped.projectName?.trim() || undefined;
      const result = await verificationList(projectKey);
      if (result.status !== 'ok') return result;
      const includeDisabled = boolArg(args, 'includeDisabled') === true;
      return {
        status: 'ok',
        projectKey: projectKey ?? null,
        machines: result.profiles
          .filter((profile) => includeDisabled || profile.enabled)
          .map((profile) => ({ ...profile })),
      };
    },
    [MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_SET]: async (input) => {
      const args = pickAllowedMcpArgs(input, [
        'id', 'verificationScope', 'alias', 'kind', 'target', 'enabled', 'expectedRevision',
      ]);
      const scope = stringArg(args, 'verificationScope');
      const kind = stringArg(args, 'kind');
      const alias = stringArg(args, 'alias');
      const target = stringArg(args, 'target');
      if (!(VERIFICATION_MACHINE_SCOPE_LIST as readonly string[]).includes(scope ?? '')) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'verificationScope is invalid');
      }
      if (!(VERIFICATION_MACHINE_KIND_LIST as readonly string[]).includes(kind ?? '')) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'kind is invalid');
      }
      const typedKind = kind as (typeof VERIFICATION_MACHINE_KIND_LIST)[number];
      const aliasReason = verificationMachineAliasError(alias);
      if (aliasReason) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, aliasReason);
      const targetReason = verificationMachineTargetError(typedKind, target);
      if (targetReason) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, targetReason);
      const id = stringArg(args, 'id');
      if (id !== undefined && !isVerificationMachineId(id)) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'verification machine id is invalid');
      }
      const scoped = scopedCallerForDeps(caller, deps);
      const projectKey = scoped.namespace.projectId?.trim() || scoped.projectName?.trim();
      if (scope === VERIFICATION_MACHINE_SCOPES.PROJECT && !projectKey) {
        return error(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'current project identity is unavailable');
      }
      return await verificationSet({
        ...(id ? { id } : {}),
        scope: scope as (typeof VERIFICATION_MACHINE_SCOPE_LIST)[number],
        scopeKey: scope === VERIFICATION_MACHINE_SCOPES.USER ? '' : projectKey!,
        alias: normalizeVerificationMachineAlias(alias!),
        kind: typedKind,
        target: normalizeVerificationMachineTarget(target!),
        enabled: boolArg(args, 'enabled') ?? true,
        ...(numberArg(args, 'expectedRevision') === undefined ? {} : { expectedRevision: numberArg(args, 'expectedRevision') }),
      });
    },
    [MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_REMOVE]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['id', 'expectedRevision']);
      const id = stringArg(args, 'id');
      if (!isVerificationMachineId(id)) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'verification machine id is invalid');
      return await verificationRemove(id, numberArg(args, 'expectedRevision'));
    },
    [MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_VERIFY]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['id']);
      const id = stringArg(args, 'id');
      if (!isVerificationMachineId(id)) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'verification machine id is invalid');
      const scoped = scopedCallerForDeps(caller, deps);
      const projectKey = scoped.namespace.projectId?.trim() || scoped.projectName?.trim() || undefined;
      const listed = await verificationList(projectKey);
      if (listed.status !== 'ok') return listed;
      const profile = listed.profiles.find((item) => item.id === id);
      if (!profile) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'verification machine not found in the current scope');
      let status: VerificationMachineStatus;
      if (!profile.enabled) {
        status = VERIFICATION_MACHINE_STATUSES.UNAUTHORIZED;
      } else if (profile.kind === VERIFICATION_MACHINE_KINDS.SSH) {
        // An SSH entry authorizes a stable alias association. Connectivity is
        // deliberately not registry authority: the model resolves/uses the
        // alias when the task actually needs the machine.
        const aliases = await verificationAliasList();
        status = aliases.status === 'ok' && aliases.aliases.some((entry) => entry.id === profile.target)
          ? VERIFICATION_MACHINE_STATUSES.VERIFIED
          : VERIFICATION_MACHINE_STATUSES.UNAUTHORIZED;
      } else if (!deps.machineDeps) {
        status = VERIFICATION_MACHINE_STATUSES.UNREACHABLE;
      } else {
        try {
          const machines = await deps.machineDeps.listMachines({ includeOffline: true });
          const target = machines.find((machine) => machine.name === profile.target);
          if (!target) {
            status = VERIFICATION_MACHINE_STATUSES.UNAUTHORIZED;
          } else if (!target.online || !target.execEnabled) {
            status = VERIFICATION_MACHINE_STATUSES.UNREACHABLE;
          } else {
            const probe = await deps.machineDeps.execRemote({
              machine: profile.target,
              command: 'echo imcodes-verification',
              shell: defaultRemoteExecShellForOs(target.os),
              timeoutMs: 10_000,
            });
            status = probe.outcome === REMOTE_EXEC_OUTCOMES[2] && probe.exitCode === 0
              ? VERIFICATION_MACHINE_STATUSES.VERIFIED
              : VERIFICATION_MACHINE_STATUSES.UNREACHABLE;
          }
        } catch {
          status = VERIFICATION_MACHINE_STATUSES.UNREACHABLE;
        }
      }
      const recorded = await verificationRecordStatus(id, status);
      if (recorded.status !== 'ok') return recorded;
      return { status: 'ok', verificationMachineId: id, verificationStatus: status, profile: recorded.profile };
    },
    [MEMORY_MCP_TOOL_NAMES.PEER_AUDIT_REPLY]: async (input) => {
      if (!deps.peerAuditReply) return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'peer audit reply ingress is unavailable');
      // This is deliberately structure-only. Evidence policy runs only after
      // the daemon ingress has bound the exact assignment and live sender/destination.
      const decoded = decodePeerAuditReplyCommandStructure(input);
      if (!decoded.ok) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, decoded.error);
      const envelope = decoded.value;
      const taskId = envelope.taskId?.trim();
      const assignmentId = envelope.assignmentId?.trim();
      const revision = envelope.revision?.trim();
      // One closed-round exception exists: the exact finalized auditor may
      // replace its own REWORK with PASS while the SAME immutable bytes are
      // still waiting for integration. This cannot travel through the normal
      // pending-delivery ingress because that authority is consumed by the
      // first final. Authenticate the live MCP caller, inspect the frozen
      // source bytes, then let one registry transaction recheck every fence.
      const registry = deps.supervisionTaskRegistry ?? getSupervisionTaskRegistry();
      const closedTask = taskId ? registry.getTaskRecord(taskId) : undefined;
      const closedAudit = assignmentId ? registry.getAssignment(assignmentId) : undefined;
      if (taskId && assignmentId && revision
        && envelope.receiptKind === 'final' && envelope.verdict === 'PASS'
        && closedTask?.projectName === caller.projectName
        && closedAudit?.taskId === taskId && closedAudit.role === 'auditor'
        && closedAudit.status === 'finalized'
        && closedAudit.identity.sessionName === caller.sessionName) {
        const identity = await supervisionTaskIdentity();
        if (!identity) return error(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'peer audit correction caller identity is unavailable');
        const sourceAssignmentId = closedTask.integrationBundle?.sourceAssignmentId;
        const source = sourceAssignmentId ? registry.getAssignment(sourceAssignmentId) : undefined;
        if (!source) return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'peer audit correction rejected: manifest_mismatch');
        const acceptedImplementerValidation = envelope.validations.some(
          (item) => item.kind === 'accepted_implementer_validation',
        ) && registry.hasReadyAuditValidationAuthority({
          taskId,
          assignmentId: source.assignmentId,
          revision,
          allowLegacy: false,
        });
        const evidence = validatePeerAuditPassEvidence(envelope.verdict, envelope.validations, {
          acceptedImplementerValidation,
        });
        if (!evidence.ok) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, evidence.error);
        const inspect = deps.inspectSupervisionWorktree ?? inspectSupervisionAssignmentWorktree;
        const inspected = await inspect({
          sessionName: source.identity.sessionName,
          assignmentId: source.assignmentId,
        });
        if (!inspected.ok) {
          return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
            `peer audit correction rejected: ${inspected.reason}`);
        }
        const corrected = registry.appendMatchingAuditReceipt({
          taskId,
          auditorAssignmentId: assignmentId,
          attemptId: envelope.attemptId,
          revision,
          receiptKind: 'final',
          verdict: 'PASS',
          auditedSessionName: source.identity.sessionName,
          auditorSessionName: identity.sessionName,
          auditorIdentity: identity,
          findings: envelope.findings,
          validations: envelope.validations,
          worktreeSnapshot: inspected.snapshot,
        });
        if (!corrected.ok) {
          return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
            `peer audit correction rejected: ${corrected.reason}`);
        }
        return {
          status: 'ok', accepted: true,
          supersedingFinalReceipt: true,
          receiptId: corrected.value.receiptId,
          idempotentReplay: corrected.replay === true,
        };
      }
      const result = await deps.peerAuditReply(envelope);
      return result.ok === false
        ? error(
            replyIngressErrorReason(result.error),
            String(result.message ?? result.error ?? 'peer audit reply rejected'),
          )
        : { status: 'ok', accepted: true };
    },
    [MEMORY_MCP_TOOL_NAMES.DELEGATION_REPLY]: async (input) => {
      if (!deps.delegationReply) return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'delegation reply ingress is unavailable');
      const record = input && typeof input === 'object' && !Array.isArray(input)
        ? input as Record<string, unknown>
        : {};
      const decoded = decodeAgentDelegationReplyEnvelope({
        ...record,
        version: AGENT_DELEGATION_REPLY_VERSION,
      });
      if (!decoded.ok) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, decoded.error);
      const result = await deps.delegationReply(decoded.value);
      return result.ok === false
        ? error(
            replyIngressErrorReason(result.error),
            String(result.message ?? result.error ?? 'delegation reply rejected'),
          )
        : {
            status: 'ok',
            accepted: true,
            delivered: result.delivered === true,
            ...(result.pending === true ? { pending: true } : {}),
          };
    },
    [MEMORY_MCP_TOOL_NAMES.SEND_LIST_TARGETS]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['query', 'limit', 'executionPool']);
      const rawExecutionPool = args.executionPool;
      if (rawExecutionPool !== undefined
        && (typeof rawExecutionPool !== 'string'
          || !(SUPERVISION_EXECUTION_POOL_KINDS as readonly string[]).includes(rawExecutionPool))) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'executionPool must be primary or economy');
      }
      const executionPoolValue = rawExecutionPool as SupervisionExecutionPoolKind | undefined;
      const sessions = await sendSessions();
      const listed = listSendTargets(caller, {
        query: stringArg(args, 'query'),
        limit: numberArg(args, 'limit'),
        executionPool: executionPoolValue,
        participantView: await participantViewRequired(),
      }, sendDepsWithSessions(sessions, {
        isDispatchEnabled: () => deps.sendDeps?.isDispatchEnabled?.() ?? true,
      }));
      if (listed.status === 'ok') {
        return {
          ...listed,
          items: listed.items.map((item) => ({
            ...item,
            inOpenPair: item.inOpenPair ?? Boolean(item.openPairs?.length),
          })),
        } as unknown as ToolResult;
      }
      return listed as unknown as ToolResult;
    },
    [MEMORY_MCP_TOOL_NAMES.PAIR_LIST]: async (input) => {
      const context = await pairCallerContext();
      if (context.status === 'error') return context.result;
      const args = pickAllowedMcpArgs(input, ['includeFinished', 'includeBrief', 'limit']);
      const includeFinished = boolArg(args, 'includeFinished') === true;
      const includeBrief = boolArg(args, 'includeBrief') === true;
      const limit = Math.min(500, Math.max(1, Math.floor(numberArg(args, 'limit') ?? 50)));
      const pairs = getTaskPairStore().listPairsForBrain(caller.sessionName!, context.project, includeFinished, limit);
      const queuePositions = queuePositionsOf(pairs);
      // The store already groups queued pairs first; re-sort just that
      // prefix into dispatch order so pair_list's order matches
      // queuePosition and what the scheduler will actually start next.
      const queued = pairs.filter((pair) => pair.state.status === 'queued').sort(compareQueuedTaskPairs);
      const rest = pairs.filter((pair) => pair.state.status !== 'queued');
      const ordered = [...queued, ...rest];
      return {
        status: 'ok',
        pairs: ordered.map((pair) => ({
          ...pairProjection(pair, context.sessions, queuePositions, { includeBrief }),
          lastVerdict: projectTaskPairLastVerdict(pair.state, [], 'compact'),
        })),
      };
    },
    [MEMORY_MCP_TOOL_NAMES.PAIR_GET]: async (input) => {
      const context = await pairCallerContext();
      if (context.status === 'error') return context.result;
      const args = pickAllowedMcpArgs(input, ['taskId', 'includeBrief', 'eventLimit']);
      const taskId = stringArg(args, 'taskId');
      if (!taskId) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'taskId is required');
      const stored = getTaskPairStore().getPair(context.project, taskId);
      if (!stored) return error(MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE, 'task pair not found');
      const isParticipant = stored.state.brain === caller.sessionName
        || stored.state.executor === caller.sessionName
        || stored.state.auditor === caller.sessionName;
      if (!isParticipant) {
        const callerName = caller.sessionName;
        const isReassigned = callerName && (
          stored.state.previousAuditors?.includes(callerName)
          || stored.state.previousExecutors?.includes(callerName)
        );
        if (isReassigned) {
          return error(
            MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
            `session ${callerName} was reassigned from task pair ${taskId} and is no longer an active participant (current executor: ${stored.state.executor}, auditor: ${stored.state.auditor})`,
          );
        }
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'only the project Brain or a current pair participant may query this task pair');
      }
      const includeBrief = boolArg(args, 'includeBrief') === true;
      const eventLimit = Math.min(200, Math.max(1, Math.floor(numberArg(args, 'eventLimit') ?? 10)));
      const queuePositions = stored.state.status === 'queued'
        ? queuePositionsOf(getTaskPairStore().listPairsForBrain(caller.sessionName!, context.project, false, 500))
        : new Map<string, number>();
      const current = refreshPairChecklistAccess(caller, stored);
      if (current.status !== 'ok') return pairAccessError(current);
      const rawEvents = getTaskPairStore().listEvents(context.project, taskId, eventLimit);
      const events = includeBrief
        ? rawEvents
        : rawEvents.map((ev) => {
            if (!ev.attrs || !('brief' in ev.attrs)) return ev;
            const { brief: _omittedBrief, ...restAttrs } = ev.attrs;
            return { ...ev, attrs: restAttrs };
          });
      const profile = await getLocalSessionIdentityProfile(SESSION_IDENTITY_SCOPES.PAIR, sessionIdentityPairKey(taskId)).catch(() => null);
      return {
        status: 'ok',
        pair: {
          ...pairProjection(current.pair, context.sessions, queuePositions, { includeBrief }),
          lastVerdict: projectTaskPairLastVerdict(current.pair.state, rawEvents, 'full'),
          resourceClaims: getTaskPairStore().listResourceClaimsForPair(context.project, taskId),
          resourceCleanup: current.pair.state.resourceCleanup ?? null,
          pairIdentity: profile?.content ?? null,
          // Task/session and role checks above apply equally to owner and
          // participant turns; Pair history is not a separate restricted view.
          events,
        },
      };
    },
    [MEMORY_MCP_TOOL_NAMES.PAIR_HISTORY]: async (input) => {
      const context = await pairCallerContext();
      if (context.status === 'error') return context.result;
      if (!caller.sessionName) {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'pair_history requires the authoritative project Brain');
      }
      const args = pickAllowedMcpArgs(input, ['taskId', 'role', 'kind', 'limit']);
      const taskId = stringArg(args, 'taskId');
      if (!taskId) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'taskId is required');
      const stored = getTaskPairStore().getPair(context.project, taskId);
      if (!stored) return error(MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE, 'task pair not found');
      if (stored.state.brain !== caller.sessionName) {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'pair_history requires the authoritative project Brain');
      }
      const kind = args.kind ?? SESSION_HISTORY_KINDS[0];
      if (!(SESSION_HISTORY_KINDS as readonly unknown[]).includes(kind)) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `kind must be ${SESSION_HISTORY_KINDS.join(', ')}`);
      }
      const role = args.role;
      if (role !== undefined && role !== 'executor' && role !== 'auditor') {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'role must be executor or auditor');
      }
      const limit = args.limit ?? SESSION_TEXT_HISTORY_DEFAULT_LIMIT;
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > SESSION_TEXT_HISTORY_MAX_LIMIT) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `limit must be 1..${SESSION_TEXT_HISTORY_MAX_LIMIT}`);
      }
      if (kind === 'summary') {
        const gate = memorySurfaceGate(deps, { items: [] });
        if (gate) return gate;
      }
      const sessionsByName = new Map(context.sessions.map((session) => [session.name, session]));
      const participantEntries = [
        { role: 'executor' as const, sessionName: stored.state.executor },
        { role: 'auditor' as const, sessionName: stored.state.auditor === TASK_PAIR_NO_AUDITOR ? null : stored.state.auditor },
      ].filter((participant) => role === undefined || participant.role === role);
      const participants = await Promise.all(participantEntries.map(async ({ role, sessionName }) => {
        const emptyPayload = kind === 'text' ? { messages: [] } : kind === 'tool' ? { events: [] } : { items: [] };
        if (!sessionName || !sessionsByName.has(sessionName)) {
          return { role, session: sessionName, status: 'missing' as const, kind, requested: limit, count: 0, ...emptyPayload };
        }
        try {
          if (kind === 'summary') {
            const items = await readSessionSummaries(sessionName, sessionsByName.get(sessionName)!.contextNamespace ?? caller.namespace, limit, false);
            return { role, session: sessionName, status: 'ok' as const, kind, requested: limit, count: items.length, items };
          }
          if (kind === 'tool') {
            const events = await readSessionToolEvents(sessionName, limit);
            return { role, session: sessionName, status: 'ok' as const, kind, requested: limit, count: events.length, events };
          }
          const messages = await readSessionTextMessages(sessionName, limit, undefined, false);
          return { role, session: sessionName, status: 'ok' as const, kind, requested: limit, count: messages.length, messages };
        } catch {
          return { role, session: sessionName, status: 'error' as const, kind, requested: limit, count: 0, ...emptyPayload };
        }
      }));
      if (participants.some((participant) => participant.status === 'error')) {
        return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'pair session history is temporarily unavailable; retry, do not infer empty history');
      }
      return { status: 'ok', taskId, kind, requested: limit, participants };
    },
    [MEMORY_MCP_TOOL_NAMES.PAIR_DECISION_RECORD]: async (input) => {
      const context = await pairCallerContext();
      if (context.status === 'error') return context.result;
      const args = pickAllowedMcpArgs(input, ['taskId', 'kind', 'round', 'conclusion', 'summary', 'related', 'idempotencyKey', 'question', 'options', 'recommendation', 'requestId', 'selectedOptionId', 'deliveryRound']);
      const taskId = stringArg(args, 'taskId')?.trim();
      if (!taskId) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'taskId is required');
      const stored = getTaskPairStore().getPair(context.project, taskId);
      if (!stored) return error(MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE, 'task pair not found');
      if (!caller.sessionName || ![stored.state.brain, stored.state.executor, stored.state.auditor].includes(caller.sessionName)) {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'pair_decision_record requires a current pair participant');
      }
      const kind = stringArg(args, 'kind')?.trim() || 'decision';
      if (kind !== 'request' && kind !== 'decision') return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'kind must be request or decision');
      if (kind === 'decision' && stored.state.brain !== caller.sessionName) {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'only the authoritative project Brain may write a final decision');
      }
      const round = numberArg(args, 'round');
      const conclusion = stringArg(args, 'conclusion')?.trim();
      const summary = stringArg(args, 'summary')?.trim();
      if (!Number.isInteger(round) || !round || round < 1) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'round must be a positive integer');
      if (!conclusion || !summary) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'conclusion and summary are required');
      if (conclusion.length > 500 || summary.length > 4000) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'conclusion or summary is too long');
      const related = Array.isArray(args.related) ? args.related.filter((value): value is string => typeof value === 'string' && value.trim().length > 0).map((value) => value.trim()).slice(0, 20) : undefined;
      const details = Object.fromEntries(['question', 'options', 'recommendation', 'requestId', 'selectedOptionId', 'deliveryRound']
        .filter((key) => args[key] !== undefined).map((key) => [key, args[key]])) as TaskPairDecisionDetails;
      try { validateTaskPairDecisionDetails(details); } catch (cause) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, String(cause));
      }
      try {
        captureTaskPairCallerAuthority(context.project, taskId, caller.sessionName, { caller });
        const result = taskPairService.recordDecision({
          ...details,
          project: context.project, taskId, round, kind, conclusion, summary, author: caller.sessionName,
          ...(related && related.length > 0 ? { related } : {}),
          ...(stringArg(args, 'idempotencyKey')?.trim() ? { idempotencyKey: stringArg(args, 'idempotencyKey')!.trim() } : {}),
        });
        return { status: 'ok', created: result.created, decision: result.record, notified: result.notified };
      } catch (cause) { return error(MCP_ERROR_REASONS.VALIDATION_FAILED, String(cause)); }
    },
    [MEMORY_MCP_TOOL_NAMES.PAIR_DECISION_HISTORY]: async (input) => {
      const context = await pairCallerContext();
      if (context.status === 'error') return context.result;
      if (!caller.sessionName) return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'pair_decision_history requires the authoritative project Brain');
      const args = pickAllowedMcpArgs(input, ['taskId', 'relatedTaskId', 'taskIds', 'limit']);
      const taskId = stringArg(args, 'taskId')?.trim();
      const relatedTaskId = stringArg(args, 'relatedTaskId')?.trim();
      if (!taskId) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'taskId is required');
      const suppliedTaskIds = Array.isArray(args.taskIds) ? args.taskIds.filter((value): value is string => typeof value === 'string' && value.trim().length > 0).map((value) => value.trim()).slice(0, 2) : [];
      const taskIds = suppliedTaskIds.length > 0 ? [...new Set(suppliedTaskIds)] : (relatedTaskId ? [taskId, relatedTaskId] : [taskId]);
      if (taskIds[0] !== taskId) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'taskIds must start with taskId');
      for (const id of taskIds) {
        const pair = getTaskPairStore().getPair(context.project, id);
        if (!pair) return error(MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE, 'task pair not found');
        if (pair.state.brain !== caller.sessionName) return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'pair_decision_history requires the authoritative Brain for every task');
      }
      const max = taskIds.length > 1 ? 40 : 20;
      const rawLimit = numberArg(args, 'limit');
      const limit = rawLimit === undefined ? max : Math.floor(rawLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > max) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `limit must be 1..${max}`);
      return { status: 'ok', taskIds, requested: limit, decisions: getTaskPairStore().listDecisions(context.project, taskIds, limit) };
    },
    [MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]: async (input) => executePairCreate(input),
    [MEMORY_MCP_TOOL_NAMES.PAIR_DISPATCH]: async (input) => {
      const context = await pairCallerContext();
      if (context.status === 'error') return context.result;
      if (!caller.sessionName || projectBrainSession(context.project) !== caller.sessionName) {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'pair_dispatch requires the authoritative project Brain');
      }
      const args = pickAllowedMcpArgs(input, ['taskId', 'idempotencyKey']);
      const taskId = stringArg(args, 'taskId');
      if (!taskId) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'taskId is required');
      const idempotencyKey = stringArg(args, 'idempotencyKey');
      if (isReservedEnterpriseDelegationKey(idempotencyKey) || isReservedEnterpriseDelegationKey(taskId)) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'ee_dispatch: key prefix is reserved for trusted enterprise delegation');
      }
      const store = getTaskPairStore();
      const stored = store.getPair(context.project, taskId);
      if (!stored || stored.state.brain !== caller.sessionName) return error(MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE, 'queued task pair not found');
      if (isTerminalTaskPairStatus(stored.state.status)) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `cannot dispatch terminal pair (${stored.state.status})`);
      const eventId = `mcp:pair-dispatch:${context.project}:${idempotencyKey ?? taskId}`;
      if (store.hasEvent(eventId)) {
        const replay = store.getPair(context.project, taskId);
        if (!replay) return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'pair dispatch replay has no persisted pair');
        const replayProblems = isTerminalTaskPairStatus(replay.state.status) || replay.state.status === 'queued' ? [] : pairParticipantsNotLive(replay.state);
        if (replayProblems.length > 0) return sessionNotLiveError(taskId, replayProblems, { idempotentReplay: true });
        captureTaskPairCallerAuthority(context.project, taskId, caller.sessionName, { caller });
        const deliveries = await deliverStructuredPairBriefs(context.project, taskId, eventId);
        return { status: 'ok', taskId, idempotentReplay: true, state: replay.state.status, ...supervisionFields(context.project), deliveries };
      }
      if (stored.state.status !== 'queued') return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `pair is not queued (${stored.state.status})`);
      captureTaskPairCallerAuthority(context.project, taskId, caller.sessionName, { caller });
      const refreshedInQueueTasks = new Set<string>();
      await taskPairAutomation.runQueue(context.project, caller.sessionName, {
        beforeDeliverBriefs: async (dispatchedPair) => {
          const persisted = store.getPair(context.project, dispatchedPair.taskId);
          if (persisted) {
            await refreshPairParticipantsViaIdentityHelpers(persisted);
          } else {
            await refreshPairIdentityForParticipants(dispatchedPair);
          }
          refreshedInQueueTasks.add(dispatchedPair.taskId);
        },
      });
      const after = store.getPair(context.project, taskId);
      if (!after) return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'pair disappeared during dispatch');
      if (after.state.status !== 'queued') {
        // Same gate as pair_create: the dispatch is only recorded (and a brief only sent) once every assigned session is verified live.
        const problems = pairParticipantsNotLive(after.state);
        if (problems.length > 0) return cancelPairNotLive(context.project, caller.sessionName, taskId, eventId, problems, []);
        if (!refreshedInQueueTasks.has(taskId)) {
          await refreshPairParticipantsViaIdentityHelpers(after);
        }
      }
      const role = taskPairRoleOf(after.state, caller.sessionName);
      store.recordEvent({ id: eventId, project: context.project, taskId, writer: caller.sessionName, role, verb: TASK_PAIR_MCP_DISPATCH_EVENT, attrs: { idempotencyKey: idempotencyKey ?? taskId }, effect: 'dispatched', unusual: false, source: 'mcp', fromStatus: stored.state.status, toStatus: after.state.status, at: Date.now() });
      const deliveries = after.state.status === 'queued' ? [] : await deliverStructuredPairBriefs(context.project, taskId, eventId);
      const unreachable = deliveries.filter((receipt) => receipt.status === 'no_session');
      if (unreachable.length > 0) {
        return cancelPairNotLive(context.project, caller.sessionName, taskId, eventId, unreachable.map((receipt) => ({ role: receipt.role, session: receipt.target, problem: 'the session does not exist' })), []);
      }
      return { status: 'ok', taskId, idempotentReplay: false, state: after.state.status, ...supervisionFields(context.project), deliveries };
    },
    [MEMORY_MCP_TOOL_NAMES.PAIR_PAUSE]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['taskId', 'mode', 'dependsOn', 'note', 'autoResumeSeconds']);
      const taskId = stringArg(args, 'taskId');
      const access = pairChecklistAccess(caller, await sendSessions(), taskId);
      if (access.status !== 'ok') return pairAccessError(access, caller);
      const mode = stringArg(args, 'mode') ?? TASK_PAIR_PAUSE_MODES[0];
      if (!(TASK_PAIR_PAUSE_MODES as readonly string[]).includes(mode)) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'unknown pause mode');
      let autoResumeSeconds = TASK_PAIR_AUTO_RESUME_SECONDS_DEFAULT;
      if (args.autoResumeSeconds !== undefined) {
        if (
          typeof args.autoResumeSeconds !== 'number'
          || !Number.isFinite(args.autoResumeSeconds)
          || !Number.isInteger(args.autoResumeSeconds)
          || args.autoResumeSeconds < 0
          || args.autoResumeSeconds > TASK_PAIR_MAX_AUTO_RESUME_SECONDS
        ) {
          return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `autoResumeSeconds must be an integer between 0 and ${TASK_PAIR_MAX_AUTO_RESUME_SECONDS}`);
        }
        autoResumeSeconds = args.autoResumeSeconds;
      }
      try {
        captureTaskPairCallerAuthority(access.pair.project, access.pair.state.taskId, caller.sessionName, { caller });
        pausePair(access.pair.project, access.pair.state.taskId, caller.sessionName ?? '', mode as 'manual' | 'dependencies', args.dependsOn, stringArg(args, 'note'), autoResumeSeconds);
        await taskPairAutomation.reconcileSuspensions();
        taskPairAutomation.publishBadges();
        const view = pairChecklistView(getTaskPairStore().getPair(access.pair.project, access.pair.state.taskId))!;
        return { ...view, state: view.status, status: 'ok' };
      } catch (err) { return error(MCP_ERROR_REASONS.VALIDATION_FAILED, err instanceof Error ? err.message : 'pause failed'); }
    },
    [MEMORY_MCP_TOOL_NAMES.PAIR_RESUME]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['taskId']);
      const access = pairChecklistAccess(caller, await sendSessions(), stringArg(args, 'taskId'));
      if (access.status !== 'ok') return pairAccessError(access, caller);
      try {
        captureTaskPairCallerAuthority(access.pair.project, access.pair.state.taskId, caller.sessionName, { caller });
        resumePair(access.pair.project, access.pair.state.taskId, caller.sessionName ?? '');
        await taskPairAutomation.reconcileSuspensions();
        taskPairAutomation.publishBadges();
        const view = pairChecklistView(getTaskPairStore().getPair(access.pair.project, access.pair.state.taskId))!;
        return { ...view, state: view.status, status: 'ok' };
      } catch (err) { return error(MCP_ERROR_REASONS.VALIDATION_FAILED, err instanceof Error ? err.message : 'resume failed'); }
    },
    [MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]: async (input) => {
      const context = await pairCallerContext();
      if (context.status === 'error') return context.result;
      if (!caller.sessionName || projectBrainSession(context.project) !== caller.sessionName) {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'pair_close requires the authoritative project Brain');
      }
      const args = pickAllowedMcpArgs(input, ['taskId', 'action', 'force', 'accept', 'output', 'dest', 'integration', 'idempotencyKey']);
      const taskId = stringArg(args, 'taskId')?.trim();
      const action = stringArg(args, 'action');
      if (!taskId || !(MEMORY_MCP_PAIR_CLOSE_ACTIONS as readonly string[]).includes(action ?? '')) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'taskId and action=done|cancel are required');
      const stored = getTaskPairStore().getPair(context.project, taskId);
      if (!stored) return error(MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE, 'task pair not found');
      const idempotencyKey = stringArg(args, 'idempotencyKey');
      const force = boolArg(args, 'force') === true || boolArg(args, 'accept') === true;
      const attrs: Record<string, string> = {};
      if (force) attrs.force = 'true';
      const output = stringArg(args, 'output');
      const dest = stringArg(args, 'dest');
      const integration = stringArg(args, 'integration');
      if (output) attrs.output = output;
      if (dest) attrs.dest = dest;
      if (integration) attrs.integration = integration;
      const verb = action === MEMORY_MCP_PAIR_CLOSE_ACTIONS[0] ? 'DONE' as const : 'CANCEL' as const;
      const dismissesDoneIntegration = stored.state.status === 'done' && integration === 'dismiss';
      if (stored.state.status === 'done' && action === MEMORY_MCP_PAIR_CLOSE_ACTIONS[0] && !integration && !output && !dest) {
        if (stored.state.brain !== caller.sessionName) return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'pair_close requires the pair Brain');
        if (stored.state.brainAcceptedAt === undefined && stored.state.integrationDismissedAt === undefined) {
          await applyStructuredPairLifecycle({
            project: context.project, taskId, verb, attrs, idempotencyKey,
            authorize: (pair) => pair.state.brain === caller.sessionName ? undefined : error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'pair_close requires the pair Brain'),
          });
        }
        return { status: 'ok', taskId, state: stored.state.status, effect: 'noop', idempotentReplay: true };
      }
      const { replay: closeReplay } = resolveStructuredPairLifecycleEvent({
        project: context.project, taskId, verb, attrs, idempotencyKey, pair: stored,
      });
      if (isTerminalTaskPairStatus(stored.state.status) && !dismissesDoneIntegration && !closeReplay) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `cannot ${action} terminal pair (${stored.state.status})`);
      }
      return applyStructuredPairLifecycle({
        project: context.project, taskId, verb, attrs, idempotencyKey,
        authorize: (pair) => pair.state.brain === caller.sessionName ? undefined : error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'pair_close requires the pair Brain'),
      });
    },
    [MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN]: async (input) => {
      const context = await pairCallerContext();
      if (context.status === 'error') return context.result;
      if (!caller.sessionName || projectBrainSession(context.project) !== caller.sessionName) {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'pair_reassign requires the authoritative project Brain');
      }
      const args = pickAllowedMcpArgs(input, ['taskId', 'executor', 'auditor', 'executorModel', 'auditorModel', 'executionPool', 'idempotencyKey']);
      const taskId = stringArg(args, 'taskId')?.trim();
      if (!taskId) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'taskId is required');
      const attrs: Record<string, string> = {};
      for (const [arg, attr] of [['executor', 'executor'], ['auditor', 'auditor'], ['executorModel', 'executormodel'], ['auditorModel', 'auditormodel'], ['executionPool', 'pool']] as const) {
        const value = stringArg(args, arg)?.trim();
        if (value) attrs[attr] = value;
      }
      if (Object.keys(attrs).length === 0) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'at least one role, model, or executionPool change is required');
      const stored = getTaskPairStore().getPair(context.project, taskId);
      const idempotencyKey = stringArg(args, 'idempotencyKey');
      const { replay } = resolveStructuredPairLifecycleEvent({
        project: context.project, taskId, verb: 'REASSIGN', attrs, idempotencyKey, pair: stored,
      });
      if (stored && isTerminalTaskPairStatus(stored.state.status) && !replay) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `cannot reassign terminal pair (${stored.state.status})`);
      // A named session must exist now and must not participate in another concurrent open pair.
      const namedProblems: ReturnType<typeof pairParticipantsNotLive> = [];
      for (const role of ['executor', 'auditor'] as const) {
        const named = attrs[role];
        if (!named || named === TASK_PAIR_NO_AUDITOR || replay) continue;
        const namedRecord = getSession(named);
        if (namedRecord && isSubSessionPinned(namedRecord)) {
          return error(
            MCP_ERROR_REASONS.VALIDATION_FAILED,
            `cannot reassign ${role} to '${named}': '${named}' is pinned and excluded from task pairs; unpin via session_pin(target="${named}", pinned=false) or choose another sub-session`,
          );
        }
        const conflict = openPairParticipantConflict(named, taskId, stored?.state.scheduling?.dependsOn ?? []);
        if (conflict) return openPairReuseError(role, named, conflict);
        const problem = pairSessionNotLiveReason(namedRecord, () => true);
        if (problem) namedProblems.push({ role, session: named, problem });
      }
      if (namedProblems.length > 0) return sessionNotLiveError(taskId, namedProblems, { nothingChanged: true });
      const reassigned = await applyStructuredPairLifecycle({
        project: context.project, taskId, verb: 'REASSIGN', attrs, idempotencyKey,
        authorize: (pair) => pair.state.brain === caller.sessionName ? undefined : error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'pair_reassign requires the pair Brain'),
      });
      // A reassignment by model may have provisioned or picked a session: report a result whose sessions are not live as the failure it is.
      const afterReassign = getTaskPairStore().getPair(context.project, taskId);
      if (reassigned.status === 'ok' && afterReassign && !isTerminalTaskPairStatus(afterReassign.state.status) && afterReassign.state.status !== 'queued') {
        const problems = pairParticipantsNotLive(afterReassign.state);
        if (problems.length > 0) return sessionNotLiveError(taskId, problems);
      }
      return reassigned;
    },
    [MEMORY_MCP_TOOL_NAMES.PAIR_NEXT_ROUND]: async (input) => {
      const context = await pairCallerContext();
      if (context.status === 'error') return context.result;
      if (!caller.sessionName || projectBrainSession(context.project) !== caller.sessionName) {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'pair_next_round requires the authoritative project Brain');
      }
      const args = pickAllowedMcpArgs(input, ['taskId', 'base', 'note', 'idempotencyKey']);
      const taskId = stringArg(args, 'taskId')?.trim();
      if (!taskId) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'taskId is required');
      const attrs: Record<string, string> = {};
      const base = stringArg(args, 'base')?.trim();
      const note = stringArg(args, 'note')?.trim();
      if (base) attrs.base = base;
      if (note) attrs.note = note;
      const idempotencyKey = stringArg(args, 'idempotencyKey');
      const stored = getTaskPairStore().getPair(context.project, taskId);
      const { replay } = resolveStructuredPairLifecycleEvent({
        project: context.project, taskId, verb: 'NEXT_ROUND', attrs, idempotencyKey, pair: stored,
      });
      if (stored && isTerminalTaskPairStatus(stored.state.status) && !replay) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `cannot open a round on terminal pair (${stored.state.status})`);
      if (stored && stored.state.status !== 'passed' && !replay) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `NEXT_ROUND applies only to a passed pair (${taskId} is ${stored.state.status}); the current round is still open.`);
      }
      return applyStructuredPairLifecycle({
        project: context.project, taskId, verb: 'NEXT_ROUND', attrs, idempotencyKey,
        authorize: (pair) => pair.state.brain === caller.sessionName ? undefined : error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'pair_next_round requires the pair Brain'),
      });
    },
    [MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]: async (input) => {
      const context = await pairCallerContext();
      if (context.status === 'error') return context.result;
      const args = pickAllowedMcpArgs(input, ['taskId', 'verdict', 'blocking', 'p0', 'p1', 'p2', 'p3', 'p4', 'idempotencyKey', 'reason', 'notice', 'summary', 'findings']);
      const taskId = stringArg(args, 'taskId')?.trim();
      const verdict = stringArg(args, 'verdict');
      if (!taskId || (verdict !== 'PASS' && verdict !== 'REWORK')) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'taskId and verdict=PASS|REWORK are required');
      const stored = getTaskPairStore().getPair(context.project, taskId);
      if (!stored) return error(MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE, 'task pair not found');
      if (stored.state.auditor !== caller.sessionName) return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'pair_verdict requires the assigned auditor');
      const attrs: Record<string, string> = {};
      const blocking = stringArg(args, 'blocking')?.trim();
      if (blocking) attrs.blocking = blocking;
      for (const level of ['p0', 'p1', 'p2', 'p3', 'p4'] as const) {
        const count = numberArg(args, level);
        if (count !== undefined) attrs[level] = String(count);
      }
      const reason = stringArg(args, 'reason')?.trim();
      const notice = stringArg(args, 'notice')?.trim();
      const summary = stringArg(args, 'summary')?.trim();
      const structuredFindings: import('../../shared/task-pair.js').TaskPairAuditFinding[] = [];
      const turnParts: string[] = [];
      if (summary) turnParts.push(`Summary: ${summary}`);
      if (reason) turnParts.push(`Reason: ${reason}`);
      if (Array.isArray(args.findings)) {
        for (const item of args.findings) {
          if (typeof item === 'string') {
            const trimmed = item.trim();
            if (!trimmed) continue;
            structuredFindings.push({ summary: trimmed });
            turnParts.push(`- ${trimmed}`);
          } else if (item && typeof item === 'object') {
            const rec = item as Record<string, unknown>;
            const finding: import('../../shared/task-pair.js').TaskPairAuditFinding = {};
            for (const field of ['severity', 'summary', 'invariant', 'location', 'evidence', 'proposal', 'tradeoffs'] as const) {
              const rawVal = typeof rec[field] === 'string' ? rec[field].trim() : '';
              if (rawVal) finding[field] = rawVal;
            }
            if (Object.keys(finding).length > 0) structuredFindings.push(finding);
            const sev = finding.severity ? `[${finding.severity}] ` : '';
            const sum = finding.summary ?? '';
            if (sev || sum) turnParts.push(`- ${sev}${sum}`);
            if (finding.location) turnParts.push(`  Location: ${finding.location}`);
            if (finding.invariant) turnParts.push(`  Invariant: ${finding.invariant}`);
            if (finding.evidence) turnParts.push(`  Evidence: ${finding.evidence}`);
            if (finding.proposal) turnParts.push(`  Proposal: ${finding.proposal}`);
            if (finding.tradeoffs) turnParts.push(`  Trade-offs: ${finding.tradeoffs}`);
          }
        }
      }
      const turnText = notice || turnParts.join('\n');
      const structuredAuditDetails: import('../../shared/task-pair.js').TaskPairAuditDetails | undefined =
        (structuredFindings.length > 0 || summary || reason)
          ? {
              ...(structuredFindings.length > 0 ? { findings: structuredFindings } : {}),
              ...(summary ? { summary } : {}),
              ...(reason ? { reason } : {}),
            }
          : undefined;
      const idempotencyKey = stringArg(args, 'idempotencyKey');
      const { replay: verdictReplay } = resolveStructuredPairLifecycleEvent({
        project: context.project, taskId, verb: verdict, attrs, idempotencyKey, pair: stored,
      });
      if ((stored.state.status !== 'in_audit' || !stored.state.material) && !verdictReplay) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'pair_verdict requires a material-backed in_audit round');
      }
      return applyStructuredPairLifecycle({
        project: context.project, taskId, verb: verdict, attrs, idempotencyKey,
        ...(turnText ? { turnText } : {}),
        ...(structuredAuditDetails ? { structuredAuditDetails } : {}),
        authorize: (pair) => pair.state.auditor === caller.sessionName ? undefined : error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'pair_verdict requires the assigned auditor'),
      });
    },
    [MEMORY_MCP_TOOL_NAMES.PAIR_SET_MAX_CONCURRENCY]: async (input) => {
      const context = await pairCallerContext();
      if (context.status === 'error') return context.result;
      const args = pickAllowedMcpArgs(input, ['maxConcurrency']);
      const maxConcurrency = numberArg(args, 'maxConcurrency');
      if (!maxConcurrency || !Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 100) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'maxConcurrency must be an integer from 1 to 100');
      }
      getTaskPairStore().setMaxConcurrency(caller.sessionName!, maxConcurrency);
      await taskPairAutomation.runQueue(context.project, caller.sessionName!);
      const effectiveMaxConcurrency = resolveTaskPairMaxConcurrency(caller.sessionName!);
      return { status: 'ok', requestedMaxConcurrency: maxConcurrency, maxConcurrency: effectiveMaxConcurrency, effectiveMaxConcurrency };
    },
    [MEMORY_MCP_TOOL_NAMES.PAIR_GET_MAX_CONCURRENCY]: async () => {
      const context = await pairCallerContext();
      if (context.status === 'error') return context.result;
      return { status: 'ok', maxConcurrency: getTaskPairStore().getMaxConcurrency(caller.sessionName!) };
    },
    [MEMORY_MCP_TOOL_NAMES.PAIR_WORKSPACE_GC]: async (input) => {
      const context = await pairCallerContext();
      if (context.status === 'error') return context.result;
      if (!caller.sessionName || projectBrainSession(context.project) !== caller.sessionName) {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'pair_workspace_gc requires the authoritative project Brain');
      }
      const args = pickAllowedMcpArgs(input, ['dryRun', 'minAgeHours', 'limit']);
      const dryRun = args.dryRun === undefined ? true : args.dryRun === true;
      const minAgeHours = typeof args.minAgeHours === 'number' && Number.isFinite(args.minAgeHours) && args.minAgeHours > 0 ? args.minAgeHours : 0;
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.min(200, Math.max(1, Math.floor(args.limit))) : undefined;
      const entries = await taskPairService.gcWorkspaces(context.project, caller.sessionName, {
        dryRun, minAgeMs: minAgeHours * 60 * 60_000, ...(limit !== undefined ? { limit } : {}),
      });
      return { status: 'ok', dryRun, entries };
    },
    [MEMORY_MCP_TOOL_NAMES.SESSION_TEXT_HISTORY]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['kind', 'limit', 'sessionId']);
      if (input && typeof input === 'object' && Object.keys(input).some((key) => key !== 'limit' && key !== 'kind' && key !== 'sessionId')) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'session_history accepts only kind/limit/sessionId');
      if (!caller.sessionName) return error(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'bound caller session is unavailable');
      const sessions = await sendSessions();
      if (!sessions.some((candidate) => candidate.name === caller.sessionName)) return error(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'bound caller session is unavailable');
      if (args.sessionId !== undefined && (typeof args.sessionId !== 'string' || !args.sessionId.trim())) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'sessionId must be a nonempty exact local session ID');
      const matches = resolveHistorySession(sessions, typeof args.sessionId === 'string' ? args.sessionId.trim() : caller.sessionName);
      if (matches.length !== 1) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, matches.length ? 'sessionId is ambiguous; use the canonical session name' : 'local session not found');
      const session = matches[0];
      // Owner-scope turns may read ANY session on this daemon (including other
      // projects & deck_sub_* sub-sessions); restricted share-participant turns
      // remain strictly confined to their own main-session tree.
      if (caller.isParticipantTurn && !canReadSessionHistory(caller.sessionName, session.name, sessions)) {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'session history is restricted to the same main-session tree');
      }
      const limit = args.limit ?? SESSION_TEXT_HISTORY_DEFAULT_LIMIT;
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > SESSION_TEXT_HISTORY_MAX_LIMIT) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `limit must be 1..${SESSION_TEXT_HISTORY_MAX_LIMIT}`);
      const kind = args.kind ?? SESSION_HISTORY_KINDS[0];
      if (!(SESSION_HISTORY_KINDS as readonly unknown[]).includes(kind)) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `kind must be ${SESSION_HISTORY_KINDS.join(', ')}`);
      try {
        if (kind === 'summary') {
          const gate = memorySurfaceGate(deps, { items: [] });
          if (gate) return gate;
          // History follows the session's persisted namespace, not project
          // recall's user_private -> personal scope reclassification.
          const items = await readSessionSummaries(session.name, session.contextNamespace ?? caller.namespace, limit, false);
          return { status: 'ok', kind, requested: limit, count: items.length, items };
        }
        if (kind === 'tool') {
          const events = await readSessionToolEvents(session.name, limit);
          return { status: 'ok', kind, requested: limit, count: events.length, events };
        }
        const messages = await readSessionTextMessages(session.name, limit, undefined, false);
        return { status: 'ok', kind, requested: limit, count: messages.length, messages };
      } catch { return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'session history is temporarily unavailable; retry, do not infer empty history'); }
    },
    [MEMORY_MCP_TOOL_NAMES.SESSION_RUNTIME_IDENTITY_GET]: async (input) => {
      if (input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input as Record<string, unknown>).length > 0) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'session_runtime_identity_get takes no arguments');
      if (!caller.sessionName) return error(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'bound caller session is unavailable');
      const sessions = await sendSessions();
      const session = sessions.find((candidate) => candidate.name === caller.sessionName);
      if (!session || !session.sessionInstanceId || !session.runtimeEpoch) return error(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'live caller runtime identity is unavailable');
      const effectiveModel = resolveEffectiveSessionModel(session);
      const normalizedModelId = resolvePeerAuditNormalizedModelId(session);
      const modelSource = session.activeModel ? 'active_model'
        : session.requestedModel ? 'requested_model'
          : session.modelDisplay ? 'model_display'
            : session.qwenModel ? 'qwen_model' : 'unknown';
      return {
        status: 'ok',
        identity: {
          sessionName: session.name,
          sessionInstanceId: session.sessionInstanceId,
          runtimeEpoch: session.runtimeEpoch,
          agentType: session.agentType,
          runtimeType: session.runtimeType ?? getSessionRuntimeType(session.agentType),
          providerId: session.providerId ?? null,
          providerFamily: resolvePeerAuditProviderFamily(session),
          normalizedModelId: normalizedModelId === 'unknown' ? null : normalizedModelId,
          effectiveModelId: effectiveModel ?? null,
          activeModel: session.activeModel ?? null,
          requestedModel: session.requestedModel ?? null,
          modelDisplay: session.modelDisplay ?? null,
          qwenModel: session.qwenModel ?? null,
          modelMetadataState: effectiveModel ? 'known' : 'unknown',
          modelMetadataSource: modelSource,
          modelMetadataConfidence: session.activeModel ? 'daemon_observed' : effectiveModel ? 'configured' : 'none',
          ...(effectiveModel ? {} : { unknownReason: 'no_daemon_model_metadata' }),
          daemonVersion: DAEMON_VERSION,
          daemonBuildRevision: process.env.IMCODES_BUILD_REVISION ?? process.env.GIT_COMMIT ?? null,
          state: session.state,
          replyCapable: isDelegationReplyCapableAgentType(session.agentType),
          discoverable: isDiscoverableInterAgentSession(session),
          projectName: resolveEffectiveProjectName(session, sessions) ?? null,
        },
      };
    },
    [MEMORY_MCP_TOOL_NAMES.SEND_MESSAGE]: handleSendMessage,
    [MEMORY_MCP_TOOL_NAMES.SEND_IM_MESSAGE]: handleSendMessage,
    [MEMORY_MCP_TOOL_NAMES.ASK_USER]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['questions', 'advisoryCouncil']);
      const parsed = parseMcpAskUserInput(args);
      if (!parsed.ok) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, parsed.error);
      }
      return {
        status: 'ok',
        surfaced: true,
        questionCount: parsed.questions.length,
        nextStep: 'Interactive question card surfaced to user. End your turn now without repeating options in prose and wait for the user answer.',
      };
    },
    [MEMORY_MCP_TOOL_NAMES.DESTROY_EXECUTION_CLONE]: async (input) => {
      const sessions = await sendSessions();
      const args = pickAllowedMcpArgs(input, ['target', 'idempotencyKey']);
      return dispatchDestroyExecutionClone(caller, {
        target: stringArg(args, 'target'),
        idempotencyKey: stringArg(args, 'idempotencyKey'),
      }, sendDepsWithSessions(sessions, {
        isDispatchEnabled: () => deps.sendDeps?.isDispatchEnabled?.() ?? true,
      })) as unknown as Promise<ToolResult>;
    },

    [MEMORY_MCP_TOOL_NAMES.SUPERVISION_TASK_START]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['taskId', 'topLevelTaskId', 'classification', 'role', 'objective', 'acceptance', 'scopeFiles', 'idempotencyKey']);
      const identity = await supervisionTaskIdentity();
      if (!identity) return error(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'supervision task caller identity is unavailable');
      const registry = getSupervisionTaskRegistry();
      const projectName = caller.projectName?.trim();
      if (!projectName) return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'supervision task caller project is unavailable');
      const sessions = await sendSessions();
      const authoritativeBrain = resolveAuthoritativeBrainIdentity(projectName, sessions);
      const callerIsAuthoritativeBrain = Boolean(authoritativeBrain
        && supervisionIdentityMatches(authoritativeBrain, identity));
      const requestedTaskId = stringArg(args, 'taskId')?.trim();
      const existing = requestedTaskId ? registry.get(requestedTaskId) : undefined;
      if (!existing && callerIsAuthoritativeBrain && isPairsEngineProject(projectName)) {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, TASK_PAIR_CREATE_REQUIRED_MESSAGE);
      }
      // taskId is a reference, never a create hint. Missing, cross-project and
      // non-participant tasks share one refusal so this tool cannot probe the
      // registry or silently mint a replacement task.
      if (requestedTaskId && (
        !existing
        || existing.projectName !== projectName
        || (!callerIsAuthoritativeBrain
          && !supervisionCallerParticipates(existing, identity, projectName))
      )) {
        return error(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'task is not visible to this caller');
      }
      const requestedRole = typeof args.role === 'string' ? args.role : 'implementer';
      if (callerIsAuthoritativeBrain && (requestedRole === 'implementer' || requestedRole === 'auditor')) {
        return error(
          MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
          `a project Brain cannot be an implementer or auditor; cannot assign ${requestedRole} work to itself; create the pair with pair_create and assign a non-self IM.codes sub-session`,
        );
      }
      const classification = typeof args.classification === 'string'
        ? args.classification as never
        : 'integration_slice';
      const taskAuditPolicy = isAuditableSupervisionTaskClassification(classification)
        ? supervisionTaskAuditPolicyFromSnapshot(
            resolveProjectAuthoritativeSupervisionSnapshot(projectName, sessions),
          )
        : undefined;
      const task = existing
        ? { ok: true as const, value: existing, replay: true as const }
        : registry.createOrGet({
            projectName,
            topLevelTaskId: stringArg(args, 'topLevelTaskId'),
            classification,
            objective: stringArg(args, 'objective'),
            acceptance: stringArrayArg(args, 'acceptance'),
            ...(taskAuditPolicy ? { auditPolicy: taskAuditPolicy } : {}),
            idempotencyKey: stringArg(args, 'idempotencyKey'),
          });
      if (!task.ok) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `task_start rejected: ${task.reason}`);
      if (!existing && authoritativeBrain && requestedRole !== 'coordinator') {
        // A task minted without ever routing through Brain's own dispatch flow
        // (a sub-session self-registering directly via task_start) must still
        // leave the project's own Brain able to coordinate it -- open_audit,
        // recover, and integration all require a durable coordinator
        // assignment. A Brain unable to act on a task in its own project is
        // never acceptable, independent of whether automatic routing
        // (supervisionMode) is enabled. Best-effort: this must never fail the
        // caller's own registration, and is idempotent per task so a retried
        // task_start never mints a second coordinator assignment.
        registry.createAssignment({
          taskId: task.value.taskId,
          role: 'coordinator' as never,
          identity: authoritativeBrain,
          scopeFiles: [],
          idempotencyKey: `auto-coordinator:${task.value.taskId}`,
        });
      }
      if (existing && callerIsAuthoritativeBrain && requestedRole === 'coordinator') {
        const coordinators = existing.assignments.filter((assignment) => assignment.role === 'coordinator');
        if (coordinators.length === 1) {
          const coordinator = coordinators[0]!;
          const alreadyCurrent = supervisionIdentityMatches(coordinator.identity, identity);
          if (!alreadyCurrent) {
            const rebound = registry.rebindAuditAssignment({
              taskId: existing.taskId,
              assignmentId: coordinator.assignmentId,
              identity,
              callerProjectName: projectName,
              reason: 'authoritative Brain manual coordinator takeover',
              authoritativeBrainOverride: true,
            });
            if (!rebound.ok) {
              return error(
                MCP_ERROR_REASONS.VALIDATION_FAILED,
                await withProjectBrainResetGuidance(
                  existing, identity, `coordinator rebind rejected: ${rebound.reason}`,
                  { assignmentId: coordinator.assignmentId, toRevision: coordinator.auditRevision || existing.currentRevision },
                ),
              );
            }
          }
          return {
            status: 'ok', taskId: task.value.taskId,
            assignmentId: coordinator.assignmentId, idempotentReplay: alreadyCurrent,
          };
        }
      }
      if (existing && requestedRole === 'implementer') {
        const active = existing.assignments.filter((assignment) => (
          assignment.role === 'implementer'
          && !['cancelled', 'blocked', 'ready_for_audit', 'ready_for_integration', 'committed', 'pushed', 'finalized']
            .includes(assignment.status)
        ));
        if (active.length > 0) {
          const same = active.length === 1
            && active[0]!.identity.sessionName === identity.sessionName
            && active[0]!.identity.sessionInstanceId === identity.sessionInstanceId
            && active[0]!.identity.runtimeEpoch === identity.runtimeEpoch
            && active[0]!.identity.agentType === identity.agentType
            && active[0]!.identity.providerFamily === identity.providerFamily;
          return same
            ? {
                status: 'ok', taskId: task.value.taskId,
                assignmentId: active[0]!.assignmentId, idempotentReplay: true,
              }
            : error(
                MCP_ERROR_REASONS.VALIDATION_FAILED,
                'existing task continuation must use send_message deliveryMode=append; task_start cannot mint another implementer assignment',
              );
        }
      }
      const assignment = registry.createAssignment({
        taskId: task.value.taskId,
        role: requestedRole as never,
        identity,
        scopeFiles: stringArrayArg(args, 'scopeFiles'),
        idempotencyKey: stringArg(args, 'idempotencyKey'),
      });
      if (!assignment.ok) return error(
        MCP_ERROR_REASONS.VALIDATION_FAILED,
        await withProjectBrainResetGuidance(
          existing, identity, `assignment rejected: ${assignment.reason}`,
          { toRevision: existing?.currentRevision },
        ),
      );
      return { status: 'ok', taskId: task.value.taskId, assignmentId: assignment.value.assignmentId, idempotentReplay: task.replay === true || assignment.replay === true };
    },
    [MEMORY_MCP_TOOL_NAMES.SUPERVISION_TASK_UPDATE]: async (input) => {
      // Intent-only compatibility shim: the caller supplies metadata, never a
      // lifecycle destination. The daemon derives the status from the intent.
      const mapped = mapLegacySupervisionUpdate(input);
      if (!mapped.ok) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, mapped.detail);
      const identity = await supervisionTaskIdentity();
      if (!identity) return error(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'supervision task caller identity is unavailable');
      const registry = getSupervisionTaskRegistry();
      const existing = registry.getAssignment(mapped.assignmentId);
      if (!existing) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'task_update rejected: not_found');
      const existingTask = registry.get(existing.taskId);
      const updateFailure = async (detail: string): Promise<ToolResult> => error(
        MCP_ERROR_REASONS.VALIDATION_FAILED,
        await withProjectBrainResetGuidance(existingTask, identity, detail, {
          assignmentId: mapped.assignmentId,
          toRevision: mapped.metadata.auditRevision || mapped.metadata.revision
            || existing.auditRevision || existingTask?.currentRevision,
        }),
      );
      const outcome = resolveSupervisionIntent({
        request: { intent: mapped.intent, taskId: existing.taskId, assignmentId: mapped.assignmentId },
        currentStatus: existing.status,
      });
      if (!outcome.ok) return updateFailure(`task_update rejected: ${outcome.refusal}`);
      const updated = registry.updateAssignment({
        assignmentId: mapped.assignmentId, identity,
        status: (outcome.toStatus ?? existing.status) as never,
        revision: mapped.metadata.revision,
        auditAttemptId: mapped.metadata.auditAttemptId,
        auditRevision: mapped.metadata.auditRevision,
        verdict: mapped.metadata.verdict,
        blocker: mapped.metadata.blocker,
        externalRunId: mapped.metadata.externalRunId,
        externalHeadSha: mapped.metadata.externalHeadSha,
        externalTaskId: mapped.metadata.externalTaskId,
      });
      return updated.ok ? { status: 'ok', item: updated.value } : updateFailure(`task_update rejected: ${updated.reason}`);
    },
    [MEMORY_MCP_TOOL_NAMES.SUPERVISION_TASK_FINISH]: async (input) => {
      // Legacy assignment-only finish remains compatible; it can never close
      // a whole integration task from evidence prose.
      const mapped = mapLegacySupervisionFinish(input);
      if (!mapped.ok) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, mapped.detail);
      const identity = await supervisionTaskIdentity();
      if (!identity) return error(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'supervision task caller identity is unavailable');
      const registry = getSupervisionTaskRegistry();
      const existing = registry.getAssignment(mapped.assignmentId);
      if (!existing) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'task_finish rejected: not_found');
      const existingTask = registry.get(existing.taskId);
      const finishFailure = async (detail: string): Promise<ToolResult> => error(
        MCP_ERROR_REASONS.VALIDATION_FAILED,
        await withProjectBrainResetGuidance(existingTask, identity, detail, {
          assignmentId: mapped.assignmentId,
          toRevision: mapped.metadata.revision || existing.auditRevision || existingTask?.currentRevision,
        }),
      );
      // Caller revision authority is mandatory for every legacy finish shape,
      // including cancelled completion evidence; it is never inferred.
      const expectedRevision = typeof mapped.metadata.revision === 'string' ? mapped.metadata.revision.trim() : '';
      if (!expectedRevision) {
        return finishFailure('task_finish rejected: expected_revision_required');
      }
      if (existing.status === 'cancelled' && existing.role !== 'auditor' && existing.role !== 'coordinator') {
        const inspected = await inspectSupervisionAssignmentWorktree({
          sessionName: existing.identity.sessionName,
          assignmentId: existing.assignmentId,
          // Without the task's base, `files` only ever reflects uncommitted
          // working-tree state -- empty for a properly-committed change.
          baseRevision: registry.getTaskRecord(existing.taskId)?.baseRevision,
        });
        if (!inspected.ok || inspected.snapshot.files.length === 0) {
          return finishFailure(`task_finish rejected: ${inspected.ok
            ? 'manifest_mismatch'
            : inspected.detail ? `${inspected.reason}:${inspected.detail}` : inspected.reason}`);
        }
        const evidence = registry.recordCancelledCompletionEvidence({
          taskId: existing.taskId,
          assignmentId: existing.assignmentId,
          identity,
          revision: expectedRevision,
          worktreeSnapshot: inspected.snapshot,
          evidence: mapped.metadata.evidence,
        });
        return evidence.ok
          ? { status: 'ok', item: evidence.value }
          : await finishFailure(`task_finish rejected: ${evidence.reason}`);
      }
      const updated = registry.finishAssignment({
        assignmentId: mapped.assignmentId,
        identity,
        expectedRevision,
        evidence: mapped.metadata.evidence,
      });
      if (!updated.ok) return finishFailure(`task_finish rejected: ${updated.reason}`);
      // Same event, same single wire as the intent path: a legacy
      // assignment-only finish must not need a Brain call or the next poll to
      // carry the aggregate to its next automatic step.
      await advanceSupervisionTaskAfterFinish(existing.taskId, deps.dispatchReadyAudit);
      return { status: 'ok', item: updated.value };
    },
    [MEMORY_MCP_TOOL_NAMES.SUPERVISION_INTEGRATION_PREFLIGHT]: async (input) => {
      const parsed = integrationPreflightSchema.safeParse(input);
      if (!parsed.success) {
        return integrationRefusal('integration_preflight', zodIntegrationRefusals(parsed.error));
      }
      const pushRef = parseSupervisionIntegrationRemoteRef(parsed.data.pushRemoteRef);
      if (!pushRef.ok) {
        return integrationRefusal('integration_preflight', [{
          code: 'invalid_format', field: 'pushRemoteRef', expected: pushRef.expected, actual: parsed.data.pushRemoteRef,
        }]);
      }
      const identity = await supervisionTaskIdentity();
      if (!identity) return error(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'supervision task caller identity is unavailable');
      const registry = getSupervisionTaskRegistry();
      const owner = registry.getAssignment(parsed.data.assignmentId);
      const task = owner ? registry.getTaskRecord(owner.taskId) : undefined;
      if (!owner || !task?.integrationBundle) {
        return integrationRefusal('integration_preflight', [{
          code: 'bundle_mismatch', field: 'bundle',
          expected: 'existing assignment with immutable integration bundle',
          actual: owner ? 'missing bundle' : 'missing assignment',
        }]);
      }
      // Authorize the exact caller before touching the owner worktree.
      const preflightAuthority = integrationCallerAuthorityRefusals({
        owner, identity, integrationOwner: parsed.data.integrationOwner,
      });
      if (preflightAuthority.length > 0) return integrationRefusal('integration_preflight', preflightAuthority);
      const inspected = await inspectSupervisionAssignmentWorktree({
        sessionName: owner.identity.sessionName,
        assignmentId: owner.assignmentId,
        // Without the task's base, `files` only ever reflects uncommitted
        // working-tree state, so a correctly-committed change would always
        // mismatch the frozen bundle below (every real entry looking
        // "missing" from an empty snapshot) rather than actually being
        // compared.
        baseRevision: task.baseRevision,
      });
      if (!inspected.ok) {
        return integrationRefusal('integration_preflight', [{
          code: 'bundle_mismatch', field: 'bundle', expected: 'available safe worktree',
          actual: inspected.detail ? `${inspected.reason}:${inspected.detail}` : inspected.reason,
        }]);
      }
      const ownerWorktreePath = resolveSupervisionAssignmentWorktree({
        sessionName: owner.identity.sessionName,
        assignmentId: owner.assignmentId,
      });
      let mismatch: {
        path: string;
        expected: string;
        actual: string;
      } | undefined;
      for (const file of task.integrationBundle.files) {
        const compared = compareSupervisionIntegrationBundleFile({
          bundle: task.integrationBundle,
          worktreePath: ownerWorktreePath,
          file,
        });
        if (!compared.ok) {
          mismatch = {
            path: file.path,
            expected: `bundle:${compared.reason}`,
            actual: 'worktree:unavailable',
          };
          break;
        }
        if (!compared.matches) {
          mismatch = { path: file.path, expected: compared.expected, actual: compared.actual };
          break;
        }
      }
      if (inspected.snapshot.headSha !== task.integrationBundle.headSha || mismatch) {
        return integrationRefusal('integration_preflight', [{
          code: 'bundle_mismatch', field: 'bundle',
          expected: mismatch
            ? `${task.integrationBundle.headSha}:${mismatch.path}:${mismatch.expected}`
            : `${task.integrationBundle.headSha}:exact manifest`,
          actual: mismatch
            ? `${inspected.snapshot.headSha}:${mismatch.path}:${mismatch.actual}`
            : `${inspected.snapshot.headSha}:head mismatch`,
        }]);
      }
      const authoritativeManifest = task.integrationBundle.files.flatMap((file) => (
        file.deleted === true || !file.sha256 ? [] : [{ path: file.path, sha256: file.sha256 }]
      ));
      const attribution = resolveIntegrationCallerProvenance({
        rawInput: input,
        ownedFiles: parsed.data.ownedFiles,
        authoritativeManifest,
      });
      if (attribution.refusals.length > 0) {
        return integrationRefusal('integration_preflight', attribution.refusals);
      }
      const authoritativeEvidence = {
        ...parsed.data,
        ownedFiles: attribution.ownedFiles,
        integrationManifest: attribution.integrationManifest,
        stagedPaths: inspected.snapshot.stagedPaths,
        conflictedPaths: inspected.snapshot.conflictedPaths,
        untrackedOtherOwnerPaths: parsed.data.untrackedOtherOwnerPaths ?? [],
      };
      const preflight = registry.preflightIntegration({
        assignmentId: owner.assignmentId,
        identity,
        evidence: authoritativeEvidence,
        inspectedHeadSha: inspected.snapshot.headSha,
        expectedPushRemoteRef: parsed.data.pushRemoteRef,
      });
      return preflight.ok
        ? {
          status: 'ok',
          preflightToken: preflight.value.preflightToken,
          ownerPreparation: preflight.value.ownerPreparation,
          authority: {
            taskId: task.taskId,
            assignmentId: owner.assignmentId,
            revision: parsed.data.revision,
            auditAttemptId: parsed.data.auditAttemptId,
            bundleManifestSha256: task.integrationBundle.manifestSha256,
            bundleHeadSha: task.integrationBundle.headSha,
          },
        }
        : integrationRefusal('integration_preflight', preflight.refusals);
    },
    [MEMORY_MCP_TOOL_NAMES.SUPERVISION_INTEGRATION_FINALIZE]: async (input) => {
      const parsed = integrationFinalizationSchema.safeParse(input);
      if (!parsed.success) {
        return integrationRefusal('integration_finalize', zodIntegrationRefusals(parsed.error));
      }
      // Pure field-level validation first (no registry, worktree or Git): an
      // option-shaped pushRemoteRef or a CI status missing its exact run fields
      // is refused naming each field, before any authority or side effect.
      const structural = validateSupervisionIntegrationEvidence({
        operation: 'finalize',
        evidence: {
          ...parsed.data,
          ownedFiles: parsed.data.ownedFiles ?? [],
          integrationManifest: parsed.data.integrationManifest ?? [],
          stagedPaths: parsed.data.stagedPaths ?? [],
          conflictedPaths: parsed.data.conflictedPaths ?? [],
          untrackedOtherOwnerPaths: parsed.data.untrackedOtherOwnerPaths ?? [],
        },
      });
      if (!structural.ok) return integrationRefusal('integration_finalize', structural.refusals);
      if (parsed.data.pushResult === 'pushed' && !parsed.data.preflightToken) {
        return integrationRefusal('integration_finalize', [{
          code: 'missing_field', field: 'preflightToken',
          expected: 'pre-Git authority token unless pushResult=already_present',
        }]);
      }
      const identity = await supervisionTaskIdentity();
      if (!identity) return error(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'supervision task caller identity is unavailable');
      const registry = getSupervisionTaskRegistry();
      const owner = registry.getAssignment(parsed.data.assignmentId);
      const task = owner ? registry.getTaskRecord(owner.taskId) : undefined;
      if (!owner || !task?.integrationBundle) {
        return integrationRefusal('integration_finalize', [{
          code: owner ? 'bundle_mismatch' : 'identity_mismatch',
          field: owner ? 'bundle' : 'assignmentId',
          expected: owner ? 'existing immutable integration bundle' : 'existing integration owner',
          actual: owner ? 'missing bundle' : parsed.data.assignmentId,
        }]);
      }
      // Authorize the exact caller/owner BEFORE any Git subprocess (commit
      // verification, worktree inspection, remote fetch).
      const finalizeAuthority = integrationCallerAuthorityRefusals({
        owner, identity, integrationOwner: parsed.data.integrationOwner,
      });
      if (finalizeAuthority.length > 0) return integrationRefusal('integration_finalize', finalizeAuthority);
      const authoritativeManifest = task.integrationBundle.files.flatMap((file) => (
        file.deleted === true || !file.sha256 ? [] : [{ path: file.path, sha256: file.sha256 }]
      ));
      const attribution = resolveIntegrationCallerProvenance({
        rawInput: input,
        ownedFiles: parsed.data.ownedFiles,
        authoritativeManifest,
      });
      if (attribution.refusals.length > 0) {
        return integrationRefusal('integration_finalize', attribution.refusals);
      }
      // An exact replay is decided solely from the committed durable ledger.
      // Do not make it depend on a worktree or remote that may legitimately be
      // gone after terminal cleanup; the registry still rechecks caller,
      // token, and the complete finalization fingerprint.
      if (task.status === 'finalized' && task.finalization) {
        const replayed = registry.finalizeIntegration({
          ...parsed.data,
          ownedFiles: attribution.ownedFiles,
          integrationManifest: attribution.integrationManifest,
          stagedPaths: parsed.data.stagedPaths ?? [],
          conflictedPaths: parsed.data.conflictedPaths ?? [],
          untrackedOtherOwnerPaths: parsed.data.untrackedOtherOwnerPaths ?? [],
          inspectedHeadSha: task.integrationBundle.headSha,
          identity,
        });
        return replayed.ok
          ? { status: 'ok', item: replayed.value, idempotentReplay: replayed.replay === true }
          : replayed.reason === 'integration_refused'
            ? integrationRefusal('integration_finalize', replayed.refusals)
            : integrationRegistryRefusal('integration_finalize', replayed.reason);
      }
      let inspected: Awaited<ReturnType<typeof inspectSupervisionAssignmentWorktree>> | undefined;
      let mergedWithNewerBase: readonly { path: string; parentSha: string }[] | undefined;
      if (task.integrationBundle) {
        const verified = verifySupervisionIntegrationCommit({
          bundle: task.integrationBundle,
          worktreePath: resolveSupervisionAssignmentWorktree({
            sessionName: owner!.identity.sessionName,
            assignmentId: owner!.assignmentId,
          }),
          commitSha: parsed.data.commitSha,
        });
        if (!verified.ok) {
          return integrationRefusal('integration_finalize', [{
            code: 'bundle_mismatch', field: 'bundle', expected: 'exact immutable bundle commit',
            actual: `${verified.reason}${verified.path ? `:${verified.path}` : ''}`,
          }]);
        }
        mergedWithNewerBase = verified.mergedWithNewerBase;
        inspected = await inspectSupervisionAssignmentWorktree({
          sessionName: owner!.identity.sessionName,
          assignmentId: owner!.assignmentId,
          baseRevision: task.baseRevision,
        });
        if (!inspected.ok) {
          return integrationRefusal('integration_finalize', [{
            code: 'remote_drift', field: 'remoteCommit',
            expected: `${parsed.data.pushRemoteRef}@${parsed.data.commitSha}`,
            actual: inspected.detail ? `${inspected.reason}:${inspected.detail}` : inspected.reason,
          }]);
        }
      }
      const remoteObservation: SupervisionIntegrationRemoteObservation = owner && inspected?.ok
        ? await observeSupervisionIntegrationRemote({
          worktreePath: resolveSupervisionAssignmentWorktree({
            sessionName: owner.identity.sessionName,
            assignmentId: owner.assignmentId,
          }),
          requestedRef: parsed.data.pushRemoteRef,
          requestedCommitSha: parsed.data.commitSha,
          exec: deps.integrationGitExec,
        })
        : { status: 'unavailable', stage: 'not_observed', cause: 'git_error' };
      // Never authorize finalization from a possibly stale local
      // remote-tracking ref. The bounded fetch above is the provenance
      // observation; an operational failure is observation_unavailable (fail
      // closed, retryable), and only an actual observation can prove drift.
      const explicitRemote = remoteObservation.status === 'observed' ? remoteObservation : undefined;
      const observedRemoteCommitSha = explicitRemote?.commitSha ?? undefined;
      const observedRemoteRef = explicitRemote?.ref;
      const finalized = registry.finalizeIntegration({
        ...parsed.data,
        // Preserve normalized caller provenance. It is recorded but never
        // supplies bundle or edit authority.
        ownedFiles: attribution.ownedFiles,
        integrationManifest: attribution.integrationManifest,
        stagedPaths: inspected?.ok ? inspected.snapshot.stagedPaths : parsed.data.stagedPaths ?? [],
        conflictedPaths: inspected?.ok ? inspected.snapshot.conflictedPaths : parsed.data.conflictedPaths ?? [],
        untrackedOtherOwnerPaths: parsed.data.untrackedOtherOwnerPaths ?? [],
        mergedWithNewerBase,
        inspectedHeadSha: task?.integrationBundle?.headSha,
        observedRemoteRef,
        observedRemoteCommitSha,
        observedPushMatchesRequestedRemote: Boolean(
          observedRemoteCommitSha === parsed.data.commitSha
          && equivalentIntegrationRemoteRef(observedRemoteRef, parsed.data.pushRemoteRef)
        ),
        observedPushContainsRequestedCommit: Boolean(
          explicitRemote?.containsRequestedCommit
          && equivalentIntegrationRemoteRef(observedRemoteRef, parsed.data.pushRemoteRef)
        ),
        remoteObservation,
        identity,
      });
      return finalized.ok
        ? { status: 'ok', item: finalized.value, idempotentReplay: finalized.replay === true }
        : finalized.reason === 'integration_refused'
          ? integrationRefusal('integration_finalize', finalized.refusals)
          : integrationRegistryRefusal('integration_finalize', finalized.reason);
    },
    [MEMORY_MCP_TOOL_NAMES.SUPERVISION_TASK_FILE_EVENT]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['assignmentId', 'filePath', 'operation', 'beforeHash', 'afterHash', 'tool', 'source', 'idempotencyKey']);
      const identity = await supervisionTaskIdentity();
      if (!identity) return error(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'supervision task caller identity is unavailable');
      const assignmentId = stringArg(args, 'assignmentId');
      const path = stringArg(args, 'filePath');
      const operation = stringArg(args, 'operation');
      if (!assignmentId || !path || !operation) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'assignmentId, filePath and operation are required');
      // A controlled file event from the recipient of a delegated implementer
      // assignment is execution evidence: start it first, fail closed if it
      // cannot start (an unstartable assignment must not accumulate work).
      const bound = getSupervisionTaskRegistry().getAssignment(assignmentId);
      if (bound?.role === 'implementer' && bound.status === 'delegated' && bound.identity.sessionName === identity.sessionName) {
        const sessions = await sendSessions();
        const record = sessions.find((session) => session.name === identity.sessionName);
        const projectName = record ? resolveEffectiveProjectName(record, sessions) : undefined;
        if (projectName) {
          const started = autoStartAssignmentFromAck({
            taskId: bound.taskId,
            assignmentId,
            projectName,
            callerIdentity: identity,
            evidence: SUPERVISION_ASSIGNMENT_START_EVIDENCE.FILE_EVENT,
            evidenceEventId: `supervision_task_file_event:${operation}:${path}`,
          });
          if (started.status === 'refused' || started.status === 'held') {
            const refused = describeAssignmentStartRefusal(
              started.status === 'refused' ? started.refusal : SUPERVISION_ASSIGNMENT_START_HELD,
            );
            return error(refused.reason, refused.detail);
          }
        }
      }
      const recorded = getSupervisionTaskRegistry().recordFileEvent({ assignmentId, path, operation: operation as never, identity, beforeHash: stringArg(args, 'beforeHash'), afterHash: stringArg(args, 'afterHash'), tool: stringArg(args, 'tool'), source: stringArg(args, 'source'), idempotencyKey: stringArg(args, 'idempotencyKey') });
      return recorded.ok ? { status: 'ok', item: recorded.value } : error(MCP_ERROR_REASONS.VALIDATION_FAILED, `task_file_event rejected: ${recorded.reason}`);
    },
    [MEMORY_MCP_TOOL_NAMES.SEND_STOP]: async (input) => {
      const sessions = await sendSessions();
      const args = pickAllowedMcpArgs(input, ['target', 'broadcast', 'idempotencyKey']);
      return dispatchSendStop(caller, {
        target: stringArg(args, 'target'),
        broadcast: boolArg(args, 'broadcast'),
        idempotencyKey: stringArg(args, 'idempotencyKey'),
      }, sendDepsWithSessions(sessions, {
        isDispatchEnabled: () => deps.sendDeps?.isDispatchEnabled?.() ?? true,
        exactTargetOnly: true,
      })) as unknown as Promise<ToolResult>;
    },
    [MEMORY_MCP_TOOL_NAMES.CRON_CREATE_SELF]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['cronExpr', 'shortIntervalReason', 'message', 'name', 'timezone', 'expiresAt', 'completionPolicy', 'onlyWhenIdle', 'preCheck']);
      const cronExpr = stringArg(args, 'cronExpr');
      const shortIntervalReason = stringArg(args, 'shortIntervalReason');
      const message = stringArg(args, 'message');
      if (!cronExpr) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'cronExpr is required');
      if (!message) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'message is required');
      const expiresAt = parseExpiresAt(args.expiresAt);
      if (Number.isNaN(expiresAt)) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'expiresAt must be a timestamp or ISO string');
      const completionPolicy = cronCompletionPolicyArg(args.completionPolicy);
      if (completionPolicy === 'invalid') return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'completionPolicy must be recurring or until_complete');
      const effectiveCompletionPolicy = completionPolicy ?? CRON_COMPLETION_POLICY.RECURRING;
      const onlyWhenIdle = boolArg(args, 'onlyWhenIdle');
      if (args.onlyWhenIdle !== undefined && onlyWhenIdle === undefined) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'onlyWhenIdle must be a boolean');
      }
      const timezone = stringArg(args, 'timezone');
      const scheduleError = validateAgentCronScheduleInput({ cronExpr, timezone, shortIntervalReason });
      if (scheduleError) return scheduleError;
      const binding = resolveCronSelfBinding(caller, deps, MEMORY_MCP_TOOL_NAMES.CRON_CREATE_SELF);
      if (!isCronSelfBinding(binding)) return binding;
      let preCheck: CronScriptPreCheck | undefined;
      if (args.preCheck !== undefined) {
        if (binding.scopedCaller.isParticipantTurn) {
          return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'preCheck is only allowed for host owner sessions');
        }
        const validated = validateCronScriptPreCheck(args.preCheck);
        if (!validated.ok) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, validated.error);
        preCheck = validated.value;
      }
      const cronOptions = cronOptionsForCaller(binding.scopedCaller, deps);
      if ('status' in cronOptions) return cronOptions;
      const result = await createSelfCron({
        name: stringArg(args, 'name') ?? defaultSelfCronName(message),
        cronExpr,
        ...(shortIntervalReason !== undefined ? { shortIntervalReason } : {}),
        projectName: binding.projectName,
        targetRole: binding.targetRole,
        targetSessionName: binding.targetSessionName,
        message,
        timezone,
        expiresAt,
        completionPolicy: effectiveCompletionPolicy,
        ...(onlyWhenIdle !== undefined ? { onlyWhenIdle } : { onlyWhenIdle: true }),
        ...(preCheck ? { preCheck } : {}),
      }, cronOptions);
      if (result.status !== 'ok') return result as unknown as ToolResult;
      const jobId = cronResultJobId(result);
      return {
        ...result,
        ...(jobId ? selfCronControlMetadata(jobId, effectiveCompletionPolicy) : {}),
      } as unknown as ToolResult;
    },
    [MEMORY_MCP_TOOL_NAMES.CRON_UPDATE_SELF]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['id', 'cronExpr', 'shortIntervalReason', 'message', 'name', 'timezone', 'expiresAt', 'completionPolicy', 'onlyWhenIdle', 'force', 'preCheck']);
      const id = stringArg(args, 'id');
      if (!id) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'id is required');
      const hasUpdate = ['cronExpr', 'message', 'name', 'timezone'].some((key) => stringArg(args, key) !== undefined)
        || args.expiresAt !== undefined
        || args.completionPolicy !== undefined
        || args.onlyWhenIdle !== undefined
        || args.preCheck !== undefined;
      if (!hasUpdate) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'at least one update field is required');
      if (args.message !== undefined && !stringArg(args, 'message')) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'message must not be empty');
      }
      const expiresAt = parseExpiresAt(args.expiresAt);
      if (Number.isNaN(expiresAt)) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'expiresAt must be a timestamp or ISO string');
      const completionPolicy = cronCompletionPolicyArg(args.completionPolicy);
      if (completionPolicy === 'invalid') return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'completionPolicy must be recurring or until_complete');
      const requestedOnlyWhenIdle = boolArg(args, 'onlyWhenIdle');
      if (args.onlyWhenIdle !== undefined && requestedOnlyWhenIdle === undefined) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'onlyWhenIdle must be a boolean');
      }
      const binding = resolveCronSelfBinding(caller, deps, MEMORY_MCP_TOOL_NAMES.CRON_UPDATE_SELF);
      if (!isCronSelfBinding(binding)) return binding;
      let nextPreCheck: CronScriptPreCheck | null | undefined;
      if (args.preCheck !== undefined) {
        if (binding.scopedCaller.isParticipantTurn) {
          return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'preCheck is only allowed for host owner sessions');
        }
        if (args.preCheck === null) {
          nextPreCheck = null;
        } else {
          const validated = validateCronScriptPreCheck(args.preCheck);
          if (!validated.ok) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, validated.error);
          nextPreCheck = validated.value;
        }
      }
      const cronOptions = cronOptionsForCaller(binding.scopedCaller, deps);
      if ('status' in cronOptions) return cronOptions;
      const listed = await cronList({ projectName: binding.projectName, limit: MEMORY_MCP_CAPS.CRON_LIST_MAX_LIMIT }, cronOptions);
      if (listed.status !== 'ok') return listed as unknown as ToolResult;
      const job = cronJobsFromListBody(listed.body).find((candidate) => candidate.id === id && cronJobTargetsSelf(candidate, binding));
      if (!job) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'scheduled job is not available for the current session');
      const nextCronExpr = stringArg(args, 'cronExpr');
      const nextTimezone = stringArg(args, 'timezone');
      const shortIntervalReason = stringArg(args, 'shortIntervalReason');
      if (nextCronExpr !== undefined && nextCronExpr !== job.cronExpr) {
        const scheduleError = validateAgentCronScheduleInput({
          cronExpr: nextCronExpr,
          timezone: nextTimezone,
          shortIntervalReason,
        });
        if (scheduleError) return scheduleError;
      }
      const existingCmd = job.action?.type === 'command' ? job.action : undefined;
      let effectiveMessage = stringArg(args, 'message');
      let effectivePreCheck = nextPreCheck;
      let effectiveOnlyWhenIdle = requestedOnlyWhenIdle;
      if (requestedOnlyWhenIdle !== undefined && !existingCmd) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'onlyWhenIdle on cron_update_self requires a command cron job');
      }
      if (nextPreCheck !== undefined && effectiveMessage === undefined) {
        if (!existingCmd) {
          return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'preCheck can only be set on command cron jobs');
        }
        effectiveMessage = existingCmd.command;
      } else if (nextPreCheck === undefined && effectiveMessage !== undefined && existingCmd?.preCheck) {
        effectivePreCheck = existingCmd.preCheck;
      }
      if (requestedOnlyWhenIdle !== undefined && effectiveMessage === undefined && existingCmd) {
        effectiveMessage = existingCmd.command;
        if (effectivePreCheck === undefined && existingCmd.preCheck) {
          effectivePreCheck = existingCmd.preCheck;
        }
      }
      if (effectiveOnlyWhenIdle === undefined && effectiveMessage !== undefined && existingCmd?.onlyWhenIdle !== undefined) {
        effectiveOnlyWhenIdle = existingCmd.onlyWhenIdle;
      }
      const result = await updateSelfCron({
        id,
        projectName: binding.projectName,
        name: stringArg(args, 'name'),
        cronExpr: nextCronExpr,
        ...(shortIntervalReason !== undefined ? { shortIntervalReason } : {}),
        message: effectiveMessage,
        timezone: nextTimezone,
        expiresAt,
        completionPolicy,
        ...(effectiveOnlyWhenIdle !== undefined ? { onlyWhenIdle: effectiveOnlyWhenIdle } : {}),
        ...(effectivePreCheck !== undefined ? { preCheck: effectivePreCheck } : {}),
        force: boolArg(args, 'force') === true,
      }, cronOptions);
      if (result.status !== 'ok') return result as unknown as ToolResult;
      return {
        ...result,
        ...selfCronControlMetadata(id, completionPolicy ?? job.completionPolicy),
      } as unknown as ToolResult;
    },
    [MEMORY_MCP_TOOL_NAMES.CRON_CANCEL_SELF]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['id', 'name', 'all', 'force']);
      const id = stringArg(args, 'id');
      const name = stringArg(args, 'name');
      const all = boolArg(args, 'all') === true;
      const force = boolArg(args, 'force') === true;
      if (Number(Boolean(id)) + Number(Boolean(name)) + Number(all) !== 1) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'provide exactly one of id, name, or all=true');
      }
      const binding = resolveCronSelfBinding(caller, deps, MEMORY_MCP_TOOL_NAMES.CRON_CANCEL_SELF);
      if (!isCronSelfBinding(binding)) return binding;
      const cronOptions = cronOptionsForCaller(binding.scopedCaller, deps);
      if ('status' in cronOptions) return cronOptions;
      const listed = await cronList({ projectName: binding.projectName, limit: MEMORY_MCP_CAPS.CRON_LIST_MAX_LIMIT }, cronOptions);
      if (listed.status !== 'ok') return listed as unknown as ToolResult;
      const ownJobs = cronJobsFromListBody(listed.body).filter((job) => cronJobTargetsSelf(job, binding));
      const matches = all
        ? ownJobs
        : ownJobs.filter((job) => id ? job.id === id : job.name === name);
      if (matches.length === 0) return { status: 'ok', count: 0, deleted: [], matched: false };
      if (name && matches.length > 1) {
        return {
          ...error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'job name is ambiguous; cancel by id instead'),
          matches: matches.map((job) => ({ id: job.id, name: job.name })),
        };
      }
      const protectedRecurring = matches.filter((job) => job.completionPolicy === CRON_COMPLETION_POLICY.RECURRING);
      if (protectedRecurring.length > 0 && !force) {
        return {
          ...error(
            MCP_ERROR_REASONS.VALIDATION_FAILED,
            'recurring jobs require force=true and may be removed only after an explicit user request',
          ),
          protected: protectedRecurring.map((job) => ({ id: job.id, name: job.name })),
        };
      }
      const deleted: Array<{ id: string; name: string }> = [];
      for (const job of matches) {
        const result = await cronDelete(job.id, cronOptions, force);
        if (result.status !== 'ok') {
          return { ...result, deleted } as unknown as ToolResult;
        }
        deleted.push({ id: job.id, name: job.name });
      }
      return { status: 'ok', count: deleted.length, deleted };
    },
    [MEMORY_MCP_TOOL_NAMES.CRON_PAUSE_SELF]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['id']);
      const id = stringArg(args, 'id');
      if (!id) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'id is required');
      const binding = resolveCronSelfBinding(caller, deps, MEMORY_MCP_TOOL_NAMES.CRON_PAUSE_SELF);
      if (!isCronSelfBinding(binding)) return binding;
      const options = cronOptionsForCaller(binding.scopedCaller, deps);
      if ('status' in options) return options;
      const listed = await cronList({ projectName: binding.projectName, limit: MEMORY_MCP_CAPS.CRON_LIST_MAX_LIMIT }, options);
      if (listed.status !== 'ok') return listed as unknown as ToolResult;
      if (!cronJobsFromListBody(listed.body).some((job) => job.id === id && cronJobTargetsSelf(job, binding))) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'scheduled job is not available for the current session');
      return pauseCron(id, options) as unknown as Promise<ToolResult>;
    },
    [MEMORY_MCP_TOOL_NAMES.CRON_RESUME_SELF]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['id']);
      const id = stringArg(args, 'id');
      if (!id) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'id is required');
      const binding = resolveCronSelfBinding(caller, deps, MEMORY_MCP_TOOL_NAMES.CRON_RESUME_SELF);
      if (!isCronSelfBinding(binding)) return binding;
      const options = cronOptionsForCaller(binding.scopedCaller, deps);
      if ('status' in options) return options;
      const listed = await cronList({ projectName: binding.projectName, limit: MEMORY_MCP_CAPS.CRON_LIST_MAX_LIMIT }, options);
      if (listed.status !== 'ok') return listed as unknown as ToolResult;
      if (!cronJobsFromListBody(listed.body).some((job) => job.id === id && cronJobTargetsSelf(job, binding))) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'scheduled job is not available for the current session');
      return resumeCron(id, options) as unknown as Promise<ToolResult>;
    },
    [MEMORY_MCP_TOOL_NAMES.CRON_CREATE]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['name', 'cronExpr', 'shortIntervalReason', 'projectName', 'targetRole', 'targetSessionName', 'action', 'timezone', 'expiresAt', 'completionPolicy']);
      const expiresAt = parseExpiresAt(args.expiresAt);
      if (Number.isNaN(expiresAt)) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'expiresAt must be a timestamp or ISO string');
      const completionPolicy = cronCompletionPolicyArg(args.completionPolicy);
      if (completionPolicy === 'invalid') return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'completionPolicy must be recurring or until_complete');
      const cronExpr = stringArg(args, 'cronExpr') ?? '';
      const shortIntervalReason = stringArg(args, 'shortIntervalReason');
      const timezone = stringArg(args, 'timezone');
      if (cronExpr) {
        const scheduleError = validateAgentCronScheduleInput({ cronExpr, timezone, shortIntervalReason });
        if (scheduleError) return scheduleError;
      }
      const scopedCaller = scopedCallerForDeps(caller, deps);
      const projectName = resolveCronProjectName(caller, deps, args, MEMORY_MCP_TOOL_NAMES.CRON_CREATE);
      if (typeof projectName !== 'string') return projectName;
      const actionRecord = args.action && typeof args.action === 'object' && !Array.isArray(args.action)
        ? args.action as Record<string, unknown>
        : undefined;
      const actionType = typeof actionRecord?.type === 'string' ? actionRecord.type : undefined;
      const hasPreCheck = actionRecord?.preCheck !== undefined && actionRecord?.preCheck !== null;
      const sessions = deps.sendDeps?.listSessions ? deps.sendDeps.listSessions() : listStoredSessions();
      const target = resolveCronTargetForProject({
        projectName,
        targetRole: stringArg(args, 'targetRole'),
        hasTargetSessionName: Object.prototype.hasOwnProperty.call(args, 'targetSessionName') && args.targetSessionName !== undefined,
        targetSessionName: args.targetSessionName,
        actionType,
        hasPreCheck,
        isParticipantTurn: scopedCaller.isParticipantTurn,
        sessions,
        isCreate: true,
      });
      if (!target.ok) return error(target.reason, target.message);
      const cronOptions = cronOptionsForCaller(scopedCaller, deps);
      if ('status' in cronOptions) return cronOptions;
      return cronCreate({
        name: stringArg(args, 'name') ?? '',
        cronExpr,
        ...(shortIntervalReason !== undefined ? { shortIntervalReason } : {}),
        projectName,
        targetRole: target.targetRole,
        targetSessionName: target.targetSessionName,
        action: args.action,
        sourceSessionName: scopedCaller.sourceSessionName ?? scopedCaller.sessionName ?? undefined,
        sourceProjectName: projectName,
        sourceServerId: scopedCaller.serverId ?? undefined,
        timezone,
        expiresAt,
        completionPolicy,
      }, cronOptions) as unknown as Promise<ToolResult>;
    },
    [MEMORY_MCP_TOOL_NAMES.CRON_LIST]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['projectName', 'limit']);
      const projectName = resolveCronProjectName(caller, deps, args, MEMORY_MCP_TOOL_NAMES.CRON_LIST);
      if (typeof projectName !== 'string') return projectName;
      const cronOptions = cronOptionsForCaller(caller, deps);
      if ('status' in cronOptions) return cronOptions;
      return cronList({
        projectName,
        limit: numberArg(args, 'limit'),
      }, cronOptions) as unknown as Promise<ToolResult>;
    },
    [MEMORY_MCP_TOOL_NAMES.CRON_UPDATE]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['id', 'name', 'cronExpr', 'shortIntervalReason', 'projectName', 'targetRole', 'targetSessionName', 'action', 'timezone', 'expiresAt', 'completionPolicy', 'force']);
      const id = stringArg(args, 'id');
      if (!id) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'id is required');
      const expiresAt = parseExpiresAt(args.expiresAt);
      if (Number.isNaN(expiresAt)) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'expiresAt must be a timestamp or ISO string');
      const completionPolicy = cronCompletionPolicyArg(args.completionPolicy);
      if (completionPolicy === 'invalid') return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'completionPolicy must be recurring or until_complete');
      const cronExpr = stringArg(args, 'cronExpr');
      const shortIntervalReason = stringArg(args, 'shortIntervalReason');
      const timezone = stringArg(args, 'timezone');
      if (cronExpr !== undefined) {
        const scheduleError = validateAgentCronScheduleInput({ cronExpr, timezone, shortIntervalReason });
        if (scheduleError) return scheduleError;
      }
      const scopedCaller = scopedCallerForDeps(caller, deps);
      const projectName = resolveCronProjectName(caller, deps, args, MEMORY_MCP_TOOL_NAMES.CRON_UPDATE);
      if (typeof projectName !== 'string') return projectName;
      const cronOptions = cronOptionsForCaller(scopedCaller, deps);
      if ('status' in cronOptions) return cronOptions;
      const actionRecord = args.action && typeof args.action === 'object' && !Array.isArray(args.action)
        ? args.action as Record<string, unknown>
        : undefined;
      const actionType = typeof actionRecord?.type === 'string' ? actionRecord.type : undefined;
      const hasPreCheck = actionRecord?.preCheck !== undefined && actionRecord?.preCheck !== null;
      if (actionType === 'command' && hasPreCheck && scopedCaller.isParticipantTurn) {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'preCheck is only allowed for host owner sessions');
      }
      const hasTargetSessionName = Object.prototype.hasOwnProperty.call(args, 'targetSessionName') && args.targetSessionName !== undefined;
      const requestedTargetRole = stringArg(args, 'targetRole');
      // Always verify the target job belongs to the caller's project before mutating,
      // including field-only updates and explicit send replacements.
      const listed = await cronList({ projectName, limit: MEMORY_MCP_CAPS.CRON_LIST_MAX_LIMIT }, cronOptions);
      if (listed.status !== 'ok') return listed as unknown as ToolResult;
      const existingJob = cronJobsFromListBody(listed.body).find((candidate) => candidate.id === id);
      if (!existingJob) {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'scheduled job is not available for the current project');
      }
      const existingTarget = { targetRole: existingJob.targetRole, targetSessionName: existingJob.targetSessionName };
      const effectiveActionType = actionType ?? existingJob.action?.type;
      const sessions = deps.sendDeps?.listSessions ? deps.sendDeps.listSessions() : listStoredSessions();
      const target = resolveCronTargetForProject({
        projectName,
        targetRole: requestedTargetRole,
        hasTargetSessionName,
        targetSessionName: args.targetSessionName,
        actionType: effectiveActionType,
        hasPreCheck,
        isParticipantTurn: scopedCaller.isParticipantTurn,
        sessions,
        existingTarget,
        isCreate: false,
      });
      if (!target.ok) return error(target.reason, target.message);
      return cronUpdate({
        id,
        name: stringArg(args, 'name'),
        cronExpr,
        ...(shortIntervalReason !== undefined ? { shortIntervalReason } : {}),
        projectName,
        expectedProjectName: projectName,
        targetRole: target.targetRole,
        targetSessionName: target.targetSessionName,
        action: args.action,
        sourceSessionName: scopedCaller.sourceSessionName ?? scopedCaller.sessionName ?? undefined,
        sourceProjectName: projectName,
        sourceServerId: scopedCaller.serverId ?? undefined,
        timezone,
        expiresAt,
        completionPolicy,
        force: boolArg(args, 'force') === true,
      }, cronOptions) as unknown as Promise<ToolResult>;
    },
    [MEMORY_MCP_TOOL_NAMES.CRON_DELETE]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['id', 'force']);
      const id = stringArg(args, 'id');
      if (!id) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'id is required');
      const cronOptions = cronOptionsForCaller(caller, deps);
      if ('status' in cronOptions) return cronOptions;
      return cronDelete(id, cronOptions, boolArg(args, 'force') === true) as unknown as Promise<ToolResult>;
    },
    [MEMORY_MCP_TOOL_NAMES.CRON_PAUSE]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['id']);
      const id = stringArg(args, 'id');
      if (!id) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'id is required');
      const options = cronOptionsForCaller(caller, deps);
      if ('status' in options) return options;
      return pauseCron(id, options) as unknown as Promise<ToolResult>;
    },
    [MEMORY_MCP_TOOL_NAMES.CRON_RESUME]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['id']);
      const id = stringArg(args, 'id');
      if (!id) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'id is required');
      const options = cronOptionsForCaller(caller, deps);
      if ('status' in options) return options;
      return resumeCron(id, options) as unknown as Promise<ToolResult>;
    },
    [MEMORY_MCP_TOOL_NAMES.LIST_MACHINES]: async (input, context) => {
      if (!deps.machineDeps) return error(MCP_ERROR_REASONS.FEATURE_DISABLED, 'machine control is not available on this node');
      const args = pickAllowedMcpArgs(input, ['includeOffline']);
      const includeOffline = boolArg(args, 'includeOffline') ?? false;
      // Unbound → FEATURE_DISABLED; a real control-plane failure
      // (transport/http/malformed) → CONTROL_PLANE_UNAVAILABLE. Never a silent
      // empty "no machines" list. Kept consistent with the exec path.
      let machines: MachineSummaryForTool[];
      try {
        machines = await deps.machineDeps.listMachines({
          includeOffline,
          ...(context?.signal ? { signal: context.signal } : {}),
        });
      } catch (err) {
        const kind = (err as { kind?: string }).kind;
        const reason = kind === 'unbound' ? MCP_ERROR_REASONS.FEATURE_DISABLED : MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
        const classification = err instanceof MachineControlPlaneError ? classifyAuthorityDenial(err) : 'none';
        const message = err instanceof MachineControlPlaneError && classification !== 'none'
          ? formatTurnAuthorityInvalidationMessage(err.message, { classification })
          : err instanceof Error ? err.message : 'machine control plane unavailable';
        return error(reason, message);
      }
      const parsedMachines = machineListDependencyResultSchema.safeParse(machines);
      if (!parsedMachines.success) {
        return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'machine control plane returned a malformed machine list');
      }
      const success: MachineListToolSuccess = { status: 'ok', machines: parsedMachines.data };
      return success;
    },
    [MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE]: async (input, context) => {
      if (!deps.machineDeps) return error(MCP_ERROR_REASONS.FEATURE_DISABLED, 'machine control is not available on this node');
      const args = pickAllowedMcpArgs(input, ['machine', 'command', 'shell', 'timeoutMs']);
      const machine = machineArg(args);
      const command = stringArg(args, 'command');
      if (!machine) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'machine must be a canonical nodeId or deprecated legacy alias');
      if (!command) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'command is required');
      if (utf8ByteLength(command) > REMOTE_EXEC_MAX_COMMAND_BYTES) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `command must be at most ${REMOTE_EXEC_MAX_COMMAND_BYTES} UTF-8 bytes`);
      }
      const shellRaw = stringArg(args, 'shell');
      if (shellRaw && !(REMOTE_EXEC_SHELLS as readonly string[]).includes(shellRaw)) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `shell must be one of ${REMOTE_EXEC_SHELLS.join(', ')}`);
      }
      const timeoutMs = numberArg(args, 'timeoutMs');
      if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < REMOTE_EXEC_MIN_TIMEOUT_MS || timeoutMs > REMOTE_EXEC_MAX_TIMEOUT_MS)) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `timeoutMs must be an integer in [${REMOTE_EXEC_MIN_TIMEOUT_MS}, ${REMOTE_EXEC_MAX_TIMEOUT_MS}]`);
      }
      const injectedResult = await deps.machineDeps.execRemote({
        machine,
        command,
        ...(shellRaw ? { shell: shellRaw as RemoteExecShell } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(context?.signal ? { signal: context.signal } : {}),
        ...(context?.onProgress ? { onOutput: context.onProgress } : {}),
      });
      const parsedResult = machineExecDependencyResultSchema.safeParse(injectedResult);
      if (!parsedResult.success) {
        // The request may already have reached the controlled node. Never turn
        // an untrusted/malformed post-dispatch result into a retry-safe error.
        const indeterminate: MachineExecToolSuccess = { status: 'ok', outcome: 'dispatched_no_result' };
        return indeterminate;
      }
      const result = parsedResult.data;
      // A typed reason means the target was unusable (offline/unknown/ambiguous/
      // disabled) — surface it as a shared MCP error, never an ad-hoc string.
      if (result.outcome === 'not_dispatched' && result.reason) return error(result.reason, result.error);
      const success = result.outcome === 'not_dispatched'
        ? { status: 'ok', outcome: result.outcome } as MachineExecToolSuccess
        : { status: 'ok', ...result } as MachineExecToolSuccess;
      return success;
    },
    [MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE_LIST]: async (input, context) => {
      if (!deps.machineDeps?.execRemoteList) return error(MCP_ERROR_REASONS.FEATURE_DISABLED, 'machine exec workload listing is not available on this node');
      const args = pickAllowedMcpArgs(input, ['machine']);
      const machine = machineArg(args);
      if (!machine) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'machine must be a canonical nodeId or deprecated legacy alias');
      const result = await deps.machineDeps.execRemoteList({
        machine,
        ...(context?.signal ? { signal: context.signal } : {}),
      });
      if (!result.ok) return error(result.reason, result.error);
      return {
        status: 'ok',
        machine,
        workloads: result.workloads,
        ...(result.liveScopeCount !== undefined ? { liveScopeCount: result.liveScopeCount } : {}),
        ...(result.maxLiveScopes !== undefined ? { maxLiveScopes: result.maxLiveScopes } : {}),
        ...(result.sliceMemoryBytes !== undefined ? { sliceMemoryBytes: result.sliceMemoryBytes } : {}),
        ...(result.hostTotalRamBytes !== undefined ? { hostTotalRamBytes: result.hostTotalRamBytes } : {}),
        ...(result.hostAvailableRamBytes !== undefined ? { hostAvailableRamBytes: result.hostAvailableRamBytes } : {}),
      };
    },
    [MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE_STOP]: async (input, context) => {
      if (!deps.machineDeps?.execRemoteStop) return error(MCP_ERROR_REASONS.FEATURE_DISABLED, 'machine exec workload stop is not available on this node');
      const args = pickAllowedMcpArgs(input, ['machine', 'workload', 'all']);
      const machine = machineArg(args);
      if (!machine) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'machine must be a canonical nodeId or deprecated legacy alias');
      const workload = stringArg(args, 'workload');
      const all = boolArg(args, 'all');
      if (!all && !workload) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'provide workload or set all=true');
      }
      if (workload !== undefined && !isValidExecWorkloadTarget(workload)) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'workload must be a workload id or imcodes-exec-*.scope unit');
      }
      const result = await deps.machineDeps.execRemoteStop({
        machine,
        ...(workload !== undefined ? { workload } : {}),
        ...(all !== undefined ? { all } : {}),
        ...(context?.signal ? { signal: context.signal } : {}),
      });
      if (!result.ok) return error(result.reason, result.error);
      return {
        status: 'ok',
        machine,
        stopped: result.stopped,
        notFound: result.notFound,
      };
    },
    [MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE]: async (input, context) => {
      if (!deps.machineDeps?.sendFileToMachine) return error(MCP_ERROR_REASONS.FEATURE_DISABLED, 'machine file transfer is not available on this node');
      const args = pickAllowedMcpArgs(input, ['machine', 'sourcePath']);
      const machine = machineArg(args);
      const sourcePath = stringArg(args, 'sourcePath');
      if (!machine || !sourcePath) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'a canonical nodeId (or deprecated legacy alias) and sourcePath are required');
      if (utf8ByteLength(sourcePath) > FILE_TRANSFER_PATH_MAX_BYTES) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'sourcePath is too long');
      const result = await deps.machineDeps.sendFileToMachine({
        machine,
        sourcePath,
        ...(context?.signal ? { signal: context.signal } : {}),
      });
      if (!result.ok) return error(result.reason, result.error);
      if (!result.remotePath) return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'machine file transfer returned no destination path');
      if (!result.transport) return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'machine file transfer returned no transport mode');
      return { status: 'ok', machine, remotePath: result.remotePath, attachmentId: result.attachmentId, size: result.size, transport: result.transport };
    },
    [MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE]: async (input, context) => {
      if (!deps.machineDeps?.fetchFileFromMachine) return error(MCP_ERROR_REASONS.FEATURE_DISABLED, 'machine file transfer is not available on this node');
      const args = pickAllowedMcpArgs(input, ['machine', 'sourcePath', 'destinationPath', 'overwrite']);
      const machine = machineArg(args);
      const sourcePath = stringArg(args, 'sourcePath');
      const destinationPath = stringArg(args, 'destinationPath');
      const overwrite = boolArg(args, 'overwrite') ?? false;
      if (!machine || !sourcePath || !destinationPath) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'a canonical nodeId (or deprecated legacy alias), sourcePath, and destinationPath are required');
      if (utf8ByteLength(sourcePath) > FILE_TRANSFER_PATH_MAX_BYTES || utf8ByteLength(destinationPath) > FILE_TRANSFER_PATH_MAX_BYTES) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'file path is too long');
      }
      const result = await deps.machineDeps.fetchFileFromMachine({
        machine,
        sourcePath,
        destinationPath,
        overwrite,
        ...(context?.signal ? { signal: context.signal } : {}),
      });
      if (!result.ok) return error(result.reason, result.error);
      if (!result.destinationPath) return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'machine file transfer returned no destination path');
      if (!result.transport) return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'machine file transfer returned no transport mode');
      return {
        status: 'ok',
        machine,
        destinationPath: result.destinationPath,
        attachmentId: result.attachmentId,
        size: result.size,
        transport: result.transport,
      };
    },
    [MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_DOCS]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['topic']);
      const topicRaw = stringArg(args, 'topic');
      if (!topicRaw || !(COMPUTER_USE_DOC_TOPICS as readonly string[]).includes(topicRaw)) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `topic must be one of ${COMPUTER_USE_DOC_TOPICS.join(', ')}`);
      }
      return { status: 'ok', topic: topicRaw, text: computerUseDocs(topicRaw as ComputerUseDocTopic) };
    },
    [MEMORY_MCP_TOOL_NAMES.UI_TREE_BLOCKLIST_GET]: async (input, context) => {
      if (!deps.machineDeps?.uiTreeBlocklistGet) {
        return error(MCP_ERROR_REASONS.FEATURE_DISABLED, 'UI-tree blocklist is not available on this node');
      }
      if (input !== undefined && (typeof input !== 'object' || input === null || Array.isArray(input))) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'arguments must be an object');
      }
      const extraKeys = input ? Object.keys(input as Record<string, unknown>) : [];
      if (extraKeys.length > 0) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `unknown argument: ${extraKeys[0]}`);
      }
      const result = await deps.machineDeps.uiTreeBlocklistGet({
        ...(context?.signal ? { signal: context.signal } : {}),
      });
      if (!result.ok) return error(result.reason, result.error);
      return { status: 'ok', apps: result.apps, defaults: result.defaults };
    },
    [MEMORY_MCP_TOOL_NAMES.UI_TREE_BLOCKLIST_SET]: async (input, context) => {
      if (await participantViewRequired()) {
        return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'UI-tree blocklist is owner-scoped and forbidden during participant turns');
      }
      if (!deps.machineDeps?.uiTreeBlocklistSet) {
        return error(MCP_ERROR_REASONS.FEATURE_DISABLED, 'UI-tree blocklist is not available on this node');
      }
      if (input === undefined || typeof input !== 'object' || input === null || Array.isArray(input)) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'arguments must be an object');
      }
      const raw = input as Record<string, unknown>;
      for (const key of Object.keys(raw)) {
        if (key !== 'action' && key !== 'apps') {
          return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `unknown argument: ${key}`);
        }
      }
      const actionRaw = stringArg(raw, 'action');
      if (!actionRaw || !(UI_TREE_BLOCKLIST_ACTION_LIST as readonly string[]).includes(actionRaw)) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `action must be one of ${UI_TREE_BLOCKLIST_ACTION_LIST.join(', ')}`);
      }
      const action = actionRaw as UiTreeBlocklistAction;
      if (raw.apps !== undefined && !Array.isArray(raw.apps)) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'apps must be an array of app names');
      }
      const check = applyUiTreeBlocklistMutation([], {
        action,
        ...(raw.apps !== undefined ? { apps: raw.apps as readonly string[] } : {}),
      });
      if (!check.ok) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, check.error);
      }
      const result = await deps.machineDeps.uiTreeBlocklistSet({
        action,
        ...(raw.apps !== undefined ? { apps: raw.apps as string[] } : {}),
        ...(context?.signal ? { signal: context.signal } : {}),
      });
      if (!result.ok) return error(result.reason, result.error);
      return {
        status: 'ok',
        apps: result.apps,
        added: result.added,
        removed: result.removed,
        defaults: result.defaults,
      };
    },
    [MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL]: async (input, context) => {
      if (!deps.machineDeps?.computerUseCall) return error(MCP_ERROR_REASONS.FEATURE_DISABLED, 'computer use control is not available on this node');
      const args = pickAllowedMcpArgs(input, ['machine', 'machines', 'tool', 'arguments', 'timeoutMs', 'maxConcurrency', 'continueOnError']);
      const hasSingle = args.machine !== undefined;
      const hasMulti = args.machines !== undefined;
      if (hasSingle && hasMulti) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'provide either machine or machines, not both');
      }
      if (!hasSingle && !hasMulti) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'machine or machines is required');
      }

      const toolRaw = stringArg(args, 'tool');
      if (!toolRaw || !(COMPUTER_USE_TOOLS as readonly string[]).includes(toolRaw)) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `tool must be one of ${COMPUTER_USE_TOOLS.join(', ')}`);
      }
      const tool = toolRaw as ComputerUseToolName;
      const toolArgs = args.arguments === undefined ? undefined : args.arguments;
      if (toolArgs !== undefined && (typeof toolArgs !== 'object' || toolArgs === null || Array.isArray(toolArgs))) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'arguments must be an object');
      }
      if (toolArgs !== undefined && utf8ByteLength(JSON.stringify(toolArgs)) > COMPUTER_USE_MAX_ARGUMENT_BYTES) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `arguments must be at most ${COMPUTER_USE_MAX_ARGUMENT_BYTES} UTF-8 bytes`);
      }
      const argsCheck = validateComputerUseArguments(
        tool,
        toolArgs as Record<string, unknown> | undefined,
      );
      if (!argsCheck.ok && !isUiTreeBatchPreflightCandidate(tool, toolArgs)) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `invalid computer use arguments (${argsCheck.error})`);
      }
      const timeoutMs = numberArg(args, 'timeoutMs');
      const maxTimeoutMs = computerUseMaxTimeoutMs(tool);
      if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < COMPUTER_USE_MIN_TIMEOUT_MS || timeoutMs > maxTimeoutMs)) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `timeoutMs must be an integer in [${COMPUTER_USE_MIN_TIMEOUT_MS}, ${maxTimeoutMs}] for ${toolRaw}`);
      }

      if (hasSingle) {
        const machine = machineArg(args);
        if (!machine) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'machine must be a canonical nodeId, deprecated legacy alias, or local alias');
        if (tool === COMPUTER_USE_UNLOCK_SCREEN_TOOL && isLocalComputerUseAlias(machine)) {
          return error(
            MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
            'unlock_screen cannot target machine=local; pass an authorized controlled nodeId instead',
          );
        }
        const injectedResult = await deps.machineDeps.computerUseCall({
          machine,
          tool,
          ...(toolArgs !== undefined ? { arguments: toolArgs as Record<string, unknown> } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(context?.signal ? { signal: context.signal } : {}),
        });
        const parsedResult = computerUseDependencyResultSchema.safeParse(injectedResult);
        if (!parsedResult.success) return { status: 'ok', outcome: 'dispatched_no_result' };
        const result = parsedResult.data;
        if (result.outcome === 'not_dispatched' && result.reason) return error(result.reason, result.error);
        return result.outcome === 'not_dispatched'
          ? { status: 'ok', outcome: result.outcome }
          : result.outcome === 'dispatched_no_result'
            ? { status: 'ok', outcome: result.outcome, ...(result.diagnostic ? { diagnostic: result.diagnostic } : {}) }
            : { status: 'ok', outcome: result.outcome, result: result.result };
      }

      if (!Array.isArray(args.machines) || args.machines.length === 0 || args.machines.length > COMPUTER_USE_MULTI_MACHINE_MAX_TARGETS) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `machines must be an array of 1..${COMPUTER_USE_MULTI_MACHINE_MAX_TARGETS} targets`);
      }
      const syntaxDeduped: string[] = [];
      const seenSyntax = new Set<string>();
      for (let i = 0; i < args.machines.length; i += 1) {
        const rawTarget = args.machines[i];
        const normalized = typeof rawTarget === 'string' ? normalizeMachineTarget(rawTarget) : null;
        if (!normalized) {
          return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `machines[${i}] must be a canonical nodeId, deprecated legacy alias, or local alias`);
        }
        if (tool === COMPUTER_USE_UNLOCK_SCREEN_TOOL && isLocalComputerUseAlias(normalized)) {
          return error(
            MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
            'unlock_screen cannot target machine=local; pass an authorized controlled nodeId instead',
          );
        }
        const canonicalTarget = isLocalComputerUseAlias(normalized) ? LOCAL_COMPUTER_USE_TARGETS[0] : normalized;
        if (!seenSyntax.has(canonicalTarget)) {
          seenSyntax.add(canonicalTarget);
          syntaxDeduped.push(canonicalTarget);
        }
      }

      const rawMaxConcurrency = args.maxConcurrency;
      if (rawMaxConcurrency !== undefined && (
        typeof rawMaxConcurrency !== 'number'
        || !Number.isInteger(rawMaxConcurrency)
        || rawMaxConcurrency < 1
        || rawMaxConcurrency > COMPUTER_USE_MULTI_MACHINE_MAX_CONCURRENCY
      )) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `maxConcurrency must be an integer in [1, ${COMPUTER_USE_MULTI_MACHINE_MAX_CONCURRENCY}]`);
      }
      const maxConcurrency = rawMaxConcurrency ?? COMPUTER_USE_MULTI_MACHINE_DEFAULT_CONCURRENCY;

      const rawContinueOnError = args.continueOnError;
      if (rawContinueOnError !== undefined && typeof rawContinueOnError !== 'boolean') {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'continueOnError must be a boolean');
      }
      const continueOnError = rawContinueOnError ?? true;

      type ResolvedBatchTarget = {
        machine: string;
        pinnedServerId?: string;
        preflightError?: {
          outcome: 'not_dispatched';
          reason: MCPErrorReason;
          error: string;
        };
      };
      if (context?.signal?.aborted) {
        return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'computer use call aborted');
      }
      const resolvedTargets: ResolvedBatchTarget[] = [];
      if (deps.machineDeps.resolveComputerUseTargets) {
        const resolved = await deps.machineDeps.resolveComputerUseTargets({
          machines: syntaxDeduped,
          ...(context?.signal ? { signal: context.signal } : {}),
        });
        if (context?.signal?.aborted) {
          return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'computer use call aborted');
        }
        const seenCanonicalKeys = new Set<string>();
        for (const item of resolved) {
          if (seenCanonicalKeys.has(item.canonicalKey)) continue;
          seenCanonicalKeys.add(item.canonicalKey);
          resolvedTargets.push({
            machine: item.machine,
            ...(item.pinnedServerId ? { pinnedServerId: item.pinnedServerId } : {}),
            ...(item.preflightError ? { preflightError: item.preflightError } : {}),
          });
        }
      } else {
        for (const machine of syntaxDeduped) {
          resolvedTargets.push({ machine });
        }
      }

      const batchStartedAt = Date.now();
      type BatchEntry = z.infer<typeof computerUseBatchEntrySchema>;
      const entries: BatchEntry[] = new Array(resolvedTargets.length);
      let nextIndex = 0;
      let stopDispatching = false;
      const invoke = deps.machineDeps.computerUseCall;

      const worker = async (): Promise<void> => {
        for (;;) {
          if (stopDispatching || context?.signal?.aborted) {
            return;
          }
          const idx = nextIndex;
          if (idx >= resolvedTargets.length) return;
          nextIndex += 1;
          const target = resolvedTargets[idx]!;
          if (target.preflightError) {
            if (!continueOnError) stopDispatching = true;
            entries[idx] = {
              machine: target.machine,
              outcome: target.preflightError.outcome,
              reason: target.preflightError.reason,
              error: target.preflightError.error,
              elapsedMs: 0,
            };
            continue;
          }
          const itemStartedAt = Date.now();
          const res = await runBatchComputerUseCall(invoke, {
            machine: target.machine,
            ...(target.pinnedServerId ? { pinnedServerId: target.pinnedServerId } : {}),
            tool,
            ...(toolArgs !== undefined ? { arguments: toolArgs as Record<string, unknown> } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            ...(context?.signal ? { signal: context.signal } : {}),
          });
          const elapsedMs = Math.max(0, Date.now() - itemStartedAt);
          if (res.outcome !== 'completed' && !continueOnError) {
            stopDispatching = true;
          }
          entries[idx] = {
            machine: target.machine,
            outcome: res.outcome,
            ...(res.outcome === 'completed' || res.outcome === 'tool_error' ? { result: res.result } : {}),
            ...(res.outcome === 'dispatched_no_result' && res.diagnostic ? { diagnostic: res.diagnostic } : {}),
            ...(res.outcome === 'not_dispatched' && res.reason ? { reason: res.reason } : {}),
            ...(res.outcome === 'not_dispatched' && res.error ? { error: res.error } : {}),
            elapsedMs,
          };
        }
      };

      const workerCount = Math.min(maxConcurrency, resolvedTargets.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));

      let completed = 0;
      let toolError = 0;
      let notDispatched = 0;
      let dispatchedNoResult = 0;
      let skipped = 0;

      for (let i = 0; i < resolvedTargets.length; i += 1) {
        if (!entries[i]) {
          entries[i] = {
            machine: resolvedTargets[i]!.machine,
            outcome: 'skipped' as ComputerUseBatchEntryOutcome,
            elapsedMs: 0,
          };
        }
        switch (entries[i]!.outcome) {
          case 'completed': completed += 1; break;
          case 'tool_error': toolError += 1; break;
          case 'not_dispatched': notDispatched += 1; break;
          case 'dispatched_no_result': dispatchedNoResult += 1; break;
          case 'skipped': skipped += 1; break;
        }
      }

      return {
        status: 'ok',
        batch: true,
        summary: {
          total: resolvedTargets.length,
          completed,
          toolError,
          notDispatched,
          dispatchedNoResult,
          skipped,
          elapsedMs: Math.max(0, Date.now() - batchStartedAt),
        },
        results: entries,
      };
    },
    [MEMORY_MCP_TOOL_NAMES.CLOUD_DOCS]: async (input, context) => {
      if (!deps.cloudDocsDeps?.runCli) return error(MCP_ERROR_REASONS.FEATURE_DISABLED, 'cloud docs tool is not available on this node');
      const argsObj = pickAllowedMcpArgs(input, ['args', 'command']);
      const rawArgs = argsObj.args;
      const rawCommand = argsObj.command;
      if (rawArgs !== undefined && rawCommand !== undefined) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'provide either args or command, not both');
      }
      let argv: string[];
      if (rawArgs !== undefined) {
        if (!Array.isArray(rawArgs) || !rawArgs.every((entry) => typeof entry === 'string')) {
          return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'args must be an array of strings');
        }
        argv = rawArgs;
      } else if (rawCommand !== undefined) {
        if (typeof rawCommand !== 'string') {
          return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'command must be a string');
        }
        try {
          argv = splitCliArgs(rawCommand);
        } catch (err) {
          return error(MCP_ERROR_REASONS.VALIDATION_FAILED, err instanceof Error ? err.message : 'invalid command string');
        }
      } else {
        argv = ['--help'];
      }
      if (argv.length === 0) {
        argv = ['--help'];
      }
      const result = await deps.cloudDocsDeps.runCli(argv, {
        ...(context?.signal ? { signal: context.signal } : {}),
      });
      if (result.exitCode !== 0) {
        const message = result.stderr.trim() || result.stdout.trim() || `imcodes cloud-docs failed with exit code ${result.exitCode}`;
        return error(result.errorReason ?? MCP_ERROR_REASONS.VALIDATION_FAILED, message);
      }
      return {
        status: 'ok',
        exitCode: 0,
        stdout: result.stdout,
        ...(result.stderr ? { stderr: result.stderr } : {}),
        ...(result.data !== undefined ? { data: result.data } : {}),
      };
    },
    [MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_OPEN]: async (input, context) => {
      if (!deps.machineDeps?.portForwardOpen) return error(MCP_ERROR_REASONS.FEATURE_DISABLED, 'port forwarding is not available on this node');
      const args = pickAllowedMcpArgs(input, ['listenNode', 'targetNode', 'listenPort', 'targetHost', 'targetPort', 'ttlSeconds', 'transport', 'label']);
      const targetNode = validatePortForwardNodeRef(args.targetNode);
      if (!targetNode) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'targetNode is required');
      const targetPort = validatePortForwardPort(args.targetPort, false);
      if (targetPort === null) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'targetPort must be an integer in [1, 65535]');
      let listenNode: string | undefined;
      if (args.listenNode !== undefined) {
        const validated = validatePortForwardNodeRef(args.listenNode);
        if (!validated) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'invalid listenNode');
        listenNode = validated;
      }
      let listenPort: number | undefined;
      if (args.listenPort !== undefined) {
        const validated = validatePortForwardPort(args.listenPort, true);
        if (validated === null) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'listenPort must be an integer in [0, 65535]');
        listenPort = validated;
      }
      let targetHost: string | undefined;
      if (args.targetHost !== undefined) {
        const validated = validatePortForwardHost(args.targetHost);
        if (!validated) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'invalid targetHost');
        targetHost = validated;
      }
      let ttlSeconds: number | undefined;
      if (args.ttlSeconds !== undefined) {
        const validated = validatePortForwardTtlSeconds(args.ttlSeconds);
        if (validated === null) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `ttlSeconds must be an integer in [${PORT_FORWARD_LIMITS.MIN_TTL_SECONDS}, ${PORT_FORWARD_LIMITS.MAX_TTL_SECONDS}]`);
        ttlSeconds = validated;
      }
      let transport: PortForwardTransportPref | undefined;
      if (args.transport !== undefined) {
        const validated = validatePortForwardTransportPref(args.transport);
        if (!validated) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'transport must be auto, p2p_only, or relay');
        transport = validated;
      }
      const label = stringArg(args, 'label');
      if (args.label !== undefined && typeof args.label !== 'string') {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'label must be a string');
      }
      if (label && label.length > PORT_FORWARD_LIMITS.MAX_LABEL_LENGTH) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `label must be at most ${PORT_FORWARD_LIMITS.MAX_LABEL_LENGTH} characters`);
      }

      const result = await deps.machineDeps.portForwardOpen({
        ...(listenNode !== undefined ? { listenNode } : {}),
        targetNode,
        ...(listenPort !== undefined ? { listenPort } : {}),
        ...(targetHost !== undefined ? { targetHost } : {}),
        targetPort,
        ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
        ...(transport !== undefined ? { transport } : {}),
        ...(label !== undefined ? { label } : {}),
        ...(context?.signal ? { signal: context.signal } : {}),
      });
      if (!result.ok) return error(result.reason, result.error);
      const t = result.tunnel;
      return {
        status: 'ok',
        tunnelId: t.tunnelId,
        listenNode: t.listenNode,
        ...(t.listenNodeId ? { listenNodeId: t.listenNodeId } : {}),
        listenHost: t.listenHost,
        listenPort: t.listenPort,
        localEndpoint: t.localEndpoint,
        targetNode: t.targetNode,
        ...(t.targetNodeId ? { targetNodeId: t.targetNodeId } : {}),
        targetHost: t.targetHost,
        targetPort: t.targetPort,
        transportMode: t.transportMode,
        expiresAt: t.expiresAt,
        ...(t.label ? { label: t.label } : {}),
      };
    },
    [MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_LIST]: async (input, context) => {
      if (!deps.machineDeps?.portForwardList) return error(MCP_ERROR_REASONS.FEATURE_DISABLED, 'port forwarding is not available on this node');
      const args = pickAllowedMcpArgs(input, ['node']);
      let node: string | undefined;
      if (args.node !== undefined) {
        const validated = validatePortForwardNodeRef(args.node);
        if (!validated) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'invalid node filter');
        node = validated;
      }
      const result = await deps.machineDeps.portForwardList({
        ...(node !== undefined ? { node } : {}),
        ...(context?.signal ? { signal: context.signal } : {}),
      });
      if (!result.ok) return error(result.reason, result.error);
      return {
        status: 'ok',
        tunnels: result.tunnels.map((t) => ({
          tunnelId: t.tunnelId,
          listenNode: t.listenNode,
          ...(t.listenNodeId ? { listenNodeId: t.listenNodeId } : {}),
          listenHost: t.listenHost,
          listenPort: t.listenPort,
          localEndpoint: t.localEndpoint,
          targetNode: t.targetNode,
          ...(t.targetNodeId ? { targetNodeId: t.targetNodeId } : {}),
          targetHost: t.targetHost,
          targetPort: t.targetPort,
          transportMode: t.transportMode,
          activeConnections: t.activeConnections,
          bytesSent: t.bytesSent,
          bytesReceived: t.bytesReceived,
          createdAt: t.createdAt,
          expiresAt: t.expiresAt,
          ...(t.label ? { label: t.label } : {}),
        })),
      };
    },
    [MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_CLOSE]: async (input, context) => {
      if (!deps.machineDeps?.portForwardClose) return error(MCP_ERROR_REASONS.FEATURE_DISABLED, 'port forwarding is not available on this node');
      const args = pickAllowedMcpArgs(input, ['tunnelId', 'all', 'node']);
      const tunnelId = stringArg(args, 'tunnelId');
      const all = boolArg(args, 'all') ?? false;
      let node: string | undefined;
      if (args.node !== undefined) {
        const validated = validatePortForwardNodeRef(args.node);
        if (!validated) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'invalid node filter');
        node = validated;
      }
      if (!tunnelId && !all) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'tunnelId or all=true is required');
      }
      const result = await deps.machineDeps.portForwardClose({
        ...(tunnelId ? { tunnelId } : {}),
        ...(all ? { all: true } : {}),
        ...(node !== undefined ? { node } : {}),
        ...(context?.signal ? { signal: context.signal } : {}),
      });
      if (!result.ok) return error(result.reason, result.error);
      return {
        status: 'ok',
        closedCount: result.closedCount,
        closedTunnelIds: result.closedTunnelIds,
      };
    },
    [MEMORY_MCP_TOOL_NAMES.RENAME_MACHINE]: async (input, context) => {
      if (!deps.machineDeps?.renameMachine) return error(MCP_ERROR_REASONS.FEATURE_DISABLED, 'machine management is not available on this node');
      const args = pickAllowedMcpArgs(input, ['machine', 'displayName']);
      const machine = stringArg(args, 'machine');
      const rawDisplayName = typeof args.displayName === 'string' ? args.displayName : undefined;
      if (!machine || machine.length > 128) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'machine (nodeId, ^^(nodeId), or serverId) is required');
      const displayName = rawDisplayName !== undefined ? normalizeMachineDisplayName(rawDisplayName) : null;
      if (!displayName) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `displayName must be 1..${MACHINE_DISPLAY_NAME_MAX} non-whitespace characters without control characters`);
      const result = await deps.machineDeps.renameMachine({
        machine,
        displayName,
        ...(context?.signal ? { signal: context.signal } : {}),
      });
      if (!result.ok) return error(result.reason, result.error);
      return { status: 'ok', machine: result.machine, serverId: result.serverId, displayName: result.displayName };
    },
    [MEMORY_MCP_TOOL_NAMES.SET_MACHINE_REMARK]: async (input, context) => {
      if (!deps.machineDeps?.setMachineRemark) return error(MCP_ERROR_REASONS.FEATURE_DISABLED, 'machine management is not available on this node');
      const args = pickAllowedMcpArgs(input, ['machine', 'remark']);
      const machine = stringArg(args, 'machine');
      if (!machine || machine.length > 128) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'machine (nodeId, ^^(nodeId), or serverId) is required');
      if (!('remark' in args)) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'remark is required (null or "" clears)');
      const normalized = normalizeServerRemarkInput(args.remark);
      if (!normalized.ok) {
        return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `remark must be null or at most ${SERVER_REMARK_MAX_CHARS} characters without control characters`);
      }
      const result = await deps.machineDeps.setMachineRemark({
        machine,
        remark: normalized.remark,
        ...(context?.signal ? { signal: context.signal } : {}),
      });
      if (!result.ok) return error(result.reason, result.error);
      return { status: 'ok', machine: result.machine, serverId: result.serverId, remark: result.remark };
    },
    [MEMORY_MCP_TOOL_NAMES.LIST_MACHINE_GROUPS]: async (_input, context) => {
      if (!deps.machineDeps?.listMachineGroups) return error(MCP_ERROR_REASONS.FEATURE_DISABLED, 'machine group management is not available on this node');
      const result = await deps.machineDeps.listMachineGroups({
        ...(context?.signal ? { signal: context.signal } : {}),
      });
      if (!result.ok) return error(result.reason, result.error);
      return {
        status: 'ok',
        groups: result.groups.map((g) => ({ id: g.id, name: g.name, role: g.role })),
      };
    },
    ...(() => {
      const handleGroupMembership = (member: boolean) => async (input: unknown, context?: MemoryMcpToolContext): Promise<ToolResult> => {
        const fn = member ? deps.machineDeps?.addMachineToGroup : deps.machineDeps?.removeMachineFromGroup;
        if (!fn) return error(MCP_ERROR_REASONS.FEATURE_DISABLED, 'machine group management is not available on this node');
        const args = pickAllowedMcpArgs(input, ['machine', 'teamId', 'groupName']);
        const machine = stringArg(args, 'machine');
        const teamId = stringArg(args, 'teamId');
        const groupName = stringArg(args, 'groupName');
        if (!machine || machine.length > 128) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'machine (nodeId, ^^(nodeId), or serverId) is required');
        if (args.teamId !== undefined && !teamId) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'teamId must be a non-empty string');
        if (args.groupName !== undefined && !groupName) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'groupName must be a non-empty string');
        if (!teamId && !groupName) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'either teamId or groupName is required');
        if (teamId && teamId.length > 128) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'teamId is too long');
        if (groupName && groupName.length > 120) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'groupName is too long');
        const result = await fn({
          machine,
          ...(teamId ? { teamId } : {}),
          ...(groupName ? { groupName } : {}),
          ...(context?.signal ? { signal: context.signal } : {}),
        });
        if (!result.ok) return error(result.reason, result.error);
        return {
          status: 'ok',
          machine: result.machine,
          serverId: result.serverId,
          teamId: result.teamId,
          ...(result.groupName ? { groupName: result.groupName } : {}),
          member: result.member,
        };
      };
      return {
        [MEMORY_MCP_TOOL_NAMES.ADD_MACHINE_TO_GROUP]: handleGroupMembership(true),
        [MEMORY_MCP_TOOL_NAMES.REMOVE_MACHINE_FROM_GROUP]: handleGroupMembership(false),
      };
    })(),
    ...(() => {
      const {
        resolveActorScopeKey,
        getKnownServerIdsMap,
        resolveCallerProjectHint,
        resolveCallerProjectRootHint,
        mapCollabError,
        assertCollabAllowed,
        authorityOption,
        fetchEnrichedCollabTargets,
      } = collabHelpers;
      return {
        [MEMORY_MCP_TOOL_NAMES.COLLAB_LIST_TARGETS]: async (input) => {
          const denied = assertCollabAllowed();
          if (denied) return denied;
          const args = pickAllowedMcpArgs(input, ['project', 'sameProjectOnly', 'server', 'includeOffline']);
          const project = stringArg(args, 'project');
          const sameProjectOnly = boolArg(args, 'sameProjectOnly') ?? true;
          const server = stringArg(args, 'server');
          const includeOffline = boolArg(args, 'includeOffline') ?? true;
          try {
            const res = await fetchEnrichedCollabTargets({
              ...(project ? { project } : {}),
              sameProjectOnly,
              ...(server ? { server } : {}),
              includeOffline,
            });
            return {
              status: 'ok',
              sameProjectOnly: res.sameProjectOnly,
              ...(res.selfServer !== undefined ? { selfServer: res.selfServer } : {}),
              servers: res.servers,
            };
          } catch (err) {
            return mapCollabError(err);
          }
        },
        [MEMORY_MCP_TOOL_NAMES.COLLAB_LIST_TASKS]: async (input) => {
          const denied = assertCollabAllowed();
          if (denied) return denied;
          const args = pickAllowedMcpArgs(input, ['project', 'sameProjectOnly', 'includeSelf', 'server', 'taskStatus', 'limit']);
          const project = stringArg(args, 'project');
          const sameProjectOnly = boolArg(args, 'sameProjectOnly') ?? true;
          const includeSelf = boolArg(args, 'includeSelf') ?? true;
          const server = stringArg(args, 'server');
          const taskStatusRaw = stringArg(args, 'taskStatus');
          const taskStatus = taskStatusRaw === 'all' ? 'all' : taskStatusRaw === 'open' || !taskStatusRaw ? 'open' : null;
          if (!taskStatus) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'taskStatus must be "open" or "all"');
          const rawLimit = numberArg(args, 'limit');
          if (rawLimit !== undefined && (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > COLLAB_LIMITS.MAX_TASK_LIMIT)) {
            return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `limit must be an integer in [1, ${COLLAB_LIMITS.MAX_TASK_LIMIT}]`);
          }
          try {
            const listTasksFn = deps.collabDeps?.listTasks ?? clientCollabListTasks;
            const res = await listTasksFn({
              ...(project ? { project } : {}),
              callerProject: resolveCallerProjectHint(),
              callerProjectRoot: resolveCallerProjectRootHint(),
              sameProjectOnly,
              includeSelf,
              ...(server ? { server } : {}),
              taskStatus,
              ...(rawLimit !== undefined ? { limit: rawLimit } : {}),
              ...authorityOption(),
            }, deps.collabDeps?.clientDeps);
            return {
              status: 'ok',
              sameProjectOnly: res.sameProjectOnly,
              tasks: res.tasks,
            };
          } catch (err) {
            return mapCollabError(err);
          }
        },
        [MEMORY_MCP_TOOL_NAMES.COLLAB_GET_TASK]: async (input) => {
          const denied = assertCollabAllowed();
          if (denied) return denied;
          const args = pickAllowedMcpArgs(input, ['taskId', 'server']);
          const taskId = stringArg(args, 'taskId');
          if (!taskId || taskId.length > COLLAB_LIMITS.MAX_ID_CHARS) {
            return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'taskId is required');
          }
          const server = stringArg(args, 'server');
          if (server && server.length > COLLAB_LIMITS.MAX_SERVER_CHARS) {
            return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'server identifier exceeds maximum length');
          }
          const nameKey = server ? server.toLowerCase() : '';
          const actorKey = await resolveActorScopeKey();
          const knownServerIdsByName = getKnownServerIdsMap(actorKey);
          const cachedServerId = nameKey ? knownServerIdsByName.get(nameKey) : undefined;
          const getTaskFn = deps.collabDeps?.getTask ?? clientCollabGetTask;
          try {
            let res;
            try {
              res = await getTaskFn({
                taskId,
                ...(server ? { server } : {}),
                ...(cachedServerId ? { stickyServerId: cachedServerId } : {}),
                ...authorityOption(),
              }, deps.collabDeps?.clientDeps);
            } catch (err) {
              if (!cachedServerId || !nameKey) throw err;
              knownServerIdsByName.delete(nameKey);
              const isStaleStickyError = err instanceof CollabClientError
                && err.code === COLLAB_ERRORS.INVALID_REQUEST
                && err.httpStatus === 400
                && err.message.toLowerCase().includes('serverid');
              if (!isStaleStickyError) throw err;
              res = await getTaskFn({
                taskId,
                ...(server ? { server } : {}),
                ...authorityOption(),
              }, deps.collabDeps?.clientDeps);
            }
            if (nameKey && res.task.serverId) {
              knownServerIdsByName.set(nameKey, res.task.serverId);
            }
            return {
              status: 'ok',
              task: res.task,
            };
          } catch (err) {
            return mapCollabError(err);
          }
        },
        [MEMORY_MCP_TOOL_NAMES.COLLAB_SEND]: async (input) => {
          const denied = assertCollabAllowed();
          if (denied) return denied;
          const args = pickAllowedMcpArgs(input, [
            'targetServer',
            'message',
            'targetSession',
            'project',
            'correlationId',
            'replyToMessageId',
            'idempotencyKey',
            'files',
          ]);
          const targetServer = stringArg(args, 'targetServer');
          if (!targetServer || targetServer.length > COLLAB_LIMITS.MAX_SERVER_CHARS) {
            return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'targetServer is required');
          }
          const message = typeof args.message === 'string' ? args.message : '';
          if (!message.trim()) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'message must be non-empty');
          if (collabUtf8ByteLength(message) > COLLAB_LIMITS.MAX_BODY_BYTES) {
            return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `message exceeds ${COLLAB_LIMITS.MAX_BODY_BYTES} byte limit`);
          }
          let files: string[] | undefined;
          if (args.files !== undefined) {
            if (!Array.isArray(args.files) || args.files.some((entry) => typeof entry !== 'string' || !entry.trim())) {
              return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'files must be an array of non-empty path strings');
            }
            if (args.files.length > COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_FILES_PER_MESSAGE) {
              return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `files exceeds ${COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_FILES_PER_MESSAGE} item limit`);
            }
            files = args.files.map((entry) => (entry as string).trim());
          }
          const targetSession = stringArg(args, 'targetSession');
          const project = stringArg(args, 'project');
          const correlationId = stringArg(args, 'correlationId');
          const replyToMessageId = stringArg(args, 'replyToMessageId');
          const idempotencyKey = stringArg(args, 'idempotencyKey');
          const nameKey = targetServer.toLowerCase();
          const actorKey = await resolveActorScopeKey();
          const knownServerIdsByName = getKnownServerIdsMap(actorKey);
          const cachedServerId = knownServerIdsByName.get(nameKey);
          let outboundMessage = message;
          let boundTargetServerId: string | undefined;
          let relayedAttachments: Awaited<ReturnType<typeof relayCollabSendAttachments>>['relayed'] = [];
          let failedAttachments: Awaited<ReturnType<typeof relayCollabSendAttachments>>['failed'] = [];
          let deferredAttachments: Awaited<ReturnType<typeof relayCollabSendAttachments>>['deferred'] = [];
          const sendFn = deps.collabDeps?.sendMessage ?? clientCollabSendMessage;
          let resolveMainSend: (info: {
            ok: boolean;
            correlationId?: string;
            messageId?: string;
            toServerId?: string;
            toSession?: string;
          }) => void = () => {};
          const mainSendDone = new Promise<{
            ok: boolean;
            correlationId?: string;
            messageId?: string;
            toServerId?: string;
            toSession?: string;
          }>((resolve) => {
            resolveMainSend = resolve;
          });
          if (hasPotentialLocalAttachmentRefs(message, files)) {
            const listFn = deps.collabDeps?.listTargets ?? clientCollabListTargets;
            const relayRes = await relayCollabSendAttachments({
              targetServer,
              cachedServerId,
              message,
              files,
              allowHttpRelay: false,
              loadCredential: deps.collabDeps?.clientDeps?.loadCredential ?? loadDaemonCredential,
              listTargets: () => listFn({
                sameProjectOnly: false,
                includeOffline: true,
                server: targetServer,
                ...authorityOption(),
              }, deps.collabDeps?.clientDeps),
              sendFileToMachine: deps.collabDeps?.sendFileToMachine,
              fetchImpl: deps.collabDeps?.clientDeps?.fetchImpl,
              ...(caller.participantAuthority ? { initialSharedMachineAuthority: caller.participantAuthority } : {}),
              loadSharedMachineAuthority: deps.collabDeps?.clientDeps?.loadSharedMachineAuthority,
              refreshSharedMachineAuthority: deps.collabDeps?.clientDeps?.refreshSharedMachineAuthority,
              deliverAsyncFollowUp: async (followUpMessage, resolvedTargetServerId) => {
                const main = await mainSendDone;
                if (!main.ok) return;
                const finalTargetServerId = main.toServerId ?? resolvedTargetServerId;
                const finalTargetSession = main.toSession ?? targetSession;
                await sendFn({
                  targetServer,
                  targetServerId: finalTargetServerId,
                  message: followUpMessage,
                  ...(finalTargetSession ? { targetSession: finalTargetSession } : {}),
                  ...(project ? { project } : {}),
                  ...(caller.sessionName ? { fromSession: caller.sessionName } : {}),
                  ...(resolveCallerProjectHint() ? { fromProject: resolveCallerProjectHint() } : {}),
                  ...(resolveCallerProjectRootHint() ? { fromProjectRoot: resolveCallerProjectRootHint() } : {}),
                  ...(main.correlationId ?? correlationId ? { correlationId: main.correlationId ?? correlationId } : {}),
                  ...(main.messageId ?? replyToMessageId ? { replyToMessageId: main.messageId ?? replyToMessageId } : {}),
                  ...authorityOption(),
                }, deps.collabDeps?.clientDeps);
              },
            });
            outboundMessage = relayRes.message;
            relayedAttachments = relayRes.relayed;
            failedAttachments = relayRes.failed;
            deferredAttachments = relayRes.deferred;
            if ((relayedAttachments.length > 0 || deferredAttachments.length > 0) && relayRes.targetServerId?.trim()) {
              boundTargetServerId = relayRes.targetServerId.trim();
            }
            if (collabUtf8ByteLength(outboundMessage) > COLLAB_LIMITS.MAX_BODY_BYTES) {
              resolveMainSend({ ok: false });
              return error(
                MCP_ERROR_REASONS.VALIDATION_FAILED,
                `message with rewritten attachment paths exceeds ${COLLAB_LIMITS.MAX_BODY_BYTES} byte limit`,
              );
            }
          }
          const buildSendPayload = (stickyId?: string) => ({
            targetServer,
            ...(boundTargetServerId ? { targetServerId: boundTargetServerId } : {}),
            ...(stickyId ? { stickyServerId: stickyId } : {}),
            message: outboundMessage,
            ...(relayedAttachments.length > 0 ? { relayedAttachments } : {}),
            ...(targetSession ? { targetSession } : {}),
            ...(project ? { project } : {}),
            ...(caller.sessionName ? { fromSession: caller.sessionName } : {}),
            ...(resolveCallerProjectHint() ? { fromProject: resolveCallerProjectHint() } : {}),
            ...(resolveCallerProjectRootHint() ? { fromProjectRoot: resolveCallerProjectRootHint() } : {}),
            ...(correlationId ? { correlationId } : {}),
            ...(replyToMessageId ? { replyToMessageId } : {}),
            ...(idempotencyKey ? { idempotencyKey } : {}),
            ...authorityOption(),
          });
          try {
            let res;
            try {
              res = await sendFn(buildSendPayload(boundTargetServerId ?? cachedServerId), deps.collabDeps?.clientDeps);
            } catch (err) {
              // Once attachments have landed on `boundTargetServerId`, never clear
              // target binding and retry (that would send A's paths to machine B).
              if (boundTargetServerId || !cachedServerId) throw err;
              knownServerIdsByName.delete(nameKey);
              const isStaleStickyError = err instanceof CollabClientError
                && err.code === COLLAB_ERRORS.INVALID_REQUEST
                && err.httpStatus === 400
                && err.message.toLowerCase().includes('serverid');
              if (!isStaleStickyError) throw err;
              res = await sendFn(buildSendPayload(undefined), deps.collabDeps?.clientDeps);
            }
            if (res.toServerId?.trim()) {
              knownServerIdsByName.set(nameKey, res.toServerId.trim());
            }
            resolveMainSend({
              ok: true,
              correlationId: res.correlationId,
              messageId: res.messageId,
              toServerId: res.toServerId?.trim() || undefined,
              toSession: res.toSession?.trim() || undefined,
            });
            return {
              status: 'ok',
              deliveryStatus: res.status,
              messageId: res.messageId,
              correlationId: res.correlationId,
              toServerId: res.toServerId,
              toSession: res.toSession,
              ...(res.deduplicated ? { deduplicated: true } : {}),
              ...(relayedAttachments.length > 0 ? { relayedAttachments } : {}),
              ...(failedAttachments.length > 0 ? { failedAttachments } : {}),
              ...(deferredAttachments.length > 0 ? { deferredAttachments } : {}),
            };
          } catch (err) {
            resolveMainSend({ ok: false });
            return mapCollabError(err);
          }
        },
        [MEMORY_MCP_TOOL_NAMES.COLLAB_SESSION_HISTORY]: async (input) => {
          const denied = assertCollabAllowed();
          if (denied) return denied;
          const args = pickAllowedMcpArgs(input, [
            'targetServer',
            'targetServerId',
            'targetSession',
            'project',
            'kind',
            'limit',
          ]);
          const targetServer = stringArg(args, 'targetServer');
          const explicitServerId = stringArg(args, 'targetServerId');
          if (!targetServer && !explicitServerId) {
            return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'targetServer or targetServerId is required');
          }
          if (
            (targetServer && targetServer.length > COLLAB_LIMITS.MAX_SERVER_CHARS)
            || (explicitServerId && explicitServerId.length > COLLAB_LIMITS.MAX_SERVER_CHARS)
          ) {
            return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'targetServer identifier exceeds maximum length');
          }
          const targetSession = stringArg(args, 'targetSession');
          const project = stringArg(args, 'project');
          const rawKind = args.kind ?? SESSION_HISTORY_KINDS[0];
          if (!isValidCollabHistoryKind(rawKind)) {
            return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `kind must be ${SESSION_HISTORY_KINDS.join(', ')}`);
          }
          const rawLimit = args.limit ?? COLLAB_LIMITS.DEFAULT_HISTORY_LIMIT;
          if (
            typeof rawLimit !== 'number'
            || !Number.isInteger(rawLimit)
            || rawLimit < 1
            || rawLimit > COLLAB_LIMITS.MAX_HISTORY_LIMIT
          ) {
            return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `limit must be an integer in [1, ${COLLAB_LIMITS.MAX_HISTORY_LIMIT}]`);
          }
          try {
            const historyFn = deps.collabDeps?.getSessionHistory ?? clientCollabGetSessionHistory;
            const res = await historyFn({
              ...(targetServer ? { targetServer } : {}),
              ...(explicitServerId ? { targetServerId: explicitServerId } : {}),
              ...(targetSession ? { targetSession } : {}),
              ...(project ? { project } : {}),
              callerProject: resolveCallerProjectHint(),
              callerProjectRoot: resolveCallerProjectRootHint(),
              kind: rawKind,
              limit: rawLimit,
              ...authorityOption(),
            }, deps.collabDeps?.clientDeps);
            return {
              status: 'ok',
              targetServerId: res.targetServerId,
              targetServerName: res.targetServerName,
              sessionName: res.sessionName,
              kind: res.kind,
              requested: res.requested,
              count: res.count,
              ...(res.truncated ? { truncated: true } : {}),
              ...(res.kind === 'text' ? { messages: res.messages ?? [] } : {}),
              ...(res.kind === 'summary' ? { items: res.items ?? [] } : {}),
              ...(res.kind === 'tool' ? { events: res.events ?? [] } : {}),
            };
          } catch (err) {
            return mapCollabError(err);
          }
        },
        [MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_LIST]: async (input) => {
          const denied = assertCollabAllowed();
          if (denied) return denied;
          if (!caller.sessionName) {
            return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'Caller session identity is required');
          }
          const args = pickAllowedMcpArgs(input, ['includeCandidates', 'includeExternal']);
          const includeCandidates = args.includeCandidates === true;
          const includeExternal = args.includeExternal === true;
          try {
            const listFn = deps.quickCollabDeps?.list ?? clientQuickCollabList;
            const res = await listFn(
              {
                hostSessionKey: caller.sessionName,
                includeCandidates,
                ...(includeExternal ? { includeExternal: true } : {}),
              },
              { ...(deps.quickCollabDeps?.daemonDeps ?? {}), ...authorityOption() },
            );
            return {
              status: 'ok',
              agents: res.agents,
              ...(res.candidates ? { candidates: res.candidates } : {}),
            };
          } catch (err) {
            if (err instanceof QuickCollabClientError) {
              const reason: MCPErrorReason = err.code === QUICK_COLLAB_ERRORS.FORBIDDEN
                ? MCP_ERROR_REASONS.SCOPE_FORBIDDEN
                : err.code === QUICK_COLLAB_ERRORS.TARGET_NOT_FOUND
                  ? MCP_ERROR_REASONS.MACHINE_NOT_FOUND
                  : err.code === QUICK_COLLAB_ERRORS.INVALID_REQUEST
                    || err.code === QUICK_COLLAB_ERRORS.LIMIT_EXCEEDED
                    ? MCP_ERROR_REASONS.VALIDATION_FAILED
                    : MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
              return error(reason, err.message);
            }
            return mapCollabError(err);
          }
        },
        [MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_ADD]: async (input) => {
          const denied = assertCollabAllowed();
          if (denied) return denied;
          if (!caller.sessionName) {
            return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'Caller session identity is required');
          }
          const args = pickAllowedMcpArgs(input, [
            'targetSessionKey',
            'targetSession',
            'targetServerId',
            'customAlias',
            'reason',
          ]);
          const targetSessionKey = stringArg(args, 'targetSessionKey') ?? stringArg(args, 'targetSession');
          if (!targetSessionKey) {
            return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'targetSessionKey or targetSession is required');
          }
          const targetServerId = stringArg(args, 'targetServerId');
          const customAlias = stringArg(args, 'customAlias');
          const reasonText = stringArg(args, 'reason');
          try {
            const addFn = deps.quickCollabDeps?.add ?? clientQuickCollabAdd;
            const res = await addFn(
              {
                hostSessionKey: caller.sessionName,
                targetSessionKey,
                ...(targetServerId ? { targetServerId } : {}),
                ...(customAlias ? { customAlias } : {}),
                ...(reasonText ? { reason: reasonText } : {}),
              },
              { ...(deps.quickCollabDeps?.daemonDeps ?? {}), ...authorityOption() },
            );
            if (res.pendingApproval) {
              return {
                status: 'ok',
                pendingApproval: true,
                ...(res.approval ? { approval: res.approval } : {}),
                ...(res.message ? { message: res.message } : {}),
              };
            }
            return {
              status: 'ok',
              agent: res.agent,
              ...(res.duplicated ? { duplicated: true } : {}),
              count: res.count,
            };
          } catch (err) {
            if (err instanceof QuickCollabClientError) {
              const reason: MCPErrorReason = err.code === QUICK_COLLAB_ERRORS.FORBIDDEN
                || err.code === QUICK_COLLAB_ERRORS.EXTERNAL_SESSION_NOT_ALLOWED
                ? MCP_ERROR_REASONS.SCOPE_FORBIDDEN
                : err.code === QUICK_COLLAB_ERRORS.TARGET_NOT_FOUND
                  ? MCP_ERROR_REASONS.MACHINE_NOT_FOUND
                  : err.code === QUICK_COLLAB_ERRORS.INVALID_REQUEST
                    || err.code === QUICK_COLLAB_ERRORS.LIMIT_EXCEEDED
                    ? MCP_ERROR_REASONS.VALIDATION_FAILED
                    : MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
              return error(reason, err.message);
            }
            return mapCollabError(err);
          }
        },
        [MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_REMOVE]: async (input) => {
          const denied = assertCollabAllowed();
          if (denied) return denied;
          if (!caller.sessionName) {
            return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'Caller session identity is required');
          }
          const args = pickAllowedMcpArgs(input, [
            'agentId',
            'targetServerId',
            'targetSessionKey',
            'alias',
          ]);
          const agentId = stringArg(args, 'agentId');
          const targetServerId = stringArg(args, 'targetServerId');
          const targetSessionKey = stringArg(args, 'targetSessionKey');
          const alias = stringArg(args, 'alias');
          if (!agentId && !targetSessionKey && !alias) {
            return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'agentId, targetSessionKey, or alias is required');
          }
          try {
            const removeFn = deps.quickCollabDeps?.remove ?? clientQuickCollabRemove;
            const res = await removeFn(
              {
                hostSessionKey: caller.sessionName,
                ...(agentId ? { agentId } : {}),
                ...(targetServerId ? { targetServerId } : {}),
                ...(targetSessionKey ? { targetSessionKey } : {}),
                ...(alias ? { alias } : {}),
              },
              { ...(deps.quickCollabDeps?.daemonDeps ?? {}), ...authorityOption() },
            );
            return {
              status: 'ok',
              id: res.id,
              ...(res.removedAlias ? { removedAlias: res.removedAlias } : {}),
              count: res.count,
            };
          } catch (err) {
            if (err instanceof QuickCollabClientError) {
              const reason: MCPErrorReason = err.code === QUICK_COLLAB_ERRORS.FORBIDDEN
                ? MCP_ERROR_REASONS.SCOPE_FORBIDDEN
                : err.code === QUICK_COLLAB_ERRORS.TARGET_NOT_FOUND
                  ? MCP_ERROR_REASONS.MACHINE_NOT_FOUND
                  : err.code === QUICK_COLLAB_ERRORS.INVALID_REQUEST
                    || err.code === QUICK_COLLAB_ERRORS.LIMIT_EXCEEDED
                    ? MCP_ERROR_REASONS.VALIDATION_FAILED
                    : MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
              return error(reason, err.message);
            }
            return mapCollabError(err);
          }
        },
        [MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_SEND]: async (input) => {
          const denied = assertCollabAllowed();
          if (denied) return denied;
          if (!caller.sessionName) {
            return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'Caller session identity is required');
          }
          const args = pickAllowedMcpArgs(input, [
            'targetServerId',
            'targetSessionKey',
            'message',
            'files',
            'alias',
            'all',
            'council',
            'wakeHostOnReply',
            'threadId',
            'closeThread',
          ]);
          const targetServerId = stringArg(args, 'targetServerId');
          const targetSessionKey = stringArg(args, 'targetSessionKey');
          const message = stringArg(args, 'message');
          const files = Array.isArray(args.files)
            ? args.files.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
            : undefined;
          const alias = stringArg(args, 'alias');
          const all = args.all === true;
          const council = args.council === true;
          const wakeHostOnReply = typeof args.wakeHostOnReply === 'boolean' ? args.wakeHostOnReply : undefined;
          const threadId = stringArg(args, 'threadId');
          const closeThread = args.closeThread === true;
          if (args.files !== undefined) {
            if (!Array.isArray(args.files) || args.files.some((entry) => typeof entry !== 'string' || entry.trim().length === 0)) {
              return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'files must be an array of non-empty paths');
            }
            if (args.files.length > COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_FILES_PER_MESSAGE) {
              return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `files exceeds ${COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_FILES_PER_MESSAGE} item limit`);
            }
          }
          if (closeThread) {
            if (!threadId) {
              return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'threadId is required when closeThread=true');
            }
          } else if (all && council) {
            return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'all and council cannot both be true');
          } else if (all || council) {
            if (!message) {
              return error(MCP_ERROR_REASONS.VALIDATION_FAILED, `message is required when ${council ? 'council' : 'all'}=true`);
            }
          } else if (!targetSessionKey || !message) {
            return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'targetSessionKey and message are required');
          }
          const hostSessionKey = caller.sessionName;
          let resolveMainSend: (info: { ok: boolean; threadId?: string }) => void = () => {};
          const mainSendDone = new Promise<{ ok: boolean; threadId?: string }>((resolve) => {
            resolveMainSend = resolve;
          });
          try {
            const daemonDeps = { ...(deps.quickCollabDeps?.daemonDeps ?? {}), ...authorityOption() };
            const sendFn = deps.quickCollabDeps?.send ?? clientQuickCollabSend;
            let hostMessage = message;
            let bodyByServer: Record<string, string> | undefined;
            let snapshotTargets: Array<{ serverId: string; sessionKey: string; alias?: string }> | undefined;
            let relayedAttachments: Awaited<ReturnType<typeof relayCollabSendAttachments>>['relayed'] = [];
            let failedAttachments: Awaited<ReturnType<typeof relayCollabSendAttachments>>['failed'] = [];
            let deferredAttachments: Awaited<ReturnType<typeof relayCollabSendAttachments>>['deferred'] = [];
            if (!closeThread && message && hasPotentialLocalAttachmentRefs(message, files)) {
              const loadCred = daemonDeps.loadCredential ?? loadDaemonCredential;
              const creds = await loadCred().catch(() => null);
              const selfServerId = creds?.serverId?.trim() || '';
              const remoteServerIds = new Set<string>();
              if (all) {
                const listFn = deps.quickCollabDeps?.list ?? clientQuickCollabList;
                const listed = await listFn({ hostSessionKey: caller.sessionName }, daemonDeps);
                const liveMembers = listed.agents.filter((a) => !a.missing);
                if (liveMembers.length === 0) {
                  resolveMainSend({ ok: false });
                  return error(
                    MCP_ERROR_REASONS.MACHINE_NOT_FOUND,
                    'No active quick-collab members found in this window roster',
                  );
                }
                snapshotTargets = liveMembers.map((a) => ({
                  serverId: a.targetServerId,
                  sessionKey: a.targetSessionKey,
                  ...(a.effectiveAlias ? { alias: a.effectiveAlias } : {}),
                }));
                for (const agent of liveMembers) {
                  if (agent.targetServerId && (!selfServerId || agent.targetServerId !== selfServerId)) {
                    remoteServerIds.add(agent.targetServerId);
                  }
                }
              } else if (targetServerId && (!selfServerId || targetServerId !== selfServerId)) {
                remoteServerIds.add(targetServerId);
              }
              if (files && files.length > 0) {
                const localRes = await buildLocalMessageWithFiles(
                  message,
                  files,
                  daemonDeps.allowedFileCheck,
                  undefined,
                  { sessionName: caller.sessionName },
                );
                if (collabUtf8ByteLength(localRes.message) > QUICK_COLLAB_LIMITS.MAX_BODY_BYTES) {
                  resolveMainSend({ ok: false });
                  return error(
                    MCP_ERROR_REASONS.VALIDATION_FAILED,
                    `message with attachment paths exceeds ${QUICK_COLLAB_LIMITS.MAX_BODY_BYTES} byte limit`,
                  );
                }
                hostMessage = localRes.message;
                if (localRes.failed.length > 0) {
                  failedAttachments = failedAttachments.concat(localRes.failed);
                }
              }
              if (remoteServerIds.size > 0) {
                const nextBodyByServer: Record<string, string> = {};
                const sharedLimiter = createConcurrencyLimiter(COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_CONCURRENCY);
                let releaseAllSyncPhases: () => void = () => {};
                const allSyncPhasesDone = new Promise<void>((resolve) => {
                  releaseAllSyncPhases = resolve;
                });
                let perServer;
                try {
                  perServer = await Promise.all(
                    [...remoteServerIds].map(async (remoteServerId) => {
                      const membersOnServer = all
                        ? (snapshotTargets ?? []).filter((t) => t.serverId === remoteServerId)
                        : (targetSessionKey ? [{ serverId: remoteServerId, sessionKey: targetSessionKey }] : []);
                      const relayRes = await relayCollabSendAttachments({
                        targetServer: remoteServerId,
                        targetServerId: remoteServerId,
                        message,
                        files,
                        allowHttpRelay: false,
                        withTransferSlot: sharedLimiter,
                        startAsyncAfter: allSyncPhasesDone,
                        loadCredential: loadCred,
                        sendFileToMachine: deps.quickCollabDeps?.daemonDeps?.sendFileToMachine ?? deps.collabDeps?.sendFileToMachine,
                        fetchImpl: daemonDeps.fetchImpl,
                        ...(caller.participantAuthority ? { initialSharedMachineAuthority: caller.participantAuthority } : {}),
                        loadSharedMachineAuthority: daemonDeps.loadSharedMachineAuthority,
                        refreshSharedMachineAuthority: daemonDeps.refreshSharedMachineAuthority,
                        allowedFileCheck: daemonDeps.allowedFileCheck,
                        deliverAsyncFollowUp: async (followUpMessage) => {
                          const main = await mainSendDone;
                          if (!main.ok) return;
                          const effectiveThreadId = main.threadId ?? threadId;
                          for (const member of membersOnServer) {
                            await sendFn(
                              {
                                hostSessionKey,
                                targetServerId: remoteServerId,
                                targetSessionKey: member.sessionKey,
                                message: followUpMessage,
                                wakeHostOnReply: false,
                                ...(effectiveThreadId ? { threadId: effectiveThreadId } : {}),
                              },
                              daemonDeps,
                            );
                          }
                        },
                      });
                      return { remoteServerId, relayRes };
                    }),
                  );
                } finally {
                  releaseAllSyncPhases();
                }
                for (const { remoteServerId, relayRes } of perServer) {
                  if (collabUtf8ByteLength(relayRes.message) > QUICK_COLLAB_LIMITS.MAX_BODY_BYTES) {
                    resolveMainSend({ ok: false });
                    return error(
                      MCP_ERROR_REASONS.VALIDATION_FAILED,
                      `message with rewritten attachment paths exceeds ${QUICK_COLLAB_LIMITS.MAX_BODY_BYTES} byte limit`,
                    );
                  }
                  nextBodyByServer[remoteServerId] = relayRes.message;
                  relayedAttachments = relayedAttachments.concat(relayRes.relayed);
                  deferredAttachments = deferredAttachments.concat(relayRes.deferred);
                  for (const entry of relayRes.failed) {
                    if (!failedAttachments.some((prev) => prev.sourcePath === entry.sourcePath && prev.reason === entry.reason)) {
                      failedAttachments.push(entry);
                    }
                  }
                }
                if (Object.keys(nextBodyByServer).length > 0) {
                  bodyByServer = nextBodyByServer;
                }
              }
            }
            const res = await sendFn(
              {
                hostSessionKey: caller.sessionName,
                ...(targetServerId ? { targetServerId } : {}),
                ...(targetSessionKey ? { targetSessionKey } : {}),
                ...(hostMessage ? { message: hostMessage } : {}),
                ...(bodyByServer ? { bodyByServer } : {}),
                ...(snapshotTargets ? { targets: snapshotTargets } : {}),
                ...(alias ? { alias } : {}),
                ...(all ? { all: true } : {}),
                ...(council ? { council: true } : {}),
                ...(wakeHostOnReply !== undefined ? { wakeHostOnReply } : {}),
                ...(threadId ? { threadId } : {}),
                ...(closeThread ? { closeThread: true } : {}),
              },
              daemonDeps,
            );
            resolveMainSend({ ok: true, threadId: res.threadId });
            return {
              status: 'ok',
              ...(res.correlationId ? { correlationId: res.correlationId } : {}),
              ...(res.messageId ? { messageId: res.messageId } : {}),
              ...(res.threadId ? { threadId: res.threadId } : {}),
              ...(res.batchId ? { batchId: res.batchId } : {}),
              ...(res.deliveryStatus ? { deliveryStatus: res.deliveryStatus } : {}),
              ...(res.closed ? { closed: true } : {}),
              ...(relayedAttachments.length > 0 ? { relayedAttachments } : {}),
              ...(failedAttachments.length > 0 ? { failedAttachments } : {}),
              ...(deferredAttachments.length > 0 ? { deferredAttachments } : {}),
            };
          } catch (err) {
            resolveMainSend({ ok: false });
            if (err instanceof QuickCollabClientError) {
              const reason: MCPErrorReason = err.code === QUICK_COLLAB_ERRORS.FORBIDDEN
                ? MCP_ERROR_REASONS.SCOPE_FORBIDDEN
                : err.code === QUICK_COLLAB_ERRORS.TARGET_NOT_FOUND
                  || err.code === QUICK_COLLAB_ERRORS.THREAD_NOT_FOUND
                  ? MCP_ERROR_REASONS.MACHINE_NOT_FOUND
                  : err.code === QUICK_COLLAB_ERRORS.INVALID_REQUEST
                    || err.code === QUICK_COLLAB_ERRORS.LIMIT_EXCEEDED
                    || err.code === QUICK_COLLAB_ERRORS.BODY_TOO_LARGE
                    || err.code === QUICK_COLLAB_ERRORS.THREAD_CLOSED
                    ? MCP_ERROR_REASONS.VALIDATION_FAILED
                    : MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
              return error(reason, err.message);
            }
            return mapCollabError(err);
          }
        },
        [MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_VOTE]: async (input) => {
          const denied = assertCollabAllowed();
          if (denied) return denied;
          if (!caller.sessionName) {
            return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'Caller session identity is required');
          }
          const args = pickAllowedMcpArgs(input, [
            'action',
            'question',
            'options',
            'visibility',
            'reviewKind',
            'decisionSummary',
            'objectiveAnchor',
            'timeoutSec',
            'threadId',
            'includeHost',
            'voteId',
            'optionIndex',
            'reason',
          ]);
          const action = stringArg(args, 'action') as (typeof QUICK_COLLAB_VOTE_ACTIONS)[number];
          const options = Array.isArray(args.options)
            ? args.options.filter((item): item is string => typeof item === 'string')
            : undefined;
          const visibility = stringArg(args, 'visibility') as QuickCollabVoteVisibility | undefined;
          const reviewKind = stringArg(args, 'reviewKind') as AdvisoryCouncilReviewKind | undefined;
          const decisionSummary = stringArg(args, 'decisionSummary');
          const objectiveAnchor = stringArg(args, 'objectiveAnchor');
          const timeoutSec = typeof args.timeoutSec === 'number' ? args.timeoutSec : undefined;
          const optionIndex = typeof args.optionIndex === 'number' ? args.optionIndex : undefined;
          const includeHost = typeof args.includeHost === 'boolean' ? args.includeHost : undefined;
          try {
            const res = await executeQuickCollabVoteMcp(
              caller.sessionName,
              {
                action,
                ...(stringArg(args, 'question') ? { question: stringArg(args, 'question') } : {}),
                ...(options ? { options } : {}),
                ...(visibility !== undefined ? { visibility } : {}),
                ...(reviewKind !== undefined ? { reviewKind } : {}),
                ...(decisionSummary !== undefined ? { decisionSummary } : {}),
                ...(objectiveAnchor !== undefined ? { objectiveAnchor } : {}),
                ...(timeoutSec !== undefined ? { timeoutSec } : {}),
                ...(stringArg(args, 'threadId') ? { threadId: stringArg(args, 'threadId') } : {}),
                ...(includeHost !== undefined ? { includeHost } : {}),
                ...(stringArg(args, 'voteId') ? { voteId: stringArg(args, 'voteId') } : {}),
                ...(optionIndex !== undefined ? { optionIndex } : {}),
                ...(stringArg(args, 'reason') ? { reason: stringArg(args, 'reason') } : {}),
              },
              { ...(deps.quickCollabDeps?.daemonDeps ?? {}), ...authorityOption() },
            );
            return { status: 'ok', vote: res.vote as unknown as Record<string, unknown> };
          } catch (err) {
            if (err instanceof QuickCollabClientError) {
              const reason: MCPErrorReason = err.code === QUICK_COLLAB_VOTE_ERRORS.FORBIDDEN || err.httpStatus === 403
                ? MCP_ERROR_REASONS.SCOPE_FORBIDDEN
                : err.code === QUICK_COLLAB_VOTE_ERRORS.NOT_FOUND || err.httpStatus === 404
                  ? MCP_ERROR_REASONS.MACHINE_NOT_FOUND
                  : err.code === QUICK_COLLAB_VOTE_ERRORS.INVALID_REQUEST
                    || err.code === QUICK_COLLAB_VOTE_ERRORS.CLOSED
                    || err.code === QUICK_COLLAB_VOTE_ERRORS.NO_ELIGIBLE_VOTERS
                    || err.code === 'validation_failed'
                    ? MCP_ERROR_REASONS.VALIDATION_FAILED
                    : MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
              return error(reason, err.message);
            }
            return mapCollabError(err);
          }
        },
        [MEMORY_MCP_TOOL_NAMES.ADVISORY_COUNCIL_MANAGE]: async (input) => {
          if (!caller.sessionName) {
            return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'Caller session identity is required');
          }
          if (!deps.manageAdvisoryCouncil) {
            return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'Advisory Council management is unavailable on this daemon');
          }
          const args = pickAllowedMcpArgs(input, ['action', 'templateId', 'slots', 'slotId', 'subSessionName', 'roleLabel', 'roleGuidance', 'sharedIdentity', 'targetSession', 'driftWatchdogMode']);
          const normalized = normalizeAdvisoryCouncilMcpInput(args);
          if (!normalized.ok) {
            return error(MCP_ERROR_REASONS.VALIDATION_FAILED, normalized.message);
          }
          try {
            const result = await deps.manageAdvisoryCouncil(normalized.value);
            if (!result.ok) {
              return error(mapAdvisoryCouncilErrorReason(result), result.message);
            }
            const { ok: _ok, ...rest } = result;
            return { status: 'ok', ...rest } as Record<string, unknown>;
          } catch (err) {
            return error(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, err instanceof Error ? err.message : String(err));
          }
        },
      };
    })(),
  };
  if (deps.invokeDaemonMemoryTool) {
    for (const name of MEMORY_MCP_DAEMON_TOOL_NAMES) {
      handlers[name] = (input) => deps.invokeDaemonMemoryTool!(name, input);
    }
  }
  return wrapHandlers(handlers, caller.sessionName);
}

function wrapHandlers(handlers: Record<MemoryMcpToolName, MemoryMcpToolHandler>, sessionName: string | null): Record<MemoryMcpToolName, MemoryMcpToolHandler> {
  const wrapped = {} as Record<MemoryMcpToolName, MemoryMcpToolHandler>;
  // Keep retired handlers available to the daemon-side direct-call seam so an
  // old client receives the explicit retirement guidance. They are still
  // absent from MEMORY_MCP_TOOL_NAME_LIST and therefore never registered.
  const names = new Set<string>([
    ...MEMORY_MCP_TOOL_NAME_LIST,
    ...RETIRED_SUPERVISION_MCP_TOOL_NAMES,
  ]);
  for (const name of names as Set<MemoryMcpToolName>) {
    wrapped[name] = async (input?: unknown, context?: MemoryMcpToolContext) => {
      try {
        if (isIncognitoSessionName(sessionName)) throw new Error(SESSION_INCOGNITO_MEMORY_DISABLED);
        return await handlers[name](input, context);
      } catch (err) {
        return sanitizeCaughtError(err);
      }
    };
  }
  return wrapped;
}

function isComputerUseImageItem(item: unknown): item is { type: 'image'; data: string; mimeType: string } {
  return Boolean(item)
    && typeof item === 'object'
    && !Array.isArray(item)
    && (item as { type?: unknown }).type === 'image'
    && typeof (item as { data?: unknown }).data === 'string'
    && typeof (item as { mimeType?: unknown }).mimeType === 'string';
}

function stripImagesFromComputerUseResult(
  rawResult: unknown,
  collected: Array<{ type: 'image'; data: string; mimeType: string }>,
  includeImageIndex: boolean,
): unknown {
  if (!rawResult || typeof rawResult !== 'object') return rawResult;
  const computerResult = rawResult as { content?: unknown };
  if (!Array.isArray(computerResult.content)) return rawResult;
  let changed = false;
  const strippedContent = computerResult.content.map((item) => {
    if (!isComputerUseImageItem(item)) return item;
    changed = true;
    const imageIndex = collected.length;
    collected.push(item);
    return includeImageIndex
      ? { type: 'image', mimeType: item.mimeType, attached: true, imageIndex }
      : { type: 'image', mimeType: item.mimeType, attached: true };
  });
  return changed ? { ...(rawResult as Record<string, unknown>), content: strippedContent } : rawResult;
}

function computerUseTopLevelContent(result: ToolResult): CallToolResult['content'] {
  if (result.status !== 'ok') {
    return [{ type: 'text', text: JSON.stringify(result) }];
  }
  const images: Array<{ type: 'image'; data: string; mimeType: string }> = [];

  if ('batch' in result && result.batch === true && Array.isArray(result.results)) {
    const strippedResults = result.results.map((entry) => {
      if (!entry || typeof entry !== 'object' || !('result' in entry) || !entry.result) return entry;
      return {
        ...(entry as Record<string, unknown>),
        result: stripImagesFromComputerUseResult(entry.result, images, true),
      };
    });
    if (images.length === 0) return [{ type: 'text', text: JSON.stringify(result) }];
    return [
      { type: 'text', text: JSON.stringify({ ...result, results: strippedResults }) },
      ...images.map((item) => ({ type: 'image' as const, data: item.data, mimeType: item.mimeType })),
    ];
  }

  if (!('result' in result) || !result.result) {
    return [{ type: 'text', text: JSON.stringify(result) }];
  }
  const strippedSingle = stripImagesFromComputerUseResult(result.result, images, false);
  if (images.length === 0) return [{ type: 'text', text: JSON.stringify(result) }];

  // MCP clients only treat top-level ImageContent as model-visible vision
  // input. Keep the complete typed result in structuredContent, but do not
  // duplicate multi-megabyte base64 into the text block.
  return [
    { type: 'text', text: JSON.stringify({ ...result, result: strippedSingle }) },
    ...images.map((item) => ({ type: 'image' as const, data: item.data, mimeType: item.mimeType })),
  ];
}

function toolResult(result: ToolResult, name?: MemoryMcpToolName): CallToolResult {
  return {
    structuredContent: result,
    content: name === MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL
      ? computerUseTopLevelContent(result)
      : [{ type: 'text', text: JSON.stringify(result) }],
    isError: result.status === 'error',
  };
}

const sendMessageInputSchema = z.object({
  target: z.string().optional().describe('Omit if autoProvision.'),
  message: z.string(),
  emergency: z.boolean().optional().describe('Force-stop if non-append.'),
  enmergency: z.boolean().optional(),
  enmergacy: z.boolean().optional(),
  deliveryMode: z.enum(Object.values(MEMORY_MCP_SEND_DELIVERY_MODES) as [MemoryMcpSendDeliveryMode, ...MemoryMcpSendDeliveryMode[]])
    .optional(),
  files: z.array(z.string()).optional(),
  reply: z.boolean().optional(),
  command: z.boolean().optional().describe('Raw message.trim(); /stop stops.'),
  task: z.object({
    taskId: z.string().optional(), assignmentId: z.string().optional(), topLevelTaskId: z.string().optional(), sliceId: z.string().optional(), classification: z.enum(SUPERVISION_TASK_CLASSIFICATIONS).optional(),
    objective: z.string().optional(), acceptance: z.array(z.string()).optional(), ownedFiles: z.array(z.string()).optional(), sharedFiles: z.array(z.string()).optional(), dependencies: z.array(z.string()).optional(),
    integrationOwner: z.string().optional(), baseRevision: z.string().optional(), currentRevision: z.string().optional(), auditAttemptId: z.string().optional(), auditRevision: z.string().optional(),
    auditPolicy: z.enum(SUPERVISION_TASK_AUDIT_POLICIES).optional(),
    executionPool: z.enum(['primary', 'economy']).optional(),
    autoProvision: z.literal(true).optional().describe('New sub-session until session_close.'),
    requestedExecutionType: z.object({
      capabilityId: z.string(),
      agentType: z.string(),
      providerFamily: z.string(),
      runtimeType: z.enum(['process', 'transport']),
      model: z.string(),
      ccPresetId: z.string().min(1).optional(),
    }).strict().optional(),
  }).strict().optional(),
  identity: z.object({
    content: z.string().optional(),
    filePath: z.string().max(SESSION_IDENTITY_SOURCE_FILE_MAX_CHARS).optional()
      .describe('Rel or abs session file.'),
  }).strict().refine((value) => Boolean(value.content?.trim()) !== Boolean(value.filePath?.trim()), {
    message: 'provide exactly one of content or filePath',
  }).describe('content or filePath; diff never reuses.').optional(),
  audit: z.object({
    kind: z.literal(AGENT_DELEGATION_PURPOSES.SUPERVISION_AUDIT),
    attemptId: z.string().min(1),
    auditedSessionName: z.string().min(1),
    strictCrossVendor: z.literal(true).optional().describe('Cross-vendor only.'),
  }).strict().optional().describe('Needs reply+target.'),
  broadcast: z.boolean().optional(),
  force: z.boolean().optional().describe(CROSS_PROJECT_FORCE_DESCRIPTION),
  idempotencyKey: z.string().optional(),
  clone: z.object({
    kind: z.literal(EXECUTION_CLONE_KIND),
    ephemeral: z.literal(true),
    parentRunId: z.string().min(1),
    parentStage: z.enum(EXECUTION_CLONE_PARENT_STAGES),
  }).strict().optional().describe('Ephemeral clone.'),
});

const schemas = {
  [MEMORY_MCP_TOOL_NAMES.PAIR_TASK_GET]: z.object({ taskId: z.string().optional() }),
  [MEMORY_MCP_TOOL_NAMES.PAIR_TASK_UPDATE]: z.object({ taskId: z.string().optional(), markdown: z.string().optional(), title: z.string().min(1).optional().describe('Brain-only UI title.'), titleViewerUserIds: z.array(z.string().min(1).max(TASK_PAIR_TITLE_ACCESS_MAX_USER_CHARS)).min(1).max(TASK_PAIR_TITLE_ACCESS_MAX_USERS).optional().describe('Brain-only legacy.') }).refine((value) => value.markdown !== undefined || value.title !== undefined || value.titleViewerUserIds !== undefined, { message: 'markdown, title or titleViewerUserIds is required' }),
  [MEMORY_MCP_TOOL_NAMES.PAIR_TASK_CHECK]: z.object({ taskId: z.string().optional(), items: z.array(z.number().int().positive()).describe('1-based item numbers.'), box: z.enum(['implemented', 'audited']), checked: z.boolean() }),
  [MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]: z.object({
    taskId: z.string().optional(),
    action: z.enum(TASK_PAIR_RESOURCE_CLAIM_ACTIONS).optional(),
    resource: z.string().min(1).max(500).optional(),
    mode: z.enum(TASK_PAIR_RESOURCE_MODES).optional(),
    ttlMs: z.number().int().min(TASK_PAIR_RESOURCE_MIN_TTL_MS).max(TASK_PAIR_RESOURCE_MAX_TTL_MS).optional(),
    renew: z.boolean().optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.CALLBACK_UPDATE]: z.object({
    callbackId: z.string().min(1),
    status: z.enum(CALLBACK_UPDATE_STATUSES),
    summary: z.string().min(1).max(CALLBACK_MAX_SUMMARY_CHARS),
    source: z.string().min(1).max(CALLBACK_MAX_SOURCE_CHARS).optional(),
    relatedTaskId: z.string().min(1).max(CALLBACK_MAX_RELATED_TASK_ID_CHARS).optional(),
    metadata: z.record(z.string(), z.unknown()).optional().describe(`JSON <=${CALLBACK_MAX_METADATA_BYTES}B.`),
  }),
  [MEMORY_MCP_TOOL_NAMES.SEARCH_MEMORY]: z.object({
    query: z.string(),
    limit: z.number().int().min(1).max(100).optional(),
    sources: z.array(z.enum(SEARCH_MEMORY_SOURCE_LIST)).max(3).optional(),
    includeKnowledge: z.boolean().optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.LIST_MEMORY_SUMMARIES]: z.object({
    projectionClass: z.enum(['recent_summary', 'durable_memory_candidate']).optional().describe('Default recent_summary.'),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES]: z.object({
    projectionId: z.string().optional(),
    observationId: z.string().optional(),
    ref: z.string().optional().describe('obs:/proj: ref.'),
    kind: z.enum(['projection', 'observation']).optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.ARCHIVE_MEMORY]: z.object({
    projectionId: z.string().optional(),
    ref: z.string().optional().describe('proj: ref.'),
  }),
  [MEMORY_MCP_TOOL_NAMES.RESTORE_MEMORY]: z.object({
    projectionId: z.string().optional(),
    ref: z.string().optional().describe('proj: ref.'),
  }),
  [MEMORY_MCP_TOOL_NAMES.DELETE_MEMORY]: z.object({
    projectionId: z.string().optional(),
    observationId: z.string().optional(),
    ref: z.string().optional().describe('proj:/obs: ref.'),
  }),
  [MEMORY_MCP_TOOL_NAMES.UPDATE_MEMORY]: z.object({
    projectionId: z.string().optional(),
    observationId: z.string().optional(),
    ref: z.string().optional().describe('proj:/obs: ref.'),
    text: z.string(),
  }),
  [MEMORY_MCP_TOOL_NAMES.MEMORY_FEEDBACK]: z.object({
    projectionId: z.string().optional(),
    ref: z.string().optional().describe('proj: ref.'),
    feedback: z.enum(['not_relevant', 'relevant']).describe('not_relevant archives; relevant boosts.'),
    reason: z.string().optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION]: z.object({
    content: z.string(),
    tags: z.array(z.string()).optional(),
    turnId: z.string().optional(),
    idempotencyKey: z.string().optional(),
    replacesRef: z.string().optional().describe('Atomically replaced ref.'),
    targetScope: z.enum(['user_private', 'personal', 'project_shared', 'workspace_shared', 'org_shared']).optional().describe('Default user_private.'),
  }),
  [MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE]: z.object({
    text: z.string(),
    idempotencyKey: z.string().optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.MEMORY_INJECTION_GET]: z.object({}).strict(),
  [MEMORY_MCP_TOOL_NAMES.MEMORY_INJECTION_SET]: z.object({
    enabled: z.boolean(),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_GET]: z.object({
    target: z.string().optional(),
    taskId: z.string().optional(),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]: z.object({
    identityScope: z.enum(SESSION_IDENTITY_SCOPE_LIST).describe(SESSION_IDENTITY_SCOPE_PARAM_DESCRIPTION),
    target: z.string().optional(),
    taskId: z.string().optional(),
    content: z.string().optional(),
    filePath: z.string().optional().describe('Project-rel (user/project) or abs (session/pair).'),
    expectedRevision: z.number().int().nonnegative().optional(),
    all: z.boolean().optional().describe(SESSION_IDENTITY_SET_ALL_PARAM_DESCRIPTION),
    localOverride: z.boolean().optional(),
  }).strict().superRefine((value, context) => {
    if (Boolean(value.content) === Boolean(value.filePath)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'provide exactly one of content or filePath' });
    }
    if (value.localOverride && value.identityScope !== SESSION_IDENTITY_SCOPES.PROJECT) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'localOverride is only supported for project scope' });
    }
  }),
  [MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_CLEAR]: z.object({
    identityScope: z.enum(SESSION_IDENTITY_SCOPE_LIST),
    target: z.string().optional(),
    taskId: z.string().optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
    all: z.boolean().optional(),
    localOverride: z.boolean().optional(),
  }).strict().superRefine((value, context) => {
    if (value.localOverride && value.identityScope !== SESSION_IDENTITY_SCOPES.PROJECT) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'localOverride is only supported for project scope' });
    }
  }),
  [MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_REFRESH]: z.object({
    target: z.string().optional(),
    all: z.boolean().optional(),
    targets: z.array(z.string().trim().min(1)).min(1).max(50).optional(),
  }).strict().superRefine((value, context) => {
    if (value.all && value.targets) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'provide at most one of all or targets' });
    }
    if (value.targets && value.target) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'targets cannot be combined with target' });
    }
  }),
  [MEMORY_MCP_TOOL_NAMES.SESSION_RESTART]: z.object({
    target: z.string().trim().min(1).optional(),
    reset: z.boolean().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
    targets: z.array(z.object({
      target: z.string().trim().min(1),
      reset: z.boolean().optional(),
      idempotencyKey: z.string().trim().min(1).optional(),
    }).strict()).min(1).max(50).optional(),
  }).strict().superRefine((value, context) => {
    if (Boolean(value.target) === Boolean(value.targets)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'provide exactly one of target or targets' });
    }
  }),
  [MEMORY_MCP_TOOL_NAMES.SESSION_CLOSE]: z.object({
    target: z.string().trim().min(1),
    force: z.boolean().optional().describe('Brain only: discard open pair/turn/queue (never unread receipts).'),
    confirmUserCreated: z.boolean().optional().describe('Brain only: user-created session.'),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.SESSION_MODEL]: z.object({
    target: z.string().trim().min(1).optional(),
    model: z.string().trim().max(200).optional(),
    thinking: z.string().trim().max(40).optional(),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.SESSION_RENAME]: z.object({
    target: z.string().trim().min(1).max(COLLAB_LIMITS.MAX_SESSION_CHARS).optional(),
    label: z.union([z.string().max(SESSION_LABEL_MAX_CHARS), z.null()]),
    targetServer: z.string().trim().min(1).max(COLLAB_LIMITS.MAX_SERVER_CHARS).optional(),
    targetServerId: z.string().trim().min(1).max(COLLAB_LIMITS.MAX_SERVER_CHARS).optional(),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.SESSION_PIN]: z.object({
    target: z.string().trim().min(1).max(COLLAB_LIMITS.MAX_SESSION_CHARS).optional(),
    pinned: z.boolean(),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.SESSION_CREATE]: z.object({
    kind: z.enum([SESSION_CREATE_KINDS.MAIN, SESSION_CREATE_KINDS.SUB]).optional(),
    project: z.string().trim().min(1).max(COLLAB_LIMITS.MAX_PROJECT_CHARS).optional(),
    dir: z.string().max(1024).optional(),
    agentType: z.string().trim().min(1).max(64).optional(),
    label: z.union([z.string().max(SESSION_LABEL_MAX_CHARS), z.null()]).optional(),
    model: z.string().trim().min(1).max(200).optional(),
    effort: z.string().trim().min(1).max(40).optional(),
    pin: z.boolean().optional(),
    identity: z.string().superRefine((value, ctx) => {
      const err = sessionIdentityContentError(value, SESSION_IDENTITY_SCOPES.SESSION);
      if (err) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: err });
      }
    }).optional(),
    targetServer: z.string().trim().min(1).max(COLLAB_LIMITS.MAX_SERVER_CHARS).optional(),
    targetServerId: z.string().trim().min(1).max(COLLAB_LIMITS.MAX_SERVER_CHARS).optional(),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_LIST]: z.object({
    includeDisabled: z.boolean().optional(),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_SET]: z.object({
    id: z.string().regex(/^[a-f0-9]{32}$/u).optional(),
    verificationScope: z.enum(VERIFICATION_MACHINE_SCOPE_LIST),
    alias: z.string(),
    kind: z.enum(VERIFICATION_MACHINE_KIND_LIST),
    target: z.string(),
    enabled: z.boolean().optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_REMOVE]: z.object({
    id: z.string().regex(/^[a-f0-9]{32}$/u),
    expectedRevision: z.number().int().nonnegative().optional(),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_VERIFY]: z.object({
    id: z.string().regex(/^[a-f0-9]{32}$/u),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.PEER_AUDIT_REPLY]: z.object({
    taskId: z.string(),
    assignmentId: z.string(),
    attemptId: z.string(),
    revision: z.string(),
    receiptKind: z.enum(['progress', 'final']),
    verdict: z.enum(['PASS', 'REWORK']).optional(),
    findings: z.string(),
    validations: z.array(z.object({
      kind: z.enum(PEER_AUDIT_VALIDATION_KINDS),
      label: z.string(),
      outcome: z.enum(PEER_AUDIT_VALIDATION_OUTCOMES),
      summary: z.string(),
    }).strict()),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.DELEGATION_REPLY]: z.object({
    delegationId: z.string(),
    result: z.string(),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.SEND_LIST_TARGETS]: z.object({
    query: z.string().optional(),
    limit: z.number().int().min(1).max(100).optional(),
    executionPool: z.enum(SUPERVISION_EXECUTION_POOL_KINDS).optional()
      .describe('Omit for all.'),
  }),
  [MEMORY_MCP_TOOL_NAMES.PAIR_LIST]: z.object({
    includeFinished: z.boolean().optional(),
    includeBrief: z.boolean().optional(),
    limit: z.number().int().min(1).max(500).optional(),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.PAIR_GET]: z.object({
    taskId: z.string().min(1),
    includeBrief: z.boolean().optional(),
    eventLimit: z.number().int().min(1).max(200).optional(),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.PAIR_HISTORY]: z.object({
    taskId: z.string().min(1),
    role: z.enum(['executor', 'auditor']).optional(),
    kind: z.enum(['text', 'tool', 'summary']).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.PAIR_DECISION_RECORD]: z.object({
    taskId: z.string().trim().min(1),
    kind: z.enum(['request', 'decision']).optional(),
    round: z.number().int().positive(),
    deliveryRound: z.number().int().positive().optional(),
    question: z.string().max(TASK_PAIR_DECISION_LIMITS.QUESTION).optional(),
    options: z.array(z.object({
      id: z.string().min(1).max(100),
      label: z.string().min(1).max(TASK_PAIR_DECISION_LIMITS.LABEL),
    }).strict()).max(TASK_PAIR_DECISION_LIMITS.OPTIONS).optional(),
    recommendation: z.string().max(TASK_PAIR_DECISION_LIMITS.QUESTION).optional(),
    requestId: z.string().min(1).max(300).optional(),
    selectedOptionId: z.string().min(1).max(100).optional(),
    conclusion: z.string().trim().min(1).max(500),
    summary: z.string().trim().min(1).max(4000),
    related: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
    idempotencyKey: z.string().trim().min(1).max(500).optional(),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.PAIR_DECISION_HISTORY]: z.object({
    taskId: z.string().trim().min(1),
    relatedTaskId: z.string().trim().min(1).optional(),
    taskIds: z.array(z.string().trim().min(1)).min(1).max(2).optional(),
    limit: z.number().int().min(1).max(40).optional(),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.PAIR_PAUSE]: z.object({ taskId: z.string().min(1), mode: z.enum(TASK_PAIR_PAUSE_MODES).optional(), dependsOn: z.array(z.string().min(1)).max(TASK_PAIR_MAX_DEPENDENCIES).optional(), note: z.string().max(2000).optional(), autoResumeSeconds: z.number().int().min(0).max(TASK_PAIR_MAX_AUTO_RESUME_SECONDS).default(TASK_PAIR_AUTO_RESUME_SECONDS_DEFAULT).optional().describe('Manual pause s: 0=off, 180=180s') }),
  [MEMORY_MCP_TOOL_NAMES.PAIR_RESUME]: z.object({ taskId: z.string().min(1) }),
  [MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]: z.object({
    dependsOn: z.array(z.string().min(1)).max(TASK_PAIR_MAX_DEPENDENCIES).optional(),
    taskId: z.string().trim().min(1).optional(),
    title: z.string().trim().min(1),
    brief: z.string().min(1),
    pairIdentity: z.string().trim().min(1).optional(),
    executor: z.string().trim().min(1).optional(),
    auditor: z.string().trim().min(1).describe('Auditor or "none".').optional(),
    executorModel: z.string().trim().min(1).optional(),
    auditorModel: z.string().trim().min(1).optional(),
    createExecutor: z.object({ providerFamily: z.string().trim().min(1).optional(), model: z.string().trim().min(1).optional() }).strict().optional(),
    createAuditor: z.object({ providerFamily: z.string().trim().min(1).optional(), model: z.string().trim().min(1).optional() }).strict().optional(),
    executionPool: z.enum(['primary', 'economy']).describe('"economy" or "primary".').optional(),
    workspace: z.enum(TASK_PAIR_WORKSPACE_REQUESTS).optional(),
    baseCommit: z.string().trim().min(1).optional(),
    executionPoolHandled: z.boolean().describe('Pool check ran.').optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.PAIR_DISPATCH]: z.object({
    taskId: z.string().trim().min(1),
    idempotencyKey: z.string().trim().min(1).optional(),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]: z.object({
    taskId: z.string().trim().min(1),
    action: z.enum(MEMORY_MCP_PAIR_CLOSE_ACTIONS),
    force: z.boolean().optional(),
    accept: z.boolean().optional(),
    output: z.string().trim().min(1).optional(),
    dest: z.string().trim().min(1).optional(),
    integration: z.string().trim().min(1).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN]: z.object({
    taskId: z.string().trim().min(1),
    executor: z.string().trim().min(1).optional(),
    auditor: z.string().trim().min(1).optional(),
    executorModel: z.string().trim().min(1).optional(),
    auditorModel: z.string().trim().min(1).optional(),
    executionPool: z.enum(['primary', 'economy']).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  }).strict().refine((value) => Object.keys(value).some((key) => ['executor', 'auditor', 'executorModel', 'auditorModel', 'executionPool'].includes(key)), { message: 'at least one reassignment field is required' }),
  [MEMORY_MCP_TOOL_NAMES.PAIR_NEXT_ROUND]: z.object({
    taskId: z.string().trim().min(1),
    base: z.string().trim().min(1).optional(),
    note: z.string().trim().min(1).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]: z.object({
    taskId: z.string().trim().min(1),
    verdict: z.enum(['PASS', 'REWORK']),
    blocking: z.string().trim().min(1).optional(),
    p0: z.number().int().nonnegative().optional(),
    p1: z.number().int().nonnegative().optional(),
    p2: z.number().int().nonnegative().optional(),
    p3: z.number().int().nonnegative().optional(),
    p4: z.number().int().nonnegative().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
    reason: z.string().trim().optional(),
    notice: z.string().trim().optional(),
    summary: z.string().trim().optional(),
    findings: z.array(z.record(z.string(), z.unknown())).optional(),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.PAIR_SET_MAX_CONCURRENCY]: z.object({
    maxConcurrency: z.number().int().min(1).max(100),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.PAIR_GET_MAX_CONCURRENCY]: z.object({}).strict(),
  [MEMORY_MCP_TOOL_NAMES.PAIR_WORKSPACE_GC]: z.object({
    dryRun: z.boolean().optional(),
    minAgeHours: z.number().min(0).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.SESSION_TEXT_HISTORY]: z.object({ sessionId: z.string().trim().min(1).optional(), kind: z.enum(SESSION_HISTORY_KINDS).optional(), limit: z.number().int().min(1).max(SESSION_TEXT_HISTORY_MAX_LIMIT).default(SESSION_TEXT_HISTORY_DEFAULT_LIMIT).optional() }).strict(),
  [MEMORY_MCP_TOOL_NAMES.SESSION_RUNTIME_IDENTITY_GET]: z.object({}).strict(),
  [MEMORY_MCP_TOOL_NAMES.SEND_MESSAGE]: sendMessageInputSchema,
  [MEMORY_MCP_TOOL_NAMES.SEND_IM_MESSAGE]: sendMessageInputSchema,
  [MEMORY_MCP_TOOL_NAMES.ASK_USER]: z.object({
    questions: z.array(z.object({
      question: z.string(),
      header: z.string().optional(),
      multiSelect: z.boolean().optional(),
      options: z.array(z.object({
        label: z.string(),
        description: z.string().optional(),
        recommended: z.boolean().optional(),
      }).strict()).optional(),
    }).strict()).describe('Questions to ask.'),
    advisoryCouncil: z.record(z.string(), z.unknown()).optional(),
  }).strict(),
  [MEMORY_MCP_TOOL_NAMES.DESTROY_EXECUTION_CLONE]: z.object({
    target: z.string().describe('result.clone.target.'),
    idempotencyKey: z.string().optional(),
  }),

  [MEMORY_MCP_TOOL_NAMES.SUPERVISION_TASK_START]: z.object({
    taskId: z.string().optional(), topLevelTaskId: z.string().optional(), classification: z.enum(SUPERVISION_TASK_CLASSIFICATIONS).optional(),
    role: z.enum(['coordinator', 'integration_owner', 'implementer', 'auditor']), objective: z.string(), acceptance: z.array(z.string()).optional(),
    scopeFiles: z.array(z.string()).optional(), idempotencyKey: z.string().optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.SUPERVISION_TASK_UPDATE]: z.object({ assignmentId: z.string(), revision: z.string().optional(), auditAttemptId: z.string().optional(), auditRevision: z.string().optional(), verdict: z.string().optional(), blocker: z.string().optional(), externalRunId: z.string().optional(), externalHeadSha: z.string().optional(), externalTaskId: z.string().optional() }),
  [MEMORY_MCP_TOOL_NAMES.SUPERVISION_TASK_FINISH]: legacySupervisionFinishSchema,
  [MEMORY_MCP_TOOL_NAMES.SUPERVISION_INTEGRATION_PREFLIGHT]: integrationPreflightSchema,
  [MEMORY_MCP_TOOL_NAMES.SUPERVISION_INTEGRATION_FINALIZE]: integrationFinalizationSchema,
  [MEMORY_MCP_TOOL_NAMES.SUPERVISION_TASK_FILE_EVENT]: z.object({ assignmentId: z.string(), filePath: z.string(), operation: z.enum(SUPERVISION_TASK_FILE_OPERATIONS), beforeHash: z.string().optional(), afterHash: z.string().optional(), tool: z.string().optional(), source: z.string().optional(), idempotencyKey: z.string().optional() }),
  [MEMORY_MCP_TOOL_NAMES.SEND_STOP]: z.object({
    target: z.string().optional(),
    broadcast: z.boolean().optional(),
    idempotencyKey: z.string().optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.CRON_CREATE_SELF]: z.object({
    cronExpr: z.string().describe(`Min ${MEMORY_MCP_CAPS.CRON_MIN_INTERVAL_MINUTES}m (<${MEMORY_MCP_CAPS.CRON_AGENT_SHORT_INTERVAL_THRESHOLD_MINUTES}m: shortIntervalReason).`),
    shortIntervalReason: z.string().optional().describe(`Required if <${MEMORY_MCP_CAPS.CRON_AGENT_SHORT_INTERVAL_THRESHOLD_MINUTES}m.`),
    message: z.string().describe('Prompt ({{exitCode}}/{{stdout}}/{{stderr}}/{{matchedRules}}/{{logFile}}).'),
    name: z.string().optional().describe(CRON_JOB_NAME_FIELD_DESC),
    timezone: z.string().optional(),
    expiresAt: z.union([z.number(), z.string(), z.null()]).optional().describe('Epoch-ms/ISO.'),
    completionPolicy: z.enum([
      CRON_COMPLETION_POLICY.RECURRING,
      CRON_COMPLETION_POLICY.UNTIL_COMPLETE,
    ]).optional(),
    onlyWhenIdle: z.boolean().optional().describe('Default true.'),
    preCheck: z.object({
      script: z.string().describe('imcodes exec <nodeId> -- <cmd>, from imcodes import Imcodes, $IMCODES_TS_SDK.'),
      cwd: z.string().optional(),
      timeoutMs: z.number().int().min(1000).max(900000).optional().describe('1000..900000 (default 60000).'),
      asyncCallback: z.boolean().optional().describe('Exit 0; POST to $IMCODES_CRON_CALLBACK_URL (Bearer $IMCODES_CRON_CALLBACK_TOKEN).'),
      callbackTimeoutMs: z.number().int().min(60000).max(86400000).optional().describe('60000..86400000 (default 7200000).'),
      triggerOn: z.object({
        nonZeroExit: z.boolean().optional().describe('Default true.'),
        exitCodes: z.array(z.number().int()).optional(),
        timeout: z.boolean().optional().describe('Default true.'),
        nonEmptyOutput: z.boolean().optional().describe('Default false.'),
        outputContains: z.array(z.string()).optional(),
        outputRegex: z.string().optional(),
      }),
    }).optional().describe('deterministic/structured: 0 tokens on OK, wakes on anomaly ({{logFile}}).'),
  }),
  [MEMORY_MCP_TOOL_NAMES.CRON_UPDATE_SELF]: z.object({
    id: z.string(),
    cronExpr: z.string().optional().describe(`Min ${MEMORY_MCP_CAPS.CRON_MIN_INTERVAL_MINUTES}m (<${MEMORY_MCP_CAPS.CRON_AGENT_SHORT_INTERVAL_THRESHOLD_MINUTES}m: shortIntervalReason).`),
    shortIntervalReason: z.string().optional(),
    message: z.string().optional(),
    name: z.string().optional().describe(CRON_JOB_NAME_FIELD_DESC),
    timezone: z.string().optional(),
    expiresAt: z.union([z.number(), z.string(), z.null()]).optional().describe('Epoch-ms/ISO.'),
    completionPolicy: z.enum([
      CRON_COMPLETION_POLICY.RECURRING,
      CRON_COMPLETION_POLICY.UNTIL_COMPLETE,
    ]).optional(),
    onlyWhenIdle: z.boolean().optional(),
    force: z.boolean().optional().describe('For recurring→until_complete.'),
    preCheck: z.record(z.string(), z.unknown()).nullable().optional().describe('Script-first {script,cwd?,timeoutMs?,asyncCallback?,triggerOn} or null.'),
  }),
  [MEMORY_MCP_TOOL_NAMES.CRON_CANCEL_SELF]: z.object({
    id: z.string().optional(),
    name: z.string().optional(),
    all: z.boolean().optional(),
    force: z.boolean().optional().describe('Required for recurring jobs (explicit user request only).'),
  }),
  [MEMORY_MCP_TOOL_NAMES.CRON_PAUSE_SELF]: z.object({ id: z.string() }),
  [MEMORY_MCP_TOOL_NAMES.CRON_RESUME_SELF]: z.object({ id: z.string() }),
  [MEMORY_MCP_TOOL_NAMES.CRON_CREATE]: z.object({
    name: z.string().describe(CRON_JOB_NAME_FIELD_DESC),
    cronExpr: z.string().describe(`Min ${MEMORY_MCP_CAPS.CRON_MIN_INTERVAL_MINUTES}m (<${MEMORY_MCP_CAPS.CRON_AGENT_SHORT_INTERVAL_THRESHOLD_MINUTES}m: shortIntervalReason).`),
    shortIntervalReason: z.string().optional(),
    projectName: z.string().optional(),
    targetRole: z.string().optional().describe('Main role.'),
    targetSessionName: z.string().nullable().optional().describe('deck_<proj>_<role>|deck_sub_*|null.'),
    action: z.record(z.string(), z.unknown()).describe('{type:"command",command,preCheck?}|{type:"send",...} (onlyWhenIdle=true).'),
    timezone: z.string().optional(),
    expiresAt: z.union([z.number(), z.string(), z.null()]).optional().describe('<=90d; future sends only.'),
    completionPolicy: z.enum([
      CRON_COMPLETION_POLICY.RECURRING,
      CRON_COMPLETION_POLICY.UNTIL_COMPLETE,
    ]).optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.CRON_LIST]: z.object({
    projectName: z.string().optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.CRON_UPDATE]: z.object({
    id: z.string(),
    name: z.string().optional().describe(CRON_JOB_NAME_FIELD_DESC),
    cronExpr: z.string().optional().describe(`Min ${MEMORY_MCP_CAPS.CRON_MIN_INTERVAL_MINUTES}m (<${MEMORY_MCP_CAPS.CRON_AGENT_SHORT_INTERVAL_THRESHOLD_MINUTES}m: shortIntervalReason).`),
    shortIntervalReason: z.string().optional(),
    projectName: z.string().optional(),
    targetRole: z.string().optional(),
    targetSessionName: z.string().nullable().optional().describe('deck_<proj>_<role>|deck_sub_*|null.'),
    action: z.record(z.string(), z.unknown()).optional().describe('command/send action.'),
    timezone: z.string().optional(),
    expiresAt: z.union([z.number(), z.string(), z.null()]).optional(),
    completionPolicy: z.enum([
      CRON_COMPLETION_POLICY.RECURRING,
      CRON_COMPLETION_POLICY.UNTIL_COMPLETE,
    ]).optional(),
    force: z.boolean().optional().describe('For recurring→until_complete.'),
  }),
  [MEMORY_MCP_TOOL_NAMES.CRON_DELETE]: z.object({
    id: z.string(),
    force: z.boolean().optional().describe('Required for recurring.'),
  }),
  [MEMORY_MCP_TOOL_NAMES.CRON_PAUSE]: z.object({ id: z.string() }),
  [MEMORY_MCP_TOOL_NAMES.CRON_RESUME]: z.object({ id: z.string() }),
  [MEMORY_MCP_TOOL_NAMES.LIST_MACHINES]: z.strictObject({
    includeOffline: z.boolean().optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE]: z.strictObject({
    machine: machineTargetRuntimeSchema,
    command: z.string(),
    shell: z.enum(REMOTE_EXEC_SHELLS).optional(),
    timeoutMs: z.number().int().min(REMOTE_EXEC_MIN_TIMEOUT_MS).max(REMOTE_EXEC_MAX_TIMEOUT_MS).optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE_LIST]: z.strictObject({
    machine: machineTargetRuntimeSchema,
  }),
  [MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE_STOP]: z.strictObject({
    machine: machineTargetRuntimeSchema,
    workload: z.string().min(1).max(128).optional(),
    all: z.boolean().optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE]: z.strictObject({
    machine: machineTargetRuntimeSchema,
    sourcePath: boundedUtf8String(FILE_TRANSFER_PATH_MAX_BYTES),
  }),
  [MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE]: z.strictObject({
    machine: machineTargetRuntimeSchema,
    sourcePath: boundedUtf8String(FILE_TRANSFER_PATH_MAX_BYTES),
    destinationPath: boundedUtf8String(FILE_TRANSFER_PATH_MAX_BYTES),
    overwrite: z.boolean().optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_DOCS]: z.strictObject({
    topic: z.enum(COMPUTER_USE_DOC_TOPICS),
  }),
  [MEMORY_MCP_TOOL_NAMES.UI_TREE_BLOCKLIST_GET]: z.strictObject({}),
  [MEMORY_MCP_TOOL_NAMES.UI_TREE_BLOCKLIST_SET]: z.strictObject({
    action: z.enum(UI_TREE_BLOCKLIST_ACTION_LIST),
    apps: z.array(z.string()).optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL]: z.strictObject({
    machine: machineTargetRuntimeSchema.optional(),
    machines: z.array(machineTargetRuntimeSchema).min(1).max(COMPUTER_USE_MULTI_MACHINE_MAX_TARGETS).optional(),
    tool: z.enum(COMPUTER_USE_TOOLS),
    arguments: z.record(z.string(), z.unknown()).optional(),
    timeoutMs: z.number().int().min(COMPUTER_USE_MIN_TIMEOUT_MS).max(COMPUTER_USE_SHELL_SESSION1_MAX_TIMEOUT_MS).optional(),
    maxConcurrency: z.number().int().min(1).max(COMPUTER_USE_MULTI_MACHINE_MAX_CONCURRENCY).optional(),
    continueOnError: z.boolean().optional(),
  }).superRefine((value, ctx) => {
    const hasSingle = value.machine !== undefined;
    const hasMulti = value.machines !== undefined;
    if (hasSingle === hasMulti) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [hasSingle ? 'machines' : 'machine'], message: 'provide exactly one of machine or machines' });
    }
    if (value.timeoutMs !== undefined && value.timeoutMs > computerUseMaxTimeoutMs(value.tool)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['timeoutMs'], message: `timeoutMs exceeds the maximum for ${value.tool}` });
    }
    const argsCheck = validateComputerUseArguments(value.tool, value.arguments);
    if (!argsCheck.ok && !isUiTreeBatchPreflightCandidate(value.tool, value.arguments)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['arguments'], message: `invalid computer use arguments (${argsCheck.error})` });
    }
  }),
  [MEMORY_MCP_TOOL_NAMES.CLOUD_DOCS]: z.strictObject({
    args: z.array(z.string()).optional(),
    command: z.string().optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_OPEN]: z.strictObject({
    targetNode: z.string().min(1).max(128),
    targetPort: z.number().int().min(1).max(65_535),
    listenNode: z.string().min(1).max(128).optional(),
    listenPort: z.number().int().min(0).max(65_535).optional(),
    targetHost: z.string().min(1).max(PORT_FORWARD_LIMITS.MAX_HOST_LENGTH).optional(),
    ttlSeconds: z.number().int().min(PORT_FORWARD_LIMITS.MIN_TTL_SECONDS).max(PORT_FORWARD_LIMITS.MAX_TTL_SECONDS).optional(),
    transport: z.enum(PORT_FORWARD_TRANSPORT_PREFS).optional(),
    label: z.string().max(PORT_FORWARD_LIMITS.MAX_LABEL_LENGTH).optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_LIST]: z.strictObject({
    node: z.string().min(1).max(128).optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_CLOSE]: z.strictObject({
    tunnelId: z.string().min(1).max(64).optional(),
    all: z.boolean().optional(),
    node: z.string().min(1).max(128).optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.RENAME_MACHINE]: z.strictObject({
    machine: z.string().min(1).max(128),
    displayName: z.string().min(1).max(MACHINE_DISPLAY_NAME_MAX),
  }),
  [MEMORY_MCP_TOOL_NAMES.SET_MACHINE_REMARK]: z.strictObject({
    machine: z.string().min(1).max(128),
    remark: z.string().nullable(),
  }),
  [MEMORY_MCP_TOOL_NAMES.LIST_MACHINE_GROUPS]: z.strictObject({}),
  [MEMORY_MCP_TOOL_NAMES.ADD_MACHINE_TO_GROUP]: z.strictObject({
    machine: z.string().min(1).max(128),
    teamId: z.string().min(1).max(128).optional(),
    groupName: z.string().min(1).max(120).optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.REMOVE_MACHINE_FROM_GROUP]: z.strictObject({
    machine: z.string().min(1).max(128),
    teamId: z.string().min(1).max(128).optional(),
    groupName: z.string().min(1).max(120).optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.COLLAB_LIST_TARGETS]: z.strictObject({
    project: z.string().min(1).max(COLLAB_LIMITS.MAX_PROJECT_CHARS).optional(),
    sameProjectOnly: z.boolean().optional(),
    server: z.string().min(1).max(COLLAB_LIMITS.MAX_SERVER_CHARS).optional(),
    includeOffline: z.boolean().optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.COLLAB_LIST_TASKS]: z.strictObject({
    project: z.string().min(1).max(COLLAB_LIMITS.MAX_PROJECT_CHARS).optional(),
    sameProjectOnly: z.boolean().optional(),
    includeSelf: z.boolean().optional(),
    server: z.string().min(1).max(COLLAB_LIMITS.MAX_SERVER_CHARS).optional(),
    taskStatus: z.enum(['open', 'all']).optional(),
    limit: z.number().int().min(1).max(COLLAB_LIMITS.MAX_TASK_LIMIT).optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.COLLAB_GET_TASK]: z.strictObject({
    taskId: z.string().min(1).max(COLLAB_LIMITS.MAX_ID_CHARS),
    server: z.string().min(1).max(COLLAB_LIMITS.MAX_SERVER_CHARS).optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.COLLAB_SEND]: z.strictObject({
    targetServer: z.string().min(1).max(COLLAB_LIMITS.MAX_SERVER_CHARS),
    message: boundedUtf8String(COLLAB_LIMITS.MAX_BODY_BYTES).refine((v) => v.trim().length > 0, 'message must be non-empty'),
    targetSession: z.string().min(1).max(COLLAB_LIMITS.MAX_SESSION_CHARS).optional(),
    project: z.string().min(1).max(COLLAB_LIMITS.MAX_PROJECT_CHARS).optional(),
    correlationId: z.string().min(1).max(COLLAB_LIMITS.MAX_ID_CHARS).optional(),
    replyToMessageId: z.string().min(1).max(COLLAB_LIMITS.MAX_ID_CHARS).optional(),
    idempotencyKey: z.string().min(1).max(COLLAB_LIMITS.MAX_ID_CHARS).optional(),
    files: z.array(z.string().min(1)).max(COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_FILES_PER_MESSAGE).optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.COLLAB_SESSION_HISTORY]: z.strictObject({
    targetServer: z.string().min(1).max(COLLAB_LIMITS.MAX_SERVER_CHARS).optional(),
    targetServerId: z.string().min(1).max(COLLAB_LIMITS.MAX_SERVER_CHARS).optional(),
    targetSession: z.string().min(1).max(COLLAB_LIMITS.MAX_SESSION_CHARS).optional(),
    project: z.string().min(1).max(COLLAB_LIMITS.MAX_PROJECT_CHARS).optional(),
    kind: z.enum(SESSION_HISTORY_KINDS).optional(),
    limit: z.number().int().min(1).max(COLLAB_LIMITS.MAX_HISTORY_LIMIT).optional(),
  }).superRefine((value, ctx) => {
    if (!value.targetServer?.trim() && !value.targetServerId?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'targetServer or targetServerId is required',
      });
    }
  }),
  [MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_LIST]: z.strictObject({
    includeCandidates: z.boolean().optional(),
    includeExternal: z.boolean().optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_ADD]: z.strictObject({
    targetSessionKey: z.string().min(1).max(QUICK_COLLAB_LIMITS.MAX_SESSION_KEY_CHARS).optional(),
    targetSession: z.string().min(1).max(QUICK_COLLAB_LIMITS.MAX_SESSION_KEY_CHARS).optional(),
    targetServerId: z.string().min(1).max(QUICK_COLLAB_LIMITS.MAX_SERVER_ID_CHARS).optional(),
    customAlias: z.string().max(QUICK_COLLAB_LIMITS.MAX_ALIAS_CHARS).optional(),
    reason: z.string().superRefine((value, ctx) => {
      const res = validateQuickCollabAddApprovalReason(value);
      if (!res.ok) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: res.message });
      }
    }).optional(),
  }).superRefine((value, ctx) => {
    if (!value.targetSessionKey?.trim() && !value.targetSession?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'targetSessionKey or targetSession is required',
      });
    }
  }),
  [MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_REMOVE]: z.strictObject({
    agentId: z.string().min(1).max(128).optional(),
    targetServerId: z.string().min(1).max(QUICK_COLLAB_LIMITS.MAX_SERVER_ID_CHARS).optional(),
    targetSessionKey: z.string().min(1).max(QUICK_COLLAB_LIMITS.MAX_SESSION_KEY_CHARS).optional(),
    alias: z.string().min(1).max(QUICK_COLLAB_LIMITS.MAX_ALIAS_CHARS).optional(),
  }).superRefine((value, ctx) => {
    if (!value.agentId?.trim() && !value.targetSessionKey?.trim() && !value.alias?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'agentId, targetSessionKey, or alias is required',
      });
    }
  }),
  [MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_SEND]: z.strictObject({
    targetServerId: z.string().min(1).max(QUICK_COLLAB_LIMITS.MAX_SERVER_ID_CHARS).optional(),
    targetSessionKey: z.string().min(1).max(QUICK_COLLAB_LIMITS.MAX_SESSION_KEY_CHARS).optional(),
    message: z.string().min(1).optional(),
    files: z.array(z.string().min(1)).max(COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_FILES_PER_MESSAGE).optional(),
    alias: z.string().max(QUICK_COLLAB_LIMITS.MAX_ALIAS_CHARS).optional(),
    all: z.boolean().optional(),
    council: z.boolean().optional(),
    wakeHostOnReply: z.boolean().optional(),
    threadId: z.string().min(1).max(128).optional(),
    closeThread: z.boolean().optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_VOTE]: z.strictObject({
    action: z.enum(QUICK_COLLAB_VOTE_ACTIONS),
    question: z.string().min(1).max(QUICK_COLLAB_VOTE_LIMITS.MAX_QUESTION_CHARS).optional(),
    options: z.array(z.string().min(1).max(QUICK_COLLAB_VOTE_LIMITS.MAX_OPTION_CHARS)).min(QUICK_COLLAB_VOTE_LIMITS.MIN_OPTIONS).max(QUICK_COLLAB_VOTE_LIMITS.MAX_OPTIONS).optional(),
    visibility: z.enum(QUICK_COLLAB_VOTE_VISIBILITIES).optional(),
    reviewKind: z.enum(ADVISORY_COUNCIL_REVIEW_KINDS).optional(),
    decisionSummary: z.string().max(ADVISORY_COUNCIL_SUMMARY_MAX_CHARS).optional(),
    objectiveAnchor: z.string().max(ADVISORY_COUNCIL_ANCHOR_MAX_CHARS).optional(),
    timeoutSec: z.number().int().min(ADVISORY_COUNCIL_MIN_TIMEOUT_SEC).max(ADVISORY_COUNCIL_MAX_TIMEOUT_SEC).optional(),
    threadId: z.string().min(1).max(128).optional(),
    includeHost: z.boolean().optional(),
    voteId: z.string().min(1).max(128).optional(),
    optionIndex: z.number().int().min(0).optional(),
    reason: z.string().max(QUICK_COLLAB_VOTE_LIMITS.MAX_REASON_CHARS).optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.ADVISORY_COUNCIL_MANAGE]: z.strictObject({
    action: z.enum(ADVISORY_COUNCIL_ACTIONS),
    templateId: z.string().min(1).max(64).optional(),
    slots: z.array(z.record(z.string(), z.unknown())).max(ADVISORY_COUNCIL_MAX_ADVISORS).optional(),
    slotId: z.string().min(1).max(48).optional(),
    subSessionName: z.string().min(1).max(160).optional(),
    roleLabel: z.string().min(1).max(64).optional(),
    roleGuidance: z.string().max(ADVISORY_COUNCIL_INDIVIDUAL_IDENTITY_MAX_CHARS).optional(),
    sharedIdentity: z.string().max(ADVISORY_COUNCIL_SHARED_IDENTITY_MAX_CHARS).optional(),
    targetSession: z.string().min(1).max(160).optional(),
    driftWatchdogMode: z.enum(ADVISORY_DRIFT_WATCHDOG_MODE_LIST as [string, ...string[]]).optional(),
  }),
} as const;

/**
 * Output schemas for the machine tools ONLY. Registering these publishes the
 * shape to the SDK, which validates non-error `structuredContent` against them —
 * catching field/nullable/outcome drift between the shared descriptor and the
 * runtime result. `exitCode` is nullable (signal/spawn failures have no code).
 */
const machineExecToolOutputRuntimeSchema = z.strictObject({
  status: z.literal('ok'),
  outcome: z.enum(REMOTE_EXEC_OUTCOMES),
  ok: z.boolean().optional(),
  exitCode: z.number().int().safe().nullable().optional(),
  stdout: boundedUtf8String(REMOTE_EXEC_MAX_OUTPUT_BYTES).optional(),
  stderr: boundedUtf8String(REMOTE_EXEC_MAX_OUTPUT_BYTES).optional(),
  timedOut: z.boolean().optional(),
  truncated: z.boolean().optional(),
  durationMs: z.number().int().safe().nonnegative().optional(),
  diagnostic: boundedUtf8String(REMOTE_EXEC_MAX_ERROR_BYTES).optional(),
  error: boundedUtf8String(REMOTE_EXEC_MAX_ERROR_BYTES).optional(),
}).superRefine((result, ctx) => {
  const fields = ['ok', 'exitCode', 'stdout', 'stderr', 'timedOut', 'truncated', 'durationMs'] as const;
  const hasAny = fields.some((field) => result[field] !== undefined) || result.error !== undefined;
  if (result.outcome === 'not_dispatched' || result.outcome === 'dispatched_no_result') {
    if (hasAny) ctx.addIssue({ code: 'custom', message: `${result.outcome} forbids command result fields` });
    if (result.outcome === 'not_dispatched' && result.diagnostic !== undefined) {
      ctx.addIssue({ code: 'custom', message: 'not_dispatched forbids diagnostic' });
    }
    return;
  }
  if (result.diagnostic !== undefined) {
    ctx.addIssue({ code: 'custom', message: `${result.outcome} forbids diagnostic` });
  }
  if (!fields.every((field) => result[field] !== undefined)) {
    ctx.addIssue({ code: 'custom', message: `${result.outcome} requires every command result field` });
    return;
  }
  if (result.outcome === 'completed') {
    if (result.ok !== true || result.exitCode === null || result.timedOut !== false || result.error !== undefined) {
      ctx.addIssue({ code: 'custom', message: 'completed result fields are inconsistent' });
    }
    return;
  }
  if (result.ok !== false || result.exitCode !== null || typeof result.error !== 'string' || result.error.length === 0) {
    ctx.addIssue({ code: 'custom', message: `${result.outcome} result fields are inconsistent` });
    return;
  }
  if ((result.outcome === 'node_timeout') !== (result.timedOut === true)) {
    ctx.addIssue({ code: 'custom', message: `${result.outcome} timedOut field is inconsistent` });
  }
});

const machineToolOutputSchemas: Partial<Record<MemoryMcpToolName, z.ZodTypeAny>> = {
  [MEMORY_MCP_TOOL_NAMES.LIST_MACHINES]: z.strictObject({
    status: z.literal('ok'),
    machines: z.array(machineSummaryOutputSchema).max(MACHINE_LIST_MAX_ITEMS),
  }),
  [MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE]: machineExecToolOutputRuntimeSchema,
  [MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE_LIST]: z.strictObject({
    status: z.literal('ok'),
    machine: z.string().min(1),
    workloads: z.array(z.strictObject({
      id: z.string().min(1),
      unit: z.string().min(1).optional(),
      shell: z.string().min(1).optional(),
      commandPreview: z.string(),
      pid: z.number().int().min(1).optional(),
      rssBytes: z.number().int().min(0).optional(),
      elapsedMs: z.number().int().min(0).optional(),
      state: z.enum(REMOTE_EXEC_WORKLOAD_STATES),
      tracked: z.boolean(),
    })),
    liveScopeCount: z.number().int().min(0).optional(),
    maxLiveScopes: z.number().int().min(1).optional(),
    sliceMemoryBytes: z.number().int().min(0).optional(),
    hostTotalRamBytes: z.number().int().min(0).optional(),
    hostAvailableRamBytes: z.number().int().min(0).optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE_STOP]: z.strictObject({
    status: z.literal('ok'),
    machine: z.string().min(1),
    stopped: z.array(z.string()),
    notFound: z.array(z.string()),
  }),
  [MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE]: z.strictObject({
    status: z.literal('ok'),
    machine: z.string().min(1),
    remotePath: boundedUtf8String(FILE_TRANSFER_PATH_MAX_BYTES),
    attachmentId: z.string().min(1).max(128),
    size: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    transport: z.enum([
      MACHINE_FILE_TRANSFER_TRANSPORT.DIRECT,
      MACHINE_FILE_TRANSFER_TRANSPORT.R2_RELAY,
      MACHINE_FILE_TRANSFER_TRANSPORT.RELAY,
    ]),
  }),
  [MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE]: z.strictObject({
    status: z.literal('ok'),
    machine: z.string().min(1),
    destinationPath: boundedUtf8String(FILE_TRANSFER_PATH_MAX_BYTES),
    attachmentId: z.string().min(1).max(128),
    size: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    transport: z.enum([
      MACHINE_FILE_TRANSFER_TRANSPORT.DIRECT,
      MACHINE_FILE_TRANSFER_TRANSPORT.R2_RELAY,
      MACHINE_FILE_TRANSFER_TRANSPORT.RELAY,
    ]),
  }),
  [MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_DOCS]: z.strictObject({
    status: z.literal('ok'),
    topic: z.enum(COMPUTER_USE_DOC_TOPICS),
    text: z.string(),
  }),
  [MEMORY_MCP_TOOL_NAMES.UI_TREE_BLOCKLIST_GET]: z.strictObject({
    status: z.literal('ok'),
    apps: z.array(z.string()),
    defaults: z.array(z.string()),
  }),
  [MEMORY_MCP_TOOL_NAMES.UI_TREE_BLOCKLIST_SET]: z.strictObject({
    status: z.literal('ok'),
    apps: z.array(z.string()),
    added: z.array(z.string()),
    removed: z.array(z.string()),
    defaults: z.array(z.string()),
  }),
  [MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL]: z.strictObject({
    status: z.literal('ok'),
    outcome: z.enum(COMPUTER_USE_OUTCOMES).optional(),
    result: computerUseResultSchema.optional(),
    diagnostic: boundedUtf8String(COMPUTER_USE_MAX_ERROR_BYTES).optional(),
    batch: z.literal(true).optional(),
    summary: z.unknown().optional(),
    results: z.array(z.unknown()).optional(),
  }).superRefine((value, ctx) => {
    if (value.batch === true) {
      if (value.summary === undefined || value.results === undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'batch computer_use_call requires summary and results' });
      }
      if (!computerUseBatchSummarySchema.safeParse(value.summary).success
        || !z.array(computerUseBatchEntrySchema).max(COMPUTER_USE_MULTI_MACHINE_MAX_TARGETS).safeParse(value.results).success) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'invalid batch computer_use_call summary or results' });
      }
      if (value.outcome !== undefined || value.result !== undefined || value.diagnostic !== undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'batch computer_use_call forbids top-level single fields' });
      }
      return;
    }
    if (value.outcome === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'single computer_use_call requires outcome' });
      return;
    }
    if ((value.outcome === 'completed' || value.outcome === 'tool_error') !== (value.result !== undefined)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'computer_use_call outcome/result mismatch' });
    }
    if (value.diagnostic !== undefined && value.outcome !== 'dispatched_no_result') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${value.outcome} forbids diagnostic` });
    }
  }),
  [MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_OPEN]: z.strictObject({
    status: z.literal('ok'),
    tunnelId: z.string().min(1),
    listenNode: z.string().min(1),
    listenNodeId: z.string().min(1).optional(),
    listenHost: z.literal(PORT_FORWARD_LIMITS.LISTEN_HOST),
    listenPort: z.number().int().min(1).max(65_535),
    localEndpoint: z.string().min(1),
    targetNode: z.string().min(1),
    targetNodeId: z.string().min(1).optional(),
    targetHost: z.string().min(1),
    targetPort: z.number().int().min(1).max(65_535),
    transportMode: z.enum(PORT_FORWARD_TRANSPORTS),
    expiresAt: z.number().nonnegative(),
    label: z.string().optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_LIST]: z.strictObject({
    status: z.literal('ok'),
    tunnels: z.array(z.strictObject({
      tunnelId: z.string().min(1),
      listenNode: z.string().min(1),
      listenNodeId: z.string().min(1).optional(),
      listenHost: z.literal(PORT_FORWARD_LIMITS.LISTEN_HOST),
      listenPort: z.number().int().min(1).max(65_535),
      localEndpoint: z.string().min(1),
      targetNode: z.string().min(1),
      targetNodeId: z.string().min(1).optional(),
      targetHost: z.string().min(1),
      targetPort: z.number().int().min(1).max(65_535),
      transportMode: z.enum(PORT_FORWARD_TRANSPORTS),
      activeConnections: z.number().int().nonnegative(),
      bytesSent: z.number().int().nonnegative(),
      bytesReceived: z.number().int().nonnegative(),
      createdAt: z.number().nonnegative(),
      expiresAt: z.number().nonnegative(),
      label: z.string().optional(),
    })).max(PORT_FORWARD_LIMITS.MAX_LIST_TUNNELS),
  }),
  [MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_CLOSE]: z.strictObject({
    status: z.literal('ok'),
    closedCount: z.number().int().nonnegative(),
    closedTunnelIds: z.array(z.string()),
  }),
  [MEMORY_MCP_TOOL_NAMES.RENAME_MACHINE]: z.strictObject({
    status: z.literal('ok'),
    machine: controlledNodeIdRuntimeSchema,
    serverId: z.string().min(1),
    displayName: z.string().min(1),
  }),
  [MEMORY_MCP_TOOL_NAMES.SET_MACHINE_REMARK]: z.strictObject({
    status: z.literal('ok'),
    machine: controlledNodeIdRuntimeSchema,
    serverId: z.string().min(1),
    remark: z.string().nullable(),
  }),
  [MEMORY_MCP_TOOL_NAMES.LIST_MACHINE_GROUPS]: z.strictObject({
    status: z.literal('ok'),
    groups: z.array(z.strictObject({
      id: z.string().min(1),
      name: z.string(),
      role: z.string().min(1),
    })),
  }),
  [MEMORY_MCP_TOOL_NAMES.ADD_MACHINE_TO_GROUP]: z.strictObject({
    status: z.literal('ok'),
    machine: controlledNodeIdRuntimeSchema,
    serverId: z.string().min(1),
    teamId: z.string().min(1),
    groupName: z.string().optional(),
    member: z.literal(true),
  }),
  [MEMORY_MCP_TOOL_NAMES.REMOVE_MACHINE_FROM_GROUP]: z.strictObject({
    status: z.literal('ok'),
    machine: controlledNodeIdRuntimeSchema,
    serverId: z.string().min(1),
    teamId: z.string().min(1),
    groupName: z.string().optional(),
    member: z.literal(false),
  }),
  [MEMORY_MCP_TOOL_NAMES.COLLAB_LIST_TARGETS]: z.strictObject({
    status: z.literal('ok'),
    sameProjectOnly: z.boolean(),
    selfServer: z.record(z.string(), z.unknown()).nullable().optional(),
    servers: z.array(z.record(z.string(), z.unknown())),
  }),
  [MEMORY_MCP_TOOL_NAMES.COLLAB_LIST_TASKS]: z.strictObject({
    status: z.literal('ok'),
    sameProjectOnly: z.boolean(),
    tasks: z.array(z.record(z.string(), z.unknown())),
  }),
  [MEMORY_MCP_TOOL_NAMES.COLLAB_SEND]: z.strictObject({
    status: z.literal('ok'),
    deliveryStatus: z.enum([COLLAB_SEND_OUTCOMES.DISPATCHED, COLLAB_SEND_OUTCOMES.QUEUED_OFFLINE]),
    messageId: z.string().min(1),
    correlationId: z.string().min(1),
    toServerId: z.string().min(1),
    toSession: z.string().min(1),
    deduplicated: z.boolean().optional(),
    relayedAttachments: z.array(z.record(z.string(), z.unknown())).optional(),
    failedAttachments: z.array(z.record(z.string(), z.unknown())).optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.COLLAB_SESSION_HISTORY]: z.strictObject({
    status: z.literal('ok'),
    targetServerId: z.string().min(1),
    targetServerName: z.string().min(1),
    sessionName: z.string().min(1),
    kind: z.enum(SESSION_HISTORY_KINDS),
    requested: z.number().int().min(1),
    count: z.number().int().min(0),
    truncated: z.boolean().optional(),
    messages: z.array(z.record(z.string(), z.unknown())).optional(),
    items: z.array(z.record(z.string(), z.unknown())).optional(),
    events: z.array(z.record(z.string(), z.unknown())).optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_LIST]: z.strictObject({
    status: z.literal('ok'),
    agents: z.array(z.record(z.string(), z.unknown())),
    candidates: z.record(z.string(), z.unknown()).optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_ADD]: z.strictObject({
    status: z.literal('ok'),
    agent: z.record(z.string(), z.unknown()).optional(),
    duplicated: z.boolean().optional(),
    count: z.number().int().min(0).optional(),
    pendingApproval: z.boolean().optional(),
    approval: z.record(z.string(), z.unknown()).optional(),
    message: z.string().optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_REMOVE]: z.strictObject({
    status: z.literal('ok'),
    id: z.string().min(1),
    removedAlias: z.string().optional(),
    count: z.number().int().min(0),
  }),
  [MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_SEND]: z.strictObject({
    status: z.literal('ok'),
    correlationId: z.string().min(1).optional(),
    messageId: z.string().min(1).optional(),
    threadId: z.string().min(1).optional(),
    batchId: z.string().min(1).optional(),
    deliveryStatus: z.enum(['delivered', 'queued', 'failed']).optional(),
    closed: z.boolean().optional(),
    relayedAttachments: z.array(z.record(z.string(), z.unknown())).optional(),
    failedAttachments: z.array(z.record(z.string(), z.unknown())).optional(),
  }),
  [MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_VOTE]: z.strictObject({
    status: z.literal('ok'),
    vote: z.record(z.string(), z.unknown()),
  }),
  [MEMORY_MCP_TOOL_NAMES.ADVISORY_COUNCIL_MANAGE]: z.object({
    status: z.literal('ok'),
  }).passthrough(),
} as const;

/** Descriptors advertised for a node of the given role (controlled excludes FULL-only tools). */
export function listMemoryMcpToolDescriptors(role: NodeRole = NODE_ROLE.FULL) {
  return advertisedMcpToolNames(role).map((name) => MEMORY_MCP_TOOL_CONTRACTS[name]);
}

export function registerMemoryMcpTools(
  server: McpServer,
  caller: McpRuntimeCaller,
  deps: MemoryMcpToolDeps = {},
): ReadonlyMap<string, RegisteredTool> {
  const handlers = withPairsLegacyTools(caller.sessionName, createMemoryMcpToolHandlers(caller, deps), deps.legacyToolForwarder);
  installMcpErrorResultBoundary(server);
  const registered = new Map<string, RegisteredTool>();
  // Role-gate the advertised surface: a controlled node never registers the
  // FULL-only machine tools, so its daemon.hello / tools/list excludes them (10.12).
  for (const name of advertisedMcpToolNames(deps.nodeRole ?? NODE_ROLE.FULL)) {
    const contract = MEMORY_MCP_TOOL_CONTRACTS[name];
    const outputSchema = name === MEMORY_MCP_TOOL_NAMES.LIST_MACHINES
      ? z.strictObject({
          status: z.literal('ok'),
          machines: z.array(machineSummaryOutputSchema).max(resolveMachineListMaxItems()),
        })
      : machineToolOutputSchemas[name];
    registered.set(name, server.registerTool(name, {
      description: contract.description,
      inputSchema: schemas[name],
      // Machine tools publish an output schema so the SDK validates structuredContent
      // shape/nullable/outcome against the shared descriptor (catches drift).
      ...(outputSchema ? { outputSchema } : {}),
    }, async (args: unknown, extra: RequestHandlerExtra<ServerRequest, ServerNotification>) => {
      const progressToken = extra._meta?.progressToken;
      const context: MemoryMcpToolContext = { signal: extra.signal };
      if (name === MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE && progressToken !== undefined) {
        context.onProgress = async (chunk) => {
          if (extra.signal.aborted) return;
          await extra.sendNotification({
            method: 'notifications/progress',
            params: {
              progressToken,
              progress: chunk.seq + 1,
              message: `[${chunk.stream}] ${chunk.chunk}`,
            },
          }).catch(() => {});
        };
      }
      return toolResult(await handlers[name](args, context), name);
    }));
  }
  return registered;
}

// ---------------------------------------------------------------------------
// Alias MCP tools — full CRUD (resolve_alias / list_aliases / save_alias /
// delete_alias).
//
// Aliases are a separate, precise, server-stored, USER-SCOPED reference store,
// deliberately distinct from memory: memory is fuzzy/recall-ranked; an alias
// resolves to an exact value the user typed. Agents can READ (resolve one value
// / list metadata + search) and WRITE (save = create/edit upsert, delete). The
// server (source of truth, scoped to the daemon's bound owner user via the
// existing daemon→server auth) validates every write authoritatively with the
// SAME shared validators as the web app — the agent cannot bypass them. The web
// app remains the human CRUD surface; these tools give agents parity.
// ---------------------------------------------------------------------------

/** Injectable deps for the alias read tools (tests bypass the network here). */
export interface AliasMcpToolDeps {
  aliasClientOptions?: AliasMcpClientOptions;
  resolveAlias?: typeof aliasMcpResolve;
  listAliases?: typeof aliasMcpList;
  upsertAlias?: typeof aliasMcpUpsert;
  deleteAlias?: typeof aliasMcpDelete;
}

const ALIAS_MCP_TOOL_NAME_LIST: readonly AliasMcpToolName[] = [
  ALIAS_MCP_TOOLS.RESOLVE,
  ALIAS_MCP_TOOLS.LIST,
  ALIAS_MCP_TOOLS.SAVE,
  ALIAS_MCP_TOOLS.DELETE,
] as const;

const ALIAS_MCP_TOOL_DESCRIPTIONS: Readonly<Record<AliasMcpToolName, string>> = {
  [ALIAS_MCP_TOOLS.RESOLVE]:
    'Resolve exact case-sensitive NFC alias (not memory; missing -> found:false).',
  [ALIAS_MCP_TOOLS.LIST]:
    'Search/list alias metadata only (use resolve_alias for values).',
  [ALIAS_MCP_TOOLS.SAVE]:
    'Upsert alias name to value (overwrites; server-validated; value omitted).',
  [ALIAS_MCP_TOOLS.DELETE]:
    'Delete alias by name (missing -> deleted:false).',
} as const;

const aliasSchemas: Record<AliasMcpToolName, z.ZodTypeAny> = {
  [ALIAS_MCP_TOOLS.RESOLVE]: z.object({
    name: z.string(),
  }),
  [ALIAS_MCP_TOOLS.LIST]: z.object({
    query: z.string().optional(),
  }),
  [ALIAS_MCP_TOOLS.SAVE]: z.object({
    name: z.string().describe('NFC [A-Za-z0-9._-], <=20 cp.'),
    value: z.string().describe('Nonempty, <=500 cp, no NUL.'),
    description: z.string().optional(),
    tags: z.array(z.string()).optional().describe('<=10 tags, <=30 chars.'),
  }),
  [ALIAS_MCP_TOOLS.DELETE]: z.object({
    name: z.string(),
  }),
};

export function createAliasMcpToolHandlers(
  _caller: McpRuntimeCaller,
  deps: AliasMcpToolDeps = {},
): Record<AliasMcpToolName, MemoryMcpToolHandler> {
  const resolveAlias = deps.resolveAlias ?? aliasMcpResolve;
  const listAliases = deps.listAliases ?? aliasMcpList;
  const upsertAlias = deps.upsertAlias ?? aliasMcpUpsert;
  const deleteAlias = deps.deleteAlias ?? aliasMcpDelete;
  const options = deps.aliasClientOptions ?? {};

  const handlers: Record<AliasMcpToolName, MemoryMcpToolHandler> = {
    [ALIAS_MCP_TOOLS.RESOLVE]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['name']);
      const name = stringArg(args, 'name');
      if (!name) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'name is required');
      // `resolveAlias` returns a not-found result (never throws) for missing names.
      return await resolveAlias(name, options) as unknown as ToolResult;
    },
    [ALIAS_MCP_TOOLS.LIST]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['query']);
      const query = stringArg(args, 'query');
      const result = await listAliases(options, query);
      if (result.status !== 'ok') return result as unknown as ToolResult;
      // METADATA-ONLY: never expose alias `value` in a bulk listing — a single
      // list_aliases call would otherwise dump every plaintext value into the
      // agent's context/memory. `resolve_alias` is the only value path.
      return { status: 'ok', aliases: result.aliases.map(toAliasMetadata) } as unknown as ToolResult;
    },
    [ALIAS_MCP_TOOLS.SAVE]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['name', 'value', 'description', 'tags']);
      const name = stringArg(args, 'name');
      if (!name) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'name is required');
      const description = stringArg(args, 'description');
      const rawTags = (args as Record<string, unknown>).tags;
      const tags = Array.isArray(rawTags)
        ? rawTags.filter((t): t is string => typeof t === 'string')
        : undefined;
      // The server re-validates name/value/description/tags authoritatively and
      // rejects invalid input; we never pre-trust the agent-supplied value.
      const result = await upsertAlias(
        {
          name,
          value: stringArg(args, 'value') ?? '',
          ...(description !== undefined ? { description } : {}),
          ...(tags !== undefined ? { tags } : {}),
        },
        options,
      );
      if (result.status !== 'ok') return result as unknown as ToolResult;
      // Return metadata of the saved record — never re-echo the value the agent set.
      return { status: 'ok', saved: true, alias: toAliasMetadata(result.alias) } as unknown as ToolResult;
    },
    [ALIAS_MCP_TOOLS.DELETE]: async (input) => {
      const args = pickAllowedMcpArgs(input, ['name']);
      const name = stringArg(args, 'name');
      if (!name) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'name is required');
      // `deleteAlias` returns deleted:false (not an error) for a missing name.
      return await deleteAlias(name, options) as unknown as ToolResult;
    },
  };

  const wrapped = {} as Record<AliasMcpToolName, MemoryMcpToolHandler>;
  for (const name of ALIAS_MCP_TOOL_NAME_LIST) {
    wrapped[name] = async (input?: unknown) => {
      try {
        return await handlers[name](input);
      } catch (err) {
        return sanitizeCaughtError(err);
      }
    };
  }
  return wrapped;
}

export function registerAliasMcpTools(
  server: McpServer,
  caller: McpRuntimeCaller,
  deps: AliasMcpToolDeps = {},
): ReadonlyMap<string, RegisteredTool> {
  const handlers = createAliasMcpToolHandlers(caller, deps);
  const registered = new Map<string, RegisteredTool>();
  for (const name of ALIAS_MCP_TOOL_NAME_LIST) {
    registered.set(name, server.registerTool(name, {
      description: ALIAS_MCP_TOOL_DESCRIPTIONS[name],
      inputSchema: aliasSchemas[name],
    }, async (args: unknown) => toolResult(await handlers[name](args))));
  }
  return registered;
}
