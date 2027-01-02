import { extractCronExecutionId, extractCronScheduleId, readCronRunTimelineProjection, type CronRunTimelineProjection } from '../../shared/cron-types.js';
import { SESSION_MODEL_APPLIED } from '../../shared/session-model-control.js';
import {
  ASK_CANCEL_OUTCOMES,
  resolveAskQuestionKey,
  type AskCancelOutcome,
} from '../../shared/ask-answer.js';
import { isAutoLoginCapableAgentType } from '../../shared/provider-auth.js';
import { getActiveServerLink } from '../daemon/active-server-link.js';
import { providerAuthManager } from '../daemon/provider-auth-manager.js';
import { AGY_SDK_PROVIDER_ID, AGY_NATIVE_START_NOT_ATTEMPTED } from '../../shared/agy-agent.js';
import { AGY_ACP_SESSION_RPC_TIMEOUT_MS } from './providers/agy-acp.js';
import { resolveAcpSessionRpcTimeoutMs } from './providers/kimi-sdk.js';
import { queuedPairWakeAllowed } from '../daemon/task-pairs/wake-authority.js';
import { getCachedNonDeveloperMode } from '../daemon/supervisor-defaults-cache.js';
import * as identityResolver from '../daemon/session-identity-resolver.js';
import type { IdentityAuthorizationSnapshot } from '../daemon/session-identity-resolver.js';
import { identityPromptHash } from '../util/identity-prompt-hash.js';
import {
  allocateTurnAuthorityIssueSeq,
  captureTurnAuthorityFence,
  summarizeSdkTurnOrigins,
  type SdkTurnOriginSummary,
  type TurnAuthorityFence,
} from '../daemon/shared-machine-authority-context.js';
import { withMemoryMcpSessionEnv } from './providers/getDefaultMcpServers.js';
import { buildBundledNodeToolchainEnvOverrides } from '../util/bundled-npm.js';
import { onConfirmedProviderStop } from './provider-stop-confirmation.js';
import { transportQueueSnapshotToPayload } from '../../shared/transport-queue-wire.js';
import { TRANSPORT_STOP_QUEUE_OUTCOMES, TRANSPORT_STOP_QUEUE_TIMEOUT_MS } from '../../shared/transport-queue-types.js';
import { TRANSPORT_APPEND_FALLBACK_REASONS, readQueueDeliveryPolicy, type TransportAppendFallbackReason } from '../../shared/session-send-delivery.js';
import {
  CHAT_MESSAGE_ORIGINS,
  USER_MESSAGE_ORIGIN_FIELDS,
  classifyUserMessageOrigin,
  isChatMessageOrigin,
  type ChatMessageOrigin,
} from '../../shared/chat-message-origin.js';
import { isUserTriggeredTurnEntry } from '../daemon/session-user-trigger-state.js';
import {
  buildTargetMachinePreamble,
  extractTargetMachineNodeIdFromPreamble,
  extractTargetMachinePreamble,
  stripTargetMachinePreambles,
} from '../../shared/machine-reference.js';
import { IMCODES_AUTOMATIC_COMPACTION_ENABLED } from '../../shared/automatic-compaction.js';
import { createHash, randomUUID } from 'node:crypto';
import type { SessionRecord } from '../store/session-store.js';
import type { AliasSendAudit } from '../../shared/alias-types.js';
import type { SessionRuntime } from './session-runtime.js';
import { ADVISORY_COUNCIL_L1_SOURCE } from '../../shared/advisory-council-drift.js';
import {
  activateSilentDriftAdvisorTurn,
  deactivateSilentDriftAdvisorTurn,
} from '../daemon/advisory-council-drift-capture.js';
import { RUNTIME_TYPES } from './session-runtime.js';
import type { AgentStatus } from './detect.js';
import type { AgentMessage, MessageDelta } from '../../shared/agent-message.js';
import type { TransportProvider, ProviderCapabilities, ProviderActiveWorkSnapshotOptions, ProviderActiveTurnDeliveryKind, ProviderCancelOrigin, ProviderDelegationNotification, ProviderError, ProviderRolloutCompletionReconcileOptions, SessionConfig, SessionInfoUpdate, ProviderStatusUpdate, ProviderUsageUpdate, ToolCallEvent, SdkTurnLostRecoveryPhase, SdkTurnLostReplayDecision } from './transport-provider.js';
import { BACKGROUND_SUBAGENT_WAKE_MODES, PROVIDER_ACTIVE_TURN_DELIVERY_KINDS, PROVIDER_CANCEL_ORIGINS, PROVIDER_ERROR_CODES, SDK_TURN_LOST_RECOVERY_PHASES, SDK_TURN_LOST_RECOVERY_STATUS } from './transport-provider.js';
import { shouldRetryProviderErrorWithBackoff } from '../../shared/provider-error-classifier.js';
import { CAPACITY_RETRY_LOG_EVERY_ATTEMPTS, CAPACITY_RETRY_SUCCESS_AFTER_MS, capacityRetryDelayMs } from '../../shared/capacity-retry.js';
import type { ApprovalRequest } from './transport-provider.js';
import {
  NATIVE_AGENT_ADMISSION_MODES,
  NATIVE_AGENT_FENCES,
  readNativeAgentAdmissionMode,
  type NativeAgentAdmissionMode,
  type NativeAgentFence,
} from '../../shared/native-collaboration-policy.js';
import type { TransportEffortLevel } from '../../shared/effort-levels.js';
import {
  SESSION_CONTROL_TIMELINE_REASON_USER_COMPACT,
  SESSION_CONTROL_TIMELINE_STATE_COMPACTING,
  SESSION_CONTROL_METADATA_COMMAND_FIELD,
  SESSION_COMPACT_COMMAND,
  isSessionCompactCommandText,
  isSlashControlCommandText,
  shouldResetTransportPreferenceContextForSessionControl,
} from '../../shared/session-control-commands.js';
import type { TransportAttachment } from '../../shared/transport-attachments.js';
import {
  buildCodexLifecycleTerminalMetadata,
  evaluateProviderSnapshot,
  isProviderSnapshotNonBlockingForStoppedGeneration,
  normalizeActivityGeneration,
  readSdkTurnLostRecoveryMetadata,
  sameActivityGeneration,
  SDK_TURN_LOST_RECOVERY_REASON,
  type ProviderSnapshotEvaluation,
  type ActivityDrainMetadata,
  type ActivityGeneration,
  type ProviderActiveWorkSnapshot,
  type SdkTurnLostRecoveryMetadata,
  type SessionActivityBusyReason,
  type ToolTerminalReason,
  type ToolTerminalStatus,
} from '../../shared/session-activity-types.js';
import {
  SharedContextDispatchError,
  composeStartupMemoryArtifact,
  dispatchSharedContextSend,
  resolveTransportDispatchAuthority,
  stripUnauthorizedCloudSkillDocs,
  stripUnauthorizedExternalMcpExtensions,
} from './transport-runtime-assembly.js';
import type {
  ContextFreshness,
  ContextAuthorityDecision,
  ContextNamespace,
  SharedScopePolicyOverride,
  TransportMemoryRecallArtifact,
  TransportMemoryRecallItem,
} from '../../shared/context-types.js';
import type { MemoryContextTimelinePayload, MemoryContextTimelinePreferenceItem } from '../shared/timeline/types.js';
import { buildMemoryContextTimelinePayload, buildMemoryContextStatusPayload } from '../daemon/memory-context-timeline.js';
import { appendTransportEvent } from '../daemon/transport-history.js';
import { timelineEmitter } from '../daemon/timeline-emitter.js';
import { resolveSessionContextWindow } from '../daemon/session-context-window.js';
import {
  buildSdkSubagentWakePrompt,
  isBackgroundedSdkSubagentTool,
  isSdkSubagentToolDetail,
  SDK_SUBAGENT_WAKE_CLIENT_MESSAGE_PREFIX,
  type SdkSubagentDetail,
} from '../../shared/sdk-subagent-status.js';
import { type MemorySearchResultItem } from '../context/memory-search.js';
import { searchLocalMemorySemanticFrontOfTurn } from '../context/memory-recall-client.js';
import { getContextStoreClient } from '../store/context-store-worker-client.js';
import { isTemplatePrompt, isTemplateOriginSummary, isImperativeCommand } from '../../shared/template-prompt-patterns.js';
import { applyRecallCapRule } from '../../shared/memory-scoring.js';
import {
  filterRecentlyInjected,
  recordRecentInjection,
  clearRecentInjectionHistory,
} from '../context/recent-injection-history.js';
import {
  commitSummarySyncReservation,
  reserveUnsyncedSummaryFingerprints,
  rollbackSummarySyncReservation,
  recordSyncedSummaryFingerprints,
  type SummarySyncReservation,
} from '../context/summary-sync-history.js';
import {
  collectRecentSummarySyncCandidates,
  fingerprintRecentSummary,
  recentSummaryFingerprintsFromItems,
  resolveSummarySyncSourceKind,
} from '../context/summary-sync.js';
import {
  buildRelatedPastWorkText,
  buildStartupCloudSkillDocsText,
  buildStartupProjectMemoryText,
} from '../../shared/memory-recall-format.js';
import { isMemoryInjectionEnabled } from '../context/memory-injection-toggle.js';
import { isMemoryDaemonEnabled } from '../store/memory-daemon-switch.js';
import { attachMemoryShortRefs } from '../context/memory-recall-refs.js';
import { getContextModelConfig } from '../context/context-model-config.js';
import { CROSS_VENDOR_HANDOFF_DEFAULTS, type CrossVendorHandoffPack } from '../../shared/cross-vendor-handoff.js';
import { PREFERENCE_CONTEXT_END, PREFERENCE_CONTEXT_START } from '../../shared/preference-ingest.js';
import {
  SUPERVISION_CONTRACT_PREAMBLE_END,
  SUPERVISION_CONTRACT_PREAMBLE_START,
  SUPERVISION_CONTRACTS_IN_FORCE_REFERENCE,
  SUPERVISION_TRANSPORT_CONFIG_KEY,
  TRANSPORT_CONFIG_UI_LOCALE_KEY,
  isAuditModeEnabled,
  isAutomaticSupervisionEnabled,
  type SessionSupervisionSnapshot,
} from '../../shared/supervision-config.js';
import { normalizeStrictUiLocaleTag } from '../../shared/ui-locale.js';
import { clampUserSessionText } from '../../shared/user-session-text-caps.js';
import { resolveRuntimeAuthoredContext, getSharedContextRuntimeCredentials } from '../context/shared-context-runtime.js';
import { ackPendingMemoryDelta, getSessionImportantMemorySnapshot, type ImportantMemoryResetReason } from '../context/important-memory-injection.js';
import { ackPendingKnowledgeDelta, resetSessionKnowledgeState } from '../context/knowledge-mounts-injection.js';
import {
  reconcileKnowledgeSessionForTurn,
  registerResumedKnowledgeSessionForRuntime,
  resolveKnowledgeDocsPrefixForSession,
} from '../daemon/knowledge-mounts-sync.js';
import { COMBINED_IDENTITY_AND_MEMORY_MAX_TOKENS, estimateMemoryTokens } from '../../shared/important-memory.js';
import { KNOWLEDGE_MOUNT_L0_MAX_TOKENS } from '../../shared/knowledge-mounts.js';
import {
  registerResumedImportantMemorySessionForRuntime,
  resolveImportantMemoryPrefixForSession,
} from '../daemon/important-memory-sync.js';
import {
  BOOTSTRAP_BACKEND_FETCH_TIMEOUT_MS,
  buildExpectedCloudSkillDocsBinding,
  buildTransportStartupMemory,
  fetchTurnScopedCloudSkillDocs,
  type TransportContextBootstrap,
} from './runtime-context-bootstrap.js';
import {
  CLOUD_SKILL_DOCS_CACHE_TTL_MS,
  readCloudSkillDocsCacheEpoch,
} from '../daemon/cloud-docs-mcp-client.js';
import {
  buildExpectedExternalMcpExtensionsBinding,
  hasExternalMcpHintInStartupArtifact,
  readExternalMcpHintCacheEpoch,
  reconcileExternalMcpHintDecision,
  type ExternalMcpHintActorDeliveryState,
  type PendingExternalMcpHintCommit,
} from '../daemon/external-mcp-catalog-hint.js';
import { EXTERNAL_MCP_HINT_FETCH_TIMEOUT_MS } from '../../shared/external-mcp-hint.js';
import {
  collectCloudSkillDocScopeItemIds,
  type CloudSkillDocIndexResponse,
  type CloudSkillDocsActorDeliveryState,
  type CloudSkillDocsBinding,
  type CloudSkillDocsThreadScope,
} from '../../shared/cloud-docs.js';
import { hasRevokedCloudSkillDocItemsForActiveAppend } from '../../shared/cloud-docs-append.js';
import logger from '../util/logger.js';
import { incrementCounter } from '../util/metrics.js';
import type { SharedActorEnvelope } from '../../shared/tab-sharing.js';
import { getTransportQueueStore } from '../daemon/transport-queue-store.js';
import { resolveTaskPairPromptEngineState } from '../daemon/task-pairs/engine.js';
import { resolveTaskPairTurnCwd } from '../daemon/task-pairs/turn-cwd.js';
import { type TaskPairEngineState } from '../../shared/task-pair.js';
import type { DiscardTransportQueueStateResult, LegacyQueueOwnershipEvidence, QueueRecipientIdentity } from '../daemon/transport-queue-store.js';
import type { QueueDeliveryFact, QueueDropReason, QueuePlacement, QueueSnapshot, QueueSupervisionAdmission, QueueSupervisionReference } from '../../shared/transport-queue-types.js';
import type { PeerAuditCompletedTurnEvidence } from '../../shared/peer-audit.js';
import { getTransportContextBudgetMs, readBoundedTimeoutMs } from './transport-context-budget.js';
import { withTimeoutOutcome } from '../util/timeout-outcome.js';
import {
  getResendEntries,
  notifyCollabResendCancelled,
  notifyCollabResendScrubbed,
  notifyQuickCollabMirrorRestored,
  RESEND_EXPIRY_MS,
} from '../daemon/transport-resend-queue.js';
import {
  parseQuickCollabMirrorContext,
  parseQuickCollabWakeupCoverage,
  type QuickCollabMirrorContext,
  type QuickCollabWakeupCoverage,
} from '../../shared/quick-collab-agents.js';
import {
  hasUnseenQuickCollabHostActivity,
  markQuickCollabHostActivitySeen,
  prepareQuickCollabHostActivityPreamble,
  type PreparedQuickCollabHostActivity,
} from '../daemon/quick-collab-host-context.js';
import { notifyRootTreeBusyReleased } from '../daemon/shared-machine-authority-context.js';
import {
  clearPreEvaluatedParticipantToolDecisions,
  evaluateParticipantToolAccess,
  getParticipantToolTurnEpoch,
} from '../daemon/participant-privacy-guard.js';
import { getSession } from '../store/session-store.js';
import { isAskQuestionToolName, resolveAskQuestionToolCall } from '../../shared/ask-question-normalize.js';

function isAskQuestionToolEvent(tool: Pick<ToolCallEvent, 'name' | 'input'>): boolean {
  return isAskQuestionToolName(tool.name) || resolveAskQuestionToolCall(tool.name, tool.input) !== null;
}

/**
 * Mirrors transport-relay's `readyToSurface` rule so runtime tracks whether a
 * tool call genuinely surfaced a user-visible question card (and can survive a
 * generic `tool` error that closes the row while the relay keeps the card alive
 * as `nonBlocking: true`).
 */
function isSurfacedAskQuestionEvent(tool: Pick<ToolCallEvent, 'name' | 'input' | 'status'>): boolean {
  const resolved = resolveAskQuestionToolCall(tool.name, tool.input);
  if (!resolved || resolved.questions.length === 0) return false;
  return tool.status !== 'running' || resolved.canonicalToolName === 'ask_question';
}
import { MEMORY_MCP_PROVIDER_ID } from '../../shared/memory-ws.js';
import type { InteractiveQuestionAnswerer } from './pending-question-registry.js';

function extractCollabMessageIdFromSharedActor(sharedActor?: SharedActorEnvelope): string | undefined {
  const actionId = sharedActor?.actionId;
  return typeof actionId === 'string' && actionId.startsWith('collab-') && actionId.length > 'collab-'.length
    ? actionId.slice('collab-'.length)
    : undefined;
}

export { getTransportContextBudgetMs };
import {
  AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES,
  AGENT_DELEGATION_NOTIFICATION_RESULTS,
  isDelegationUnsupportedControlText,
  type AgentDelegationNotificationResult,
} from '../../shared/agent-delegation.js';
import {
  MEMORY_MCP_SEND_DELIVERY_MODES,
  type MemoryMcpSendDeliveryMode,
} from '../../shared/memory-mcp-contracts.js';

export interface PendingTransportMessage {
  clientMessageId: string;
  /** User-visible task text, without daemon-rendered memory/context preambles. */
  text: string;
  /**
   * Agent-bound text after alias expansion (A′). When set it is what the provider
   * receives (and what enters runtime history); `text` stays the ORIGINAL marker
   * text used for every human-facing timeline `user.message`. Absent ⇒ no alias
   * expansion happened and `text` is delivered verbatim.
   */
  providerText?: string;
  /**
   * Alias send audit anchor (names + SHA-256, never plaintext). Rides the queued
   * entry so a message dispatched after a drain, a reconnect, or a daemon
   * restart still projects the anchor onto its final timeline `user.message` —
   * without it, only immediately-sent messages were auditable.
   */
  aliasAudit?: AliasSendAudit;
  /**
   * Who authored this message (shared/chat-message-origin.ts). Rides the queued
   * entry like `aliasAudit`, so a daemon or agent message projected after a
   * drain, a reconnect or a restart is not rendered as the human's input.
   */
  messageOrigin?: ChatMessageOrigin;
  /** Provider-visible per-turn context rendered through the shared context preamble path. */
  messagePreamble?: string;
  /** Canonical 10-digit controlled nodeId targeted by this queued message (prevents cross-target merging). */
  targetMachineNodeId?: string;
  /** Cross-server collaboration messageId awaiting provider admission. */
  collabMessageId?: string;
  /** Durable 1-hop quick-collab reply mirror context preserved across requeue & restart. */
  quickCollabMirror?: QuickCollabMirrorContext;
  /** Durable self-host wakeup coverage committed only when the provider accepts the wakeup. */
  quickCollabWakeupCoverage?: QuickCollabWakeupCoverage;
  /** @internal: drop cleanly if the active turn ends before native steering admission (never start an idle turn). */
  busyOnlySteering?: true;
  attachments?: TransportAttachment[];
  /** Server-authored share actor for attribution only; never injected into provider prompts. */
  sharedActor?: SharedActorEnvelope;
  /** @internal: opaque server-signed device authority; never exposed in public projections/prompts. */
  sharedMachineAuthority?: string;
  /** @internal: opaque server-signed owner-turn device authority; never exposed in public projections/prompts. */
  ownerMachineAuthority?: string;
  /** @internal: daemon-local monotonic turn-authority admission sequence for out-of-order append resolution. */
  authorityIssueSeq?: number;
  /** @internal: this logical user event has already been written to the timeline. */
  timelineCommitted?: boolean;
  /** @internal: this logical user event has already been written to runtime history. */
  historyCommitted?: boolean;
  /** @internal: retain provider-native append intent across the pre-send startup window. */
  deliveryMode?: MemoryMcpSendDeliveryMode;
  appendFallbackReason?: TransportAppendFallbackReason;
  /** @internal: distinguishes a human queue steer from an MCP append. */
  activeTurnDeliveryKind?: ProviderActiveTurnDeliveryKind;
  /** @internal: internal source tag (e.g. `council_l1`) carried across queue/append/turn boundaries. */
  originSource?: string;
  /** @internal: private peer-audit queue ownership; excluded from public snapshots. */
  peerAudit?: {
    contractVersion: string;
    attemptHash: string;
  };
  /** @internal: private completed-delegation notification; excluded from public snapshots and memory recall. */
  delegationReply?: {
    delegationId: string;
  };
  /**
   * @internal: command-mode send (shared/send-command-mode.ts). Delivered as
   * exactly this text: no per-turn memory/identity/preamble enrichment, and it
   * is dispatched alone rather than merged with neighbouring queued messages.
   */
  commandMode?: true;
  /**
   * @internal: emergency steering message. Dispatched alone at the head of the
   * queue, never merged with neighbouring queued messages.
   */
  emergency?: true;
  /** @internal: explicit human ask.answer reply; allowed across pending-question append fences. */
  askAnswer?: true;
  /** @internal: distinguishes async-card replies from active control replies; excluded from public snapshots. */
  askAsyncAnswer?: true;
  /** @internal: explicit ask.question toolUseId answered by this queued/drained entry; excluded from public snapshots. */
  askToolUseId?: string;
  /** @internal: explicit ask.question eventId answered by this queued/drained entry; excluded from public snapshots. */
  askQuestionEventId?: string;
  /** @internal: explicit ask.answer commandId correlated with this queued/drained entry; excluded from public snapshots. */
  askAnswerCommandId?: string;
  /** @internal: deferred because an interactive question was pending; must stay in FIFO until the turn ends. */
  askQuestionBlocked?: true;
  /** @internal: human entry originally requested append before ask-question deferral; restored on resolution. */
  restoreAppendAfterAsk?: true;
  /** @internal: internal/external append deferred across ask_question; stays isolated even when messageOrigin is USER. */
  askDeferredInternal?: true;
  /** @internal: immutable original deliveryMode captured on ask_question deferral for exact replay idempotency. */
  askOriginalDeliveryMode?: MemoryMcpSendDeliveryMode | null;
  /** @internal: immutable original activeTurnDeliveryKind captured on ask_question deferral for exact replay idempotency. */
  askOriginalActiveTurnDeliveryKind?: ProviderActiveTurnDeliveryKind | null;
  /** @internal: single-shot runtime auto-nudge for missed interactive question tool calls; excluded from public snapshots. */
  askQuestionAutoNudge?: true;
  /** @internal: daemon-owned lifecycle authority, never inferred from text. */
  supervisionReference?: QueueSupervisionReference;
  /** @internal: exact resend lease already transferred into this runtime. */
  queueHandoff?: TransportQueueHandoffOwnership;
  /** @internal: dynamic system contract registration; never exposed publicly. */
  registeredSystemContract?: {
    contractId: string;
    signature: string;
    body: string;
  };
  /** @internal: prevents capacity eviction across requeues, active-append retries, and restart recovery; excluded from public snapshots. */
  nonEvictable?: true;
  /** @internal: keeps queued entry exempt from TTL expiry while waiting for idle/reconnect. */
  noExpiry?: true;
  /** @internal: comparable occurrence order timestamp so late older cron callbacks never overwrite newer queued fires. */
  cronOrder?: number;
  /** @internal: canonical queue commandId (e.g. `cron:<scheduleId>:...`) for coalescing and non-expiry. */
  commandId?: string;
  /** @internal: optional cron timeline card emitted once when a queued cron actually delivers. */
  cronRun?: CronRunTimelineProjection;
}

export interface CronTransportDeliveredHookEvent {
  sessionName: string;
  clientMessageId: string;
  scheduleId: string;
  executionId?: string;
  /** True only for command crons that expect an assistant reply collector; false for structured send deliveries. */
  hasCronRun?: boolean;
}

export interface CronTransportSupersededHookEvent {
  sessionName: string;
  clientMessageId: string;
  scheduleId: string;
  executionId?: string;
}

let cronTransportDeliveredHook: ((event: CronTransportDeliveredHookEvent) => void) | null = null;
let cronTransportSupersededHook: ((event: CronTransportSupersededHookEvent) => void) | null = null;

export function setCronTransportDeliveredHook(
  hook: ((event: CronTransportDeliveredHookEvent) => void) | null,
): void {
  cronTransportDeliveredHook = hook;
}

export function setCronTransportSupersededHook(
  hook: ((event: CronTransportSupersededHookEvent) => void) | null,
): void {
  cronTransportSupersededHook = hook;
}

export type ExternalAppendResult = 'sent' | 'queued' | 'appended' | 'stale' | 'retry' | 'unsupported';

export type TransportQueueAdmissionDecision = QueueSupervisionAdmission;

function normalizeQueueAdmissionDecision(
  decision: boolean | TransportQueueAdmissionDecision,
): TransportQueueAdmissionDecision {
  if (decision === true || decision === 'authorized') return 'authorized';
  if (decision === 'retry') return 'retry';
  return 'stale';
}

export type AppendQueuedMessagesResult =
  | {
      status: 'delivered';
      /** Mixed native batches publish irreversible admissions before the next batch. */
      projectionCommitted?: true;
      entries: PendingTransportMessage[];
      queueSnapshot: QueueSnapshot;
      deliveryFacts: QueueDeliveryFact[];
    }
  // No turn was actually active (it already settled — completed, failed, hit
  // the send-start timeout, was stopped, or the provider crashed/restarted)
  // by the time this append was processed. The session-level queue is not
  // bound to any one turn: rather than fail with a stale "already finished"
  // error and leave the queue stuck, the pending queue was dispatched as a
  // fresh turn instead.
  | { status: 'dispatched_as_new_turn' }
  // The provider reported the in-turn append target gone, but this runtime
  // still owns a dispatch that has not settled (for example it is waiting for
  // provider admission), so a second turn must not be started now. The rows
  // stay in the FIFO untouched and drain through the normal settle path as soon
  // as that dispatch ends -- this is a successful hand-off to the session-level
  // queue, not a failure.
  | { status: 'deferred' }
  | { status: 'stale' | 'rejected' | 'retry' | 'unsupported' | 'not_found' | 'attachments_unsupported' | 'control_unsupported' };

type SdkTurnLostRecoveryAttemptStatus =
  | 'detected'
  | 'recovering'
  | 'awaiting_replacement_activity'
  | 'recovered'
  | 'failed';

interface SdkTurnLostRecoveryAttemptState {
  metadata: SdkTurnLostRecoveryMetadata;
  correlationId: string;
  replayEntryIds: string[];
  sourceGeneration: ActivityGeneration;
  status: SdkTurnLostRecoveryAttemptStatus;
  expectedReplacementDispatchId?: number;
  expectedReplacementGeneration?: ActivityGeneration;
  providerAccepted: boolean;
}

function publicPendingEntry(entry: PendingTransportMessage): PendingTransportMessage {
  const publicEntry: PendingTransportMessage = { ...entry };
  delete publicEntry.timelineCommitted;
  delete publicEntry.historyCommitted;
  delete publicEntry.deliveryMode;
  delete publicEntry.appendFallbackReason;
  delete publicEntry.activeTurnDeliveryKind;
  // RV-B: the expanded alias value (`providerText`) and the per-turn
  // `messagePreamble` are secret agent-bound material. The public projection
  // feeds diagnostics / status snapshots / UI / the onDrain callback — none of
  // which must ever expose them. The `*ForResend` getters intentionally keep
  // full material for internal resend preservation only.
  delete publicEntry.providerText;
  delete publicEntry.messagePreamble;
  delete publicEntry.targetMachineNodeId;
  delete publicEntry.sharedMachineAuthority;
  delete publicEntry.ownerMachineAuthority;
  delete publicEntry.authorityIssueSeq;
  // `aliasAudit` deliberately survives: it holds only referenced names and a
  // hash, and the onDrain consumer needs it to anchor the final user.message.
  delete publicEntry.peerAudit;
  delete publicEntry.delegationReply;
  delete publicEntry.originSource;
  delete publicEntry.quickCollabWakeupCoverage;
  delete publicEntry.busyOnlySteering;
  delete publicEntry.commandMode;
  delete publicEntry.emergency;
  delete publicEntry.askAnswer;
  delete publicEntry.askAsyncAnswer;
  delete publicEntry.askToolUseId;
  delete publicEntry.askQuestionEventId;
  delete publicEntry.askAnswerCommandId;
  delete publicEntry.askQuestionBlocked;
  delete publicEntry.restoreAppendAfterAsk;
  delete publicEntry.askDeferredInternal;
  delete publicEntry.askOriginalDeliveryMode;
  delete publicEntry.askOriginalActiveTurnDeliveryKind;
  delete publicEntry.askQuestionAutoNudge;
  delete publicEntry.supervisionReference;
  delete publicEntry.queueHandoff;
  delete publicEntry.registeredSystemContract;
  delete publicEntry.nonEvictable;
  delete publicEntry.noExpiry;
  delete publicEntry.cronOrder;
  delete publicEntry.cronRun;
  delete publicEntry.commandId;
  return publicEntry;
}

function drainPendingEntry(entry: PendingTransportMessage): PendingTransportMessage {
  const drained = publicPendingEntry(entry);
  if (typeof entry.askToolUseId === 'string' && entry.askToolUseId) {
    drained.askToolUseId = entry.askToolUseId;
  }
  if (typeof entry.askQuestionEventId === 'string' && entry.askQuestionEventId) {
    drained.askQuestionEventId = entry.askQuestionEventId;
  }
  if (typeof entry.askAnswerCommandId === 'string' && entry.askAnswerCommandId) {
    drained.askAnswerCommandId = entry.askAnswerCommandId;
  }
  if (typeof entry.originSource === 'string' && entry.originSource) {
    drained.originSource = entry.originSource;
  }
  return drained;
}

export interface TransportSendMetadata {
  sharedActor?: SharedActorEnvelope;
  /** Cross-server collaboration messageId awaiting provider admission. */
  collabMessageId?: string;
  /** Durable 1-hop quick-collab reply mirror context preserved across requeue & restart. */
  quickCollabMirror?: QuickCollabMirrorContext;
  /** Durable self-host wakeup coverage committed only when the provider accepts the wakeup. */
  quickCollabWakeupCoverage?: QuickCollabWakeupCoverage;
  /** @internal: drop cleanly if the active turn ends before native steering admission (never start an idle turn). */
  busyOnlySteering?: true;
  /** @internal: opaque server-signed device authority for this exact shared turn. */
  sharedMachineAuthority?: string;
  /** @internal: opaque server-signed owner-turn device authority for this exact owner turn. */
  ownerMachineAuthority?: string;
  /** @internal: daemon-local monotonic turn-authority admission sequence captured when the command entered daemon. */
  authorityIssueSeq?: number;
  /**
   * Agent-bound text after alias expansion (A′). When present the provider (and
   * runtime history) receive this text while the timeline keeps the ORIGINAL
   * `message`. Absent ⇒ `message` is delivered verbatim.
   */
  providerText?: string;
  /** Alias send audit anchor to project onto this message's timeline event. */
  aliasAudit?: AliasSendAudit;
  /** Author of a non-human message, projected onto its eventual timeline event. */
  messageOrigin?: ChatMessageOrigin;
  /** Internal source tag (e.g. `council_l1`) preserved on the active turn. */
  originSource?: string;
  /**
   * Where to place this message when a provider turn is already active.
   * `front` is reserved for out-of-band dialog answers (ask.answer):
   * they must be delivered before ordinary queued user messages, otherwise
   * the provider-side question window can time out while the answer sits at
   * the tail of the FIFO queue.
   */
  queuePlacement?: 'normal' | 'front';
  /** @internal: set when replaying entries that already have a visible user.message. */
  timelineCommitted?: boolean;
  /** @internal: set when replaying entries that already exist in runtime history. */
  historyCommitted?: boolean;
  /** @internal: provider-native delivery requested before the live query exists. */
  deliveryMode?: MemoryMcpSendDeliveryMode;
  /** @internal: preserved append fallback reason across resend handoff. */
  appendFallbackReason?: TransportAppendFallbackReason;
  /** @internal: exact provider notification kind for a native active-turn append. */
  activeTurnDeliveryKind?: ProviderActiveTurnDeliveryKind;
  /** @internal: marks a persisted queued row as an ephemeral peer-audit brief. */
  peerAudit?: {
    contractVersion: string;
    attemptHash: string;
  };
  /** @internal: marks a provider/runtime-native delegation completion. */
  delegationReply?: {
    delegationId: string;
  };
  /** @internal: command-mode send, delivered verbatim (see PendingTransportMessage.commandMode). */
  commandMode?: true;
  /** @internal: emergency steering send, delivered alone without merging into other queued messages. */
  emergency?: true;
  /** @internal: explicit human ask.answer reply; allowed across pending-question append fences. */
  askAnswer?: true;
  /** @internal: marks an async-card answer that must stay queued on blocking providers when another synchronous wait is open. */
  askAsyncAnswer?: true;
  /** @internal: explicit ask.question toolUseId answered by this queued/drained entry. */
  askToolUseId?: string;
  /** @internal: explicit ask.question eventId answered by this queued/drained entry. */
  askQuestionEventId?: string;
  /** @internal: explicit ask.answer commandId correlated with this queued/drained entry. */
  askAnswerCommandId?: string;
  /** @internal: force/preserve ask-question deferral into plain FIFO even if the question closes immediately after boundary rejection. */
  askQuestionBlocked?: true;
  /** @internal: preserve human append intent across ask-question deferral/replay. */
  restoreAppendAfterAsk?: true;
  /** @internal: preserve internal/external isolation across ask-question deferral/replay. */
  askDeferredInternal?: true;
  /** @internal: preserve immutable original deliveryMode across ask-question deferral/replay. */
  askOriginalDeliveryMode?: MemoryMcpSendDeliveryMode | null;
  /** @internal: preserve immutable original activeTurnDeliveryKind across ask-question deferral/replay. */
  askOriginalActiveTurnDeliveryKind?: ProviderActiveTurnDeliveryKind | null;
  /** @internal: single-shot runtime auto-nudge for a missed ask_question tool call in the preceding turn. */
  askQuestionAutoNudge?: true;
  /** @internal: daemon-owned lifecycle authority revalidated before provider admission. */
  supervisionReference?: QueueSupervisionReference;
  /** @internal: existing durable lease transferred by drainResend. */
  queueHandoff?: TransportQueueHandoffOwnership;
  /** @internal: full contract body retained only for provider-thread registration/replay. */
  registeredSystemContract?: {
    contractId: string;
    signature: string;
    body: string;
  };
  /** @internal: canonical 10-digit controlled nodeId for batch-boundary splitting. */
  targetMachineNodeId?: string;
  /** @internal: prevents capacity eviction across requeues, active-append retries, and restart recovery. */
  nonEvictable?: true;
  /** @internal: keeps queued entry exempt from TTL expiry while waiting for idle/reconnect. */
  noExpiry?: true;
  /** @internal: comparable occurrence order timestamp so late older cron callbacks never overwrite newer queued fires. */
  cronOrder?: number;
  /** @internal: canonical queue commandId (e.g. `cron:<scheduleId>:...`) for coalescing and non-expiry. */
  commandId?: string;
  /** @internal: optional cron timeline card emitted once when a queued cron actually delivers. */
  cronRun?: CronRunTimelineProjection;
}

const MISSED_ASK_TOOL_NAME_RE = /\b(?:ask_user|ask_question|AskUserQuestion|request_user_input)\b/gu;
const ASK_USER_MCP_PROVIDER_IDS: ReadonlySet<string> = new Set([
  MEMORY_MCP_PROVIDER_ID.KIMI_SDK,
  MEMORY_MCP_PROVIDER_ID.QODER_SDK,
  MEMORY_MCP_PROVIDER_ID.CURSOR_HEADLESS,
  MEMORY_MCP_PROVIDER_ID.QWEN,
  MEMORY_MCP_PROVIDER_ID.DEEPSEEK_HARNESS,
  MEMORY_MCP_PROVIDER_ID.MUSE_CODE_SDK,
]);
const MISSED_ASK_ZH_COMMITMENT_RE = /(?:我(?:现在|这就|马上|来|先|将|将会|会|准备|正要|要去|立刻)?|(?:现在|下面|接下来)(?:我)?(?:直接|马上|就|会|将会|将)?)(?:为你|给你|向你)?(?:直接|先|再)?\s*(?:使用|用|通过|调用|发起|发出|发送|发给|发个|发)\s*(?:交互提问工具\s*)?$/u;
const MISSED_ASK_ZH_ACTION_CONTEXT_RE = /(?:我(?:现在|这就|马上|来|先|将|将会|会|准备|正要|要去|立刻)?|现在|下面|接下来)/u;
const MISSED_ASK_ZH_SUFFIX_RE = /^\s*(?:给你|为你|发给你|发送|发出|让你选|请你选|给你确认|发起提问|确认一下)/u;
const MISSED_ASK_EN_COMMITMENT_RE = /(?:^|[\s(])(?:I(?:'ll|'m|\s+am|\s+will|\s+shall)?(?:\s+(?:now|just|directly|go\s+ahead\s+and|going\s+to))?|let\s+me|let's|now)\s+(?:[a-z]+\s+){0,4}?(?:call|calling|invoke|invoking|send|sending|use|using|via|through|trigger|triggering)\s+(?:the\s+)?$/iu;
const MISSED_ASK_CLAUSE_EXCLUSION_RE = /(?:未|没有|没|漏|不会|不用|不再|不调用|不通过|不发送|不发起|不发出|不发|不是|不要|无需|不必|不能|无法|没法|可能|也许|或许|如果|若|当|如何|怎么|为何|为什么|昨天|刚才|已经|之前|曾|测试过|调用过|发过|失败|报错|可以|可|应该|应当|需要|必须|能够|助手|模型|系统|without|never|didn't|did\s+not|failed\s+to|forget\s+to|forgot\s+to|how\s+to|why\s|should\s+not|don't|do\s+not|\b(?:can|could|may|might|would|should|assistant|model|system)\b)/iu;
const MISSED_ASK_OPTION_LINE_RE = /^(?:[-*•]\s*)?(?:\d{1,2}[.)、]|[A-D][.)、:：])\s+\S/u;
const MISSED_ASK_RECOMMENDED_BULLET_RE = /^(?:[-*•]\s+).*(?:\(Recommended\)|（推荐）|\(推荐\))/iu;
const MISSED_ASK_STRONG_CHOICE_PROMPT_RE = /(?:请选择|选哪|你选|选择哪|请(?:你|您)?(?:从.*)?(?:选择|挑选|决定)|(?:你|您)(?:想|要|打算|更倾向|倾向)(?:选|用|采用|如何|怎么)?.*?(?:哪(?:一?个|一种|种|项)|(?:怎样|怎么|如何)[？?])|哪(?:一?个|一种|种|项)方案[？?]|请(?:回复|告知|告诉我).{0,10}(?:选择|编号|序号|选项|方案)|回复\s*[12AB]\s*(?:或|\/)|please\s+(?:choose|select|pick)|which\s+(?:one|option|approach|way|do\s+you\s+(?:want|prefer)|would\s+you\s+like)|choose\s+(?:one|between|from|an?\s+option)|select\s+(?:one|an?\s+option)|pick\s+(?:one|an?\s+option)|reply\s+with\s+(?:your\s+choice|option\s*[12AB]?|1\s+or\s+2|a\s+or\s+b))/iu;
const MISSED_ASK_CONFIRM_CHOICE_RE = /(?:请确认|confirm\s+which)/iu;
const MISSED_ASK_RECOMMENDED_MARKER_RE = /(?:\(Recommended\)|（推荐）|\(推荐\)|[?？]\s*$)/iu;

/**
 * Lightweight, high-precision detector for assistant turns on interactive main sessions
 * that ended with explicit options or unfulfilled interactive-tool narration without
 * invoking `ask_question` / `AskUserQuestion` / `request_user_input`.
 */
export function detectMissedAskQuestionTurn(text: string): boolean {
  if (!text || !text.trim()) return false;
  if (text.includes('<!-- IMCODES_TASK')) return false;

  const withoutCode = text
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/~~~[\s\S]*?~~~/gu, ' ')
    .replace(/`[^`\n]*`/gu, ' ')
    .trim();
  if (!withoutCode) return false;

  const narrationTail = withoutCode.slice(-500);
  for (const clause of narrationTail.split(/[。！？!?\n;；，,]+/u)) {
    if (!clause.trim()) continue;
    if (MISSED_ASK_CLAUSE_EXCLUSION_RE.test(clause)) continue;
    MISSED_ASK_TOOL_NAME_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = MISSED_ASK_TOOL_NAME_RE.exec(clause)) !== null) {
      const before = clause.slice(0, match.index);
      const after = clause.slice(match.index + match[0].length);
      if (
        MISSED_ASK_ZH_COMMITMENT_RE.test(before)
        || (MISSED_ASK_ZH_ACTION_CONTEXT_RE.test(before) && MISSED_ASK_ZH_SUFFIX_RE.test(after))
        || MISSED_ASK_EN_COMMITMENT_RE.test(before)
      ) {
        return true;
      }
    }
  }

  const tailLines = withoutCode.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean).slice(-16);
  const optionIndices: number[] = [];
  for (let i = 0; i < tailLines.length; i++) {
    const line = tailLines[i]!;
    if (MISSED_ASK_OPTION_LINE_RE.test(line) || MISSED_ASK_RECOMMENDED_BULLET_RE.test(line)) {
      optionIndices.push(i);
    }
  }
  if (optionIndices.length < 2) return false;

  const firstOptIdx = optionIndices[0]!;
  const lastOptIdx = optionIndices[optionIndices.length - 1]!;
  const trailingAfterOptions = tailLines.slice(lastOptIdx + 1);
  if (trailingAfterOptions.length > 3) return false;

  const headerLines = tailLines.slice(Math.max(0, firstOptIdx - 3), firstOptIdx);
  const headerText = headerLines.join('\n');
  const footerText = trailingAfterOptions.join('\n');
  const optionText = tailLines.slice(firstOptIdx, lastOptIdx + 1).join('\n');
  const promptWindow = `${headerText}\n${footerText}`;

  const hasStrongChoiceCue = MISSED_ASK_STRONG_CHOICE_PROMPT_RE.test(promptWindow);
  if (hasStrongChoiceCue) {
    if (trailingAfterOptions.length === 0) return true;
    return MISSED_ASK_STRONG_CHOICE_PROMPT_RE.test(footerText)
      || MISSED_ASK_RECOMMENDED_MARKER_RE.test(footerText)
      || MISSED_ASK_STRONG_CHOICE_PROMPT_RE.test(headerText);
  }

  if (MISSED_ASK_CONFIRM_CHOICE_RE.test(promptWindow)) {
    return MISSED_ASK_RECOMMENDED_MARKER_RE.test(optionText)
      || MISSED_ASK_RECOMMENDED_MARKER_RE.test(footerText)
      || MISSED_ASK_RECOMMENDED_MARKER_RE.test(headerText);
  }

  return false;
}

function isEligibleInteractiveAskGuardEntry(
  entry: Pick<
    PendingTransportMessage,
    | 'clientMessageId'
    | 'text'
    | 'messageOrigin'
    | 'peerAudit'
    | 'delegationReply'
    | 'supervisionReference'
    | 'commandMode'
    | 'askQuestionAutoNudge'
    | 'sharedActor'
  >,
): boolean {
  if (entry.askQuestionAutoNudge) return false;
  if (entry.peerAudit || entry.delegationReply || entry.supervisionReference) return false;
  if (entry.commandMode) return false;
  if (isSessionCompactCommandText(entry.text) || isTransportSlashControl(entry.text)) return false;
  if (entry.clientMessageId.startsWith(`${SDK_SUBAGENT_WAKE_CLIENT_MESSAGE_PREFIX}:`)) return false;
  if (entry.sharedActor?.effectiveActorRole === 'participant') return false;
  const origin = classifyUserMessageOrigin({
    text: entry.text,
    ...(entry.messageOrigin ? { [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: entry.messageOrigin } : {}),
  });
  return origin === CHAT_MESSAGE_ORIGINS.USER;
}

export interface TransportQueueHandoffOwnership {
  clientMessageId: string;
  handoffId: string;
}

export interface TransportRuntimeDiagnosticSnapshot {
  status: AgentStatus;
  sending: boolean;
  pendingCount: number;
  pendingVersion: number;
  activeDispatchCount: number;
  stalePendingRecoveryActive: boolean;
  providerSessionBound: boolean;
  providerDiagnostics?: Record<string, unknown>;
  lastProviderError?: {
    code: string;
    message: string;
    recoverable: boolean;
    at: number;
  };
  lastActivityAt: number;
  lastActivityAgeMs: number;
  lastProviderOutputAt: number;
  lastProviderOutputAgeMs: number | null;
  activeDispatchStartedAt?: number;
  providerOutputSilenceMs?: number | null;
  unacknowledgedActiveAppendCount?: number;
  oldestUnacknowledgedActiveAppendAt?: number | null;
  activityGeneration: ActivityGeneration;
  completedTurn?: PeerAuditCompletedTurnEvidence;
  blockingWorkCount: number;
  backgroundWorkCount: number;
  backgroundKeepsSessionRunning?: boolean;
  lastBackgroundProgressAt?: number | null;
  lastThinkingAt?: number | null;
  lastStreamTimeoutAt?: number | null;
  streamTimeoutCount?: number;
  lastRetryableErrorAt?: number | null;
  retryableErrorCount?: number;
  activeToolCount: number;
  busyReasons: SessionActivityBusyReason[];
  /** Present for the whole episode (from the first capacity failure until the turn goes through, STOP, or a permanent error). */
  capacityRetry?: { attempt: number; /** 0 while an attempt is in flight */ retryAt: number; since: number; error: string };
}

const DEFAULT_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS = 60_000;
const DEFAULT_MUSE_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS = 180_000;
const DEFAULT_AGY_TRANSPORT_PROVIDER_SEND_HEADROOM_MS = 30_000;
const DEFAULT_ACTIVE_DELEGATION_NOTIFICATION_TIMEOUT_MS = 10_000;
const DEFAULT_TRANSPORT_STALE_PENDING_RECOVERY_MS = 300_000;
const DEFAULT_TRANSPORT_STALE_PENDING_CANCEL_FALLBACK_MS = 5_000;
const MIN_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS = 50;
const MAX_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS = 10 * 60_000;
const MIN_TRANSPORT_STALE_PENDING_RECOVERY_MS = 10_000;
// Auto-retry for RECOVERABLE dispatch failures (e.g. "provider is already
// busy", shared-context retry-scheduled). The failed turn is re-queued and
// re-dispatched with capped exponential backoff instead of being dropped, so
// transient/retryable conditions complete on their own. The budget is reset on
// any provider activity (delta/complete/successful send) so a legitimately long
// active turn stays patient; only a wedged provider (repeated failure with NO
// activity) exhausts the budget and surfaces a terminal error.
const RECOVERABLE_DISPATCH_RETRY_BASE_MS = 1_000;
const RECOVERABLE_DISPATCH_RETRY_MAX_MS = 8_000;
const MAX_RECOVERABLE_DISPATCH_RETRIES = 15;
// "Provider/session is already busy" while this runtime has no active accepted
// provider turn is almost always a stale SDK-side busy marker. Do not burn the
// full generic retry budget (≈2 minutes): preserve the turn and let
// session-manager relaunch the provider after a few confirmations.
const MAX_RECOVERABLE_BUSY_DISPATCH_RETRIES = 3;
// Provider capacity/overload is transient: the same session keeps the same turn queued and retries it until the provider
// accepts it (shared/capacity-retry.ts: 1s, 2s, 4s, 8s, then every 15s, no give-up window). Only success, STOP or a permanent
// error ends the episode.
// A final-edge supervision authority check can fail transiently while the
// session registry/runtime projection catches up. Retry with a small capped
// backoff, but never spin forever and never make the control row a FIFO lock.
const PENDING_AUTHORITY_RETRY_BASE_MS = 100;
const PENDING_AUTHORITY_RETRY_MAX_MS = 2_000;
const MAX_PENDING_AUTHORITY_RETRIES = 6;
const MAX_TRANSPORT_STALE_PENDING_RECOVERY_MS = 30 * 60_000;
const MIN_TRANSPORT_STALE_PENDING_CANCEL_FALLBACK_MS = 50;
const MAX_TRANSPORT_STALE_PENDING_CANCEL_FALLBACK_MS = 60_000;
const MAX_SDK_TURN_LOST_RECOVERY_ATTEMPTS = 2;
const LOCALLY_CANCELLED_ACTIVITY_GENERATION_LIMIT = 16;
// Runtime-owned rollout backstop. The provider's primary fs.watch / 2s poll is
// intentionally per-turn and can be torn down by a lost terminal callback. A
// separate runtime timer survives that provider bookkeeping failure and keeps
// checking while the runtime still looks active. Generation + provider-send
// evidence passed below prevents a previous turn's terminal record from
// settling a genuinely new dispatch during context bootstrap.
const CODEX_RUNTIME_ROLLOUT_BACKSTOP_POLL_MS = 2_000;
const CODEX_RUNTIME_ROLLOUT_BACKSTOP_MIN_AGE_MS = 2_000;
// A turn with a RUNNING TOOL can be legitimately silent for minutes — a command
// that sleeps / polls / builds (e.g. a 180s `tcpdump` wait, a long test/build)
// emits no provider events while it runs. The phantom-turn recovery must NOT
// mistake that for a stuck turn and cancel real work. While a tool is still open,
// require silence far longer than any realistic tool run before recovering.
// Env override for tuning: IMCODES_TRANSPORT_STALE_ACTIVE_TURN_WITH_TOOL_MS.
const TRANSPORT_STALE_ACTIVE_TURN_WITH_TOOL_MS = (() => {
  const raw = Number.parseInt(process.env.IMCODES_TRANSPORT_STALE_ACTIVE_TURN_WITH_TOOL_MS ?? '', 10);
  return Number.isFinite(raw) && raw >= 60_000 ? raw : 60 * 60_000;
})();
const TRANSPORT_STALE_SILENT_ACTIVE_TURN_MS = (() => {
  const raw = Number.parseInt(process.env.IMCODES_TRANSPORT_STALE_SILENT_ACTIVE_TURN_MS ?? '', 10);
  return Number.isFinite(raw) && raw >= 60_000 ? raw : 12 * 60_000;
})();

function isRecoverableProviderBusyError(error: ProviderError): boolean {
  return error.code === PROVIDER_ERROR_CODES.PROVIDER_ERROR
    && /already busy|session is busy|provider is busy/i.test(error.message);
}

export function getTransportProviderSendTimeoutMs(
  providerId?: string,
  providerSessionRpcTimeoutMs?: number,
): number {
  if (providerId === 'muse-code-sdk') {
    const museSpecific = process.env.IMCODES_TRANSPORT_MUSE_PROVIDER_SEND_TIMEOUT_MS;
    if (museSpecific) {
      return readBoundedTimeoutMs(
        'IMCODES_TRANSPORT_MUSE_PROVIDER_SEND_TIMEOUT_MS',
        DEFAULT_MUSE_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS,
        MIN_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS,
        MAX_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS,
        { allowZero: true },
      );
    }
    const genericEnv = process.env.IMCODES_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS;
    if (genericEnv) {
      return readBoundedTimeoutMs(
        'IMCODES_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS',
        DEFAULT_MUSE_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS,
        MIN_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS,
        MAX_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS,
        { allowZero: true },
      );
    }
    return DEFAULT_MUSE_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS;
  }
  const hasExplicitProviderRpcTimeout = typeof providerSessionRpcTimeoutMs === 'number'
    && Number.isFinite(providerSessionRpcTimeoutMs)
    && providerSessionRpcTimeoutMs > 0;
  if (providerId === AGY_SDK_PROVIDER_ID) {
    const agyRpcBudgetMs = hasExplicitProviderRpcTimeout
      ? Math.round(providerSessionRpcTimeoutMs)
      : resolveAcpSessionRpcTimeoutMs(undefined, AGY_ACP_SESSION_RPC_TIMEOUT_MS);
    const agyDefaultSendTimeoutMs = Math.min(
      MAX_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS,
      agyRpcBudgetMs + DEFAULT_AGY_TRANSPORT_PROVIDER_SEND_HEADROOM_MS,
    );
    return readBoundedTimeoutMs(
      'IMCODES_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS',
      agyDefaultSendTimeoutMs,
      MIN_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS,
      MAX_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS,
      { allowZero: true },
    );
  }
  const defaultTimeoutMs = hasExplicitProviderRpcTimeout
    ? Math.max(
        DEFAULT_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS,
        Math.min(
          MAX_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS,
          Math.round(providerSessionRpcTimeoutMs) + DEFAULT_AGY_TRANSPORT_PROVIDER_SEND_HEADROOM_MS,
        ),
      )
    : DEFAULT_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS;
  return readBoundedTimeoutMs(
    'IMCODES_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS',
    defaultTimeoutMs,
    MIN_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS,
    MAX_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS,
    { allowZero: true },
  );
}

export function getTransportStalePendingRecoveryMs(): number {
  return readBoundedTimeoutMs(
    'IMCODES_TRANSPORT_STALE_PENDING_RECOVERY_MS',
    DEFAULT_TRANSPORT_STALE_PENDING_RECOVERY_MS,
    MIN_TRANSPORT_STALE_PENDING_RECOVERY_MS,
    MAX_TRANSPORT_STALE_PENDING_RECOVERY_MS,
    { allowZero: false },
  );
}

export function getTransportStalePendingCancelFallbackMs(): number {
  return readBoundedTimeoutMs(
    'IMCODES_TRANSPORT_STALE_PENDING_CANCEL_FALLBACK_MS',
    DEFAULT_TRANSPORT_STALE_PENDING_CANCEL_FALLBACK_MS,
    MIN_TRANSPORT_STALE_PENDING_CANCEL_FALLBACK_MS,
    MAX_TRANSPORT_STALE_PENDING_CANCEL_FALLBACK_MS,
    { allowZero: false },
  );
}

interface ActiveDelegationNotificationAdmission {
  notification: ProviderDelegationNotification;
  promise: Promise<AgentDelegationNotificationResult>;
  status: 'pending' | 'delivered';
}

const MAX_ACTIVE_DELEGATION_NOTIFICATION_ADMISSIONS = 512;

function sameDelegationNotification(
  left: ProviderDelegationNotification,
  right: ProviderDelegationNotification,
): boolean {
  return left.notificationId === right.notificationId
    && left.delegationId === right.delegationId
    && left.sourceSessionName === right.sourceSessionName
    && left.text === right.text;
}

function isTransportSlashControl(message: string | undefined): boolean {
  return isSlashControlCommandText(message);
}

function pendingTargetMachineKey(
  entry: Pick<PendingTransportMessage, 'targetMachineNodeId' | 'messagePreamble'> | undefined,
): string | null {
  if (!entry) return null;
  return entry.targetMachineNodeId?.trim()
    || extractTargetMachineNodeIdFromPreamble(entry.messagePreamble)
    || null;
}

/**
 * The entries one drained turn takes from the pending FIFO. Ordinary messages
 * are merged into a single turn; a command-mode entry must reach the provider as
 * exactly its own text, and entries targeting different controlled nodes (or
 * default vs locked node) are never merged into one turn.
 */
function takeDrainBatch(
  entries: PendingTransportMessage[],
  isolate: (entry: PendingTransportMessage) => boolean = (entry) => (
    entry.commandMode === true
    || entry.emergency === true
    || entry.askAnswer === true
    || Boolean(entry.cronRun)
    || isSlashControlCommandText(entry.text.trim())
  ),
  splitBy?: (entry: PendingTransportMessage) => boolean,
): PendingTransportMessage[] {
  if (entries.length === 0) return [];
  if (isolate(entries[0]!)) return [entries[0]!];
  const headTarget = pendingTargetMachineKey(entries[0]);
  const headSplit = splitBy?.(entries[0]!);
  const splitIndex = entries.findIndex((entry, index) => (
    index > 0 && (
      isolate(entry)
      || pendingTargetMachineKey(entry) !== headTarget
      || (splitBy !== undefined && splitBy(entry) !== headSplit)
    )
  ));
  if (splitIndex < 0) return entries;
  return entries.slice(0, splitIndex);
}

function makeCancelledProviderError(): ProviderError {
  return {
    code: PROVIDER_ERROR_CODES.CANCELLED,
    message: 'Transport turn cancelled',
    recoverable: true,
  };
}

/**
 * Transport session runtime — manages a single conversation with a remote provider.
 *
 * Send model:
 *   - Idle: send() dispatches immediately, starts a new turn.
 *   - Busy: send() enqueues the message. When the active turn completes,
 *     ALL pending messages are merged into a single message and dispatched
 *     as one turn. This batches rapid-fire user input instead of creating
 *     N sequential turns.
 *
 * Status lifecycle:
 *   idle → thinking → streaming → idle   (normal turn)
 *   idle → thinking → error              (provider error)
 *   idle → thinking → idle               (cancel / no streaming)
 *
 * onStatusChange fires on every transition (deduplicated).
 */
/** Legacy threshold retained for diagnostics and compatibility. Automatic
 * compaction is disabled centrally by IMCODES_AUTOMATIC_COMPACTION_ENABLED. */
export const TRANSPORT_AUTO_COMPACT_CONTEXT_RATIO = 1.1;

/**
 * Legacy threshold accessor retained for diagnostics/tests. Automatic
 * compaction is policy-disabled, so environment overrides are ignored.
 */
export function transportAutoCompactRatio(_env: NodeJS.ProcessEnv = process.env): number {
  return TRANSPORT_AUTO_COMPACT_CONTEXT_RATIO;
}
/** At most one automatic compaction per session in this window. */
export const TRANSPORT_AUTO_COMPACT_MIN_INTERVAL_MS = 10 * 60 * 1000;

/** One registration per Brain contract variant: supervision mode, audit mode, engine, and user UI mode. */
function brainContractVariantKey(
  automaticSupervision: boolean,
  taskPairEngine: TaskPairEngineState,
  nonDeveloperMode = false,
  auditMode = automaticSupervision,
): string {
  return `${automaticSupervision ? 'automatic' : 'manual'}:${auditMode ? 'audit-on' : 'audit-off'}:${taskPairEngine}:${nonDeveloperMode ? 'nondev' : 'dev'}`;
}

function hasManagedSkillsInStartupArtifact(artifact: TransportMemoryRecallArtifact | null | undefined): boolean {
  if (!artifact) return false;
  return (artifact.managedSkills?.length ?? 0) > 0
    || artifact.items.some((item) => item.id.startsWith('skill:'));
}

const CLOUD_SKILL_DOCS_EMPTY_FINGERPRINT_SENTINEL = '__empty__';

function hasCloudSkillDocsInStartupArtifact(artifact: TransportMemoryRecallArtifact | null | undefined): boolean {
  if (!artifact?.cloudSkillDocsIndex) return false;
  return Boolean(buildStartupCloudSkillDocsText(artifact.cloudSkillDocsIndex, {
    replacePrevious: artifact.cloudSkillDocsReplacePrevious,
  }));
}

function computeCloudSkillDocsFingerprint(
  actorScopeKey: string,
  renderedText: string,
  isEmpty = false,
): string {
  return createHash('sha256')
    .update(`${actorScopeKey}\0${isEmpty ? CLOUD_SKILL_DOCS_EMPTY_FINGERPRINT_SENTINEL : renderedText}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
}

function isSkillsOnlyStartupArtifact(artifact: TransportMemoryRecallArtifact | null | undefined): boolean {
  if (!artifact) return false;
  if (artifact.managedSkillsOnly === true) return true;
  return artifact.items.length > 0 && artifact.items.every((item) => item.id.startsWith('skill:'));
}

let quickCollabRosterInvalidator: ((sessionKey: string) => void) | null = null;

/** Register daemon Quick-Collab change-only roster invalidator (avoids import cycles). */
export function setQuickCollabRosterInvalidator(fn: ((sessionKey: string) => void) | null): void {
  quickCollabRosterInvalidator = fn;
}

export interface QuickCollabMirrorRuntimeHooks {
  onTurnBound?: (sessionKey: string, dispatchMessageIds: string[], opts: { replaceActive: boolean }) => void;
  onTurnComplete?: (sessionKey: string, dispatchMessageIds: string[], finalReplyText: string) => void;
  onTurnFailed?: (sessionKey: string) => void;
}

let quickCollabMirrorHooks: QuickCollabMirrorRuntimeHooks | null = null;

/** Register daemon Quick-Collab SDK turn-boundary mirror hooks (avoids import cycles). */
export function setQuickCollabMirrorRuntimeHooks(hooks: QuickCollabMirrorRuntimeHooks | null): void {
  quickCollabMirrorHooks = hooks;
}

export interface AdvisoryCouncilDriftRuntimeHooks {
  onCompaction?: (sessionKey: string, opts?: { source?: string; eventKey?: string }) => void;
  onSubstantiveTurn?: (sessionKey: string, opts?: { source?: string; assistantText?: string }) => void;
  onTurnFailure?: (sessionKey: string, opts?: { source?: string; failureKey?: string }) => void;
  onToolSuccess?: (sessionKey: string, opts?: { source?: string }) => void;
  onHumanMessage?: (sessionKey: string, opts?: { source?: string }) => void;
}

let advisoryCouncilDriftHooks: AdvisoryCouncilDriftRuntimeHooks | null = null;

/** Register daemon Advisory Council drift watchdog hooks (avoids import cycles). */
export function setAdvisoryCouncilDriftRuntimeHooks(hooks: AdvisoryCouncilDriftRuntimeHooks | null): void {
  advisoryCouncilDriftHooks = hooks;
}

export class TransportSessionRuntime implements SessionRuntime {
  private incognito = false;
  readonly type = RUNTIME_TYPES.TRANSPORT;

  private _status: AgentStatus = 'idle';
  private _history: AgentMessage[] = [];
  private _providerSessionId: string | null = null;
  /** Route id expected while provider.createSession() is still resolving.
   *  Some providers synchronously publish the durable resume id before that
   *  promise returns; retain those exact-session updates instead of dropping
   *  them because `_providerSessionId` is not assigned yet. */
  private _initializingProviderSessionId: string | null = null;
  private _sending = false;
  private _lastProviderError: ProviderError | null = null;
  private _lastProviderErrorAt = 0;
  /** Independent of `_lastProviderError` (which `_dispatchTurn` clears at turn
   *  entry) so a retry after an external CLI login still invokes
   *  `provider.refreshAuthAfterLogin({ source: 'retry' })` before sending. */
  private _needsAuthRefreshBeforeNextSend = false;
  /** Epoch ms of the last sign of life for the active turn — any provider
   *  event (delta / completion / error / tool call / session info) or a turn
   *  dispatch we initiated. Frozen if the provider wedges mid-turn (e.g. a
   *  lost `onComplete` leaves `_status='streaming'` / `_sending=true`
   *  forever). The daemon-upgrade gate reads its age to detect a phantom
   *  in-progress turn and stop blocking upgrades indefinitely — one stuck SDK
   *  session must never pin the daemon on an old version. */
  private _lastActivityAt = Date.now();
  // Epoch ms of the last genuine provider OUTPUT (delta/completion/tool-call) —
  // NOT errors. The recoverable-retry tick uses this (not _lastActivityAt, which
  // errors also bump) to tell "provider is mid-turn, wait for it to drain" from
  // "provider is quiet/wedged, force a re-attempt". 0 until the first output.
  private _lastProviderOutputAt = 0;
  private _providerOutputSeq = 0;
  private _activeDispatchStartedAt = 0;
  private _unacknowledgedActiveAppends: Array<{ entry: PendingTransportMessage; appendedAt: number }> = [];
  private _description: string | undefined;
  private _systemPrompt: string | undefined;
  private _ccPreset: string | undefined;
  private _identityPrompt: string | undefined;
  private _identityPlainPrompt: string | undefined;
  private _identityHasPlainContract = false;
  private _identityAuthSnapshot: IdentityAuthorizationSnapshot | null = null;
  private _identitySessionName: string | undefined;
  private _identityInstanceId: string | undefined;
  private _identityRuntimeEpoch: string | undefined;
  private _identityLaunchToken: string | undefined;
  private _modelIntentRevision = 0;
  private _pendingModelConfirmPromise: Promise<void> | null = null;
  /**
   * Session-stable IM.codes identity (exact session name + display label).
   * Injected at assembly-time into `sessionSystemText`, peer-level with
   * `MCP_MEMORY_SEARCH_SYSTEM_GUIDANCE`, so it lives OUTSIDE the
   * `USER_SESSION_TEXT_MAX_CHARS` cap that bounds user-authored
   * `_description` / `_systemPrompt`. See p2p audit 37bfbb85-430 N-A.
   */
  private _sessionIdentity: { sessionName: string; label: string | null; role?: SessionRecord['role'] } | undefined;
  /**
   * Which Brain work-delegation contract VARIANT has its full body registered on
   * the CURRENT thread: the variant (supervision mode and engine) it was built for, or null
   * when none is. Reset on thread (re)creation and on compaction, because those
   * are exactly the points where the registered text no longer exists. Keyed by
   * variant because a registration of one never stands in for the other.
   */
  private _brainContractRegisteredVariant: string | null = null;
  private _lastDispatchedNonDeveloperMode: boolean | undefined = undefined;
  private _lastDispatchedAuditModeEnabled: boolean | undefined = undefined;
  private _lastDispatchedAutomaticSupervisionEnabled: boolean | undefined = undefined;
  private _lastDispatchedUiLocale: string | null | undefined = undefined;
  /**
   * Reads the session's CURRENT supervision snapshot. Consulted on every turn,
   * so a mode change takes effect on the next turn without a restart.
   */
  private _supervisionSnapshotResolver:
    (() => Pick<SessionSupervisionSnapshot, 'mode'> | null | undefined) | null = null;
  private _registeredSystemContractSignatures = new Map<string, string>();
  // Message-side AG has no native system slot: keep the full registered body
  // stable as assembly input, while the adapter transmits it only on invalidation.
  private _agyRegisteredSystemContracts = new Map<string, string>();
  private _agySystemContractOwner?: string;
  private _agySystemContractInstance?: string;
  private _agySystemContractEpoch?: string;
  private _agentId: string | undefined;
  private _effort: TransportEffortLevel | undefined;
  private _contextNamespace: ContextNamespace | undefined;
  private _contextNamespaceDiagnostics: string[] = [];
  private _contextRemoteProcessedFreshness: ContextFreshness | undefined;
  private _contextLocalProcessedFreshness: ContextFreshness | undefined;
  private _contextRetryExhausted = false;
  private _contextSharedPolicyOverride: SharedScopePolicyOverride | undefined;
  private _contextAuthoredContextLanguage: string | undefined;
  private _contextAuthoredContextFilePath: string | undefined;
  private _projectDir: string | undefined;
  private _serverId: string | undefined;
  private _trustedOwnerId: string | undefined;
  private _skillSessionId: string | undefined;
  private _startupMemory: TransportMemoryRecallArtifact | null = null;
  private _startupMemoryTimelineEmitted = false;
  private _startupMemoryInjected = false;
  private _importantMemoryRefreshReason: ImportantMemoryResetReason | null = 'session_start';
  private _knowledgeDocsNeedsRefresh = true;
  private _lastBoundaryImportantMemoryTokens = 0;
  private _lastImportantMemoryModel: string | undefined;
  private _importantMemoryProjectName: string | undefined;
  private _managedSkillsStartupDelivered = false;
  private _cloudSkillDocsStartupDelivered = false;
  private _deliveredCloudSkillDocsFingerprint: string | null = null;
  private _deliveredCloudSkillDocsEpoch: string | null = null;
  private _deliveredCloudSkillDocsLastVerifiedAt: number | null = null;
  private _deliveredCloudSkillDocsActorKey: string | null = null;
  private _deliveredCloudSkillDocsHadNonEmpty = false;
  private _deliveredCloudSkillDocsByActor = new Map<string, CloudSkillDocsActorDeliveryState>();
  private _deliveredExternalMcpHintByActor = new Map<string, ExternalMcpHintActorDeliveryState>();
  // Sticky per-thread audience marker: stays true across empty revocations and
  // compaction until the underlying provider thread is actually rotated.
  private _threadExternalMcpActorKey: string | null = null;
  private _threadExternalMcpInThread = false;
  private _deliveredCloudSkillDocsLegacyFallback: CloudSkillDocsActorDeliveryState | null = null;
  private _hasNonOwnerTurnInThread = false;
  private _deliveredPrivateCloudSkillDocsInThread = false;
  private _threadCloudSkillDocsScope: CloudSkillDocsThreadScope | null = null;
  private _pendingThreadRotation = false;
  private _pendingCloseOldSessionId: string | null = null;
  private _skipIdleSilenceWaitOnRetry = false;
  private _lastInitConfig: SessionConfig | null = null;
  private _pendingHandoff: CrossVendorHandoffPack | null = null;
  private _pendingHandoffReady: Promise<CrossVendorHandoffPack | undefined> | undefined;
  private _pendingHandoffWaitMs: number = CROSS_VENDOR_HANDOFF_DEFAULTS.providerWaitMs;
  private _pendingHandoffFallbackNote: string | null = null;
  private _deliveredHandoffFallbackNote: string | null = null;
  private _onPendingHandoffConsumed?: () => void;
  /** Last provider-visible preference context block injected into this provider conversation.
   *  Preferences are stable session context, not per-turn recall; repeat injection
   *  bloats SDK prompt windows and can trigger provider auto-compaction. */
  private _lastInjectedPreferenceContextSignature: string | null = null;
  private _preferenceContextInjectionAttempt: { previous: string | null } | null = null;
  /** Last full standing-contract preamble accepted by this provider conversation. */
  private _lastInjectedSupervisionContractSignature: string | null = null;
  private _supervisionContractInjectionAttempt: { previous: string | null } | null = null;
  private _contextBootstrapResolver: ((options?: {
    cloudSkillDocsAlreadyDelivered?: boolean;
    startupMemoryAlreadyInjected?: boolean;
  }) => Promise<TransportContextBootstrap>) | undefined;
  /** Bumped by every applied bootstrap; lets a late result recognise that something newer already landed. */
  private _contextBootstrapGeneration = 0;
  /**
   * A launch-time bootstrap that outlived the launch's context budget and is still running. The
   * launch does not wait for it (see `deferContextBootstrap`); the first dispatch(es) reuse it
   * instead of starting a second copy against a store that is already backed up.
   */
  private _deferredContextBootstrap: Promise<TransportContextBootstrap> | undefined;
  /** `_contextBootstrapGeneration` when the deferred bootstrap was last (re)based; only an unchanged generation accepts its late result. */
  private _deferredContextBootstrapBase = 0;
  private _unsubscribes: Array<() => void> = [];
  private _onStatusChange?: (status: AgentStatus) => void;
  private _onTurnAdmitted?: (
    origins: ReadonlyArray<Pick<PendingTransportMessage, 'collabMessageId' | 'sharedActor' | 'sharedMachineAuthority' | 'ownerMachineAuthority'>>,
    dispatchId: number | null,
  ) => number | null;
  private _activeTreeGeneration: number | null = null;

  /** Current turn completion signal — resolved by onComplete, rejected by onError. */
  private _activeTurn: {
    promise: Promise<void>;
    resolve: () => void;
    reject: (err: ProviderError) => void;
  } | null = null;

  /** Messages queued while a turn is in flight. Drained and merged on turn completion. */
  private _pendingMessages: PendingTransportMessage[] = [];
  private _activeDispatchHostCollabActivity?: { dispatchId: number; handle: PreparedQuickCollabHostActivity };
  private readonly _queuedViaRuntimeIds = new Set<string>();
  /**
   * Monotonic version of the pending-queue, bumped on EVERY mutation
   * (enqueue / drain / edit / remove / kill). The runtime owns the queue,
   * so it owns the authoritative ordering. Every daemon event that carries
   * a pending snapshot also carries this version; the UI ignores any
   * snapshot whose version is older than the newest it has already applied.
   * This is what prevents a stale snapshot (e.g. a `session_list` heartbeat
   * or `session.state:queued` built before a drain but delivered after it,
   * common on weak networks) from resurrecting already-drained entries —
   * the root cause of UI/daemon queue desync.
   */
  private _pendingVersion = 0;
  /** Original message entries for the currently in-flight dispatch. */
  private _activeDispatchEntries: PendingTransportMessage[] = [];
  /**
   * Messages that were appended natively INTO the running turn after it was dispatched (the provider's active-turn append). They are not
   * dispatch entries, but they feed the turn: its origin is the weakest sender among everything that fed it, so a participant's message
   * appended into an owner turn makes the rest of that turn participant-origin. Valid only for the dispatch (or, with no dispatch id, the
   * turn) they were appended into; a new turn starts clean.
   */
  private _appendedTurnOrigins: {
    dispatchId: number | null;
    turn: unknown;
    entries: Array<
      Partial<Pick<
        PendingTransportMessage,
        | 'sharedActor'
        | 'sharedMachineAuthority'
        | 'ownerMachineAuthority'
        | 'authorityIssueSeq'
        | 'clientMessageId'
        | 'text'
        | 'messageOrigin'
        | 'originSource'
        | 'peerAudit'
        | 'delegationReply'
        | 'supervisionReference'
        | 'commandMode'
        | 'askQuestionAutoNudge'
        | 'askAnswer'
        | 'askAsyncAnswer'
        | 'askDeferredInternal'
      >>
      & { _inPlaceToken?: symbol }
    >;
  } | null = null;
  /** Last dispatched turn's human-user-triggered status (preserved across turn completion/errors). */
  private _lastTurnUserTriggered: boolean | null = null;
  /** Last single-message turn that reached provider completion. Consumed by
   * the authoritative idle projection; never inferred from timeline order. */
  private _lastCompletedTurn: PeerAuditCompletedTurnEvidence | null = null;
  /** True after a user stop request until the active provider turn settles. */
  private _activeDispatchCancelled = false;
  /** True once the active dispatch has crossed into provider.send(). */
  private _activeDispatchProviderStarted = false;
  /**
   * True only after provider.send() fulfils its send-start/admission contract.
   * This is deliberately separate from `ProviderStarted`: several adapters do
   * asynchronous session/bootstrap work before the original user message is
   * accepted.  Appending during that gap can either return a false STALE or,
   * worse, put B ahead of A at the provider.
   */
  private _activeDispatchProviderAccepted = false;
  /** One serialized native-append flush; new rows are picked up by its loop. */
  private _activeAppendFlush: Promise<void> | null = null;
  /** Runtime-level authority for active delegation admissions. Provider state
   *  can settle before its serialized write does; keeping the same Promise and
   *  delivered tombstone here prevents a timeout retry from falling through
   *  to a second idle turn while the first write can still succeed. */
  private readonly _activeDelegationNotificationAdmissions = new Map<
    string,
    ActiveDelegationNotificationAdmission
  >();
  private _turnAuthorityScrubGeneration = 0;
  private readonly _inFlightActiveAppends = new Map<number, PendingTransportMessage[]>();
  private _nextInFlightActiveAppendId = 0;
  private _activeDispatchId: number | null = null;
  private _cancellingAskQuestion = false;
  /** Summary delivery ownership for the active provider turn. A provider
   * accepting send() is not proof that the model consumed the context: the
   * turn can still terminate with capacity/auth/provider errors. Commit only
   * on authoritative completion; failed/cancelled settlements roll back so a
   * later user retry receives the same new summaries. */
  private _activeSummarySyncReservation: {
    dispatchId: number;
    reservation: SummarySyncReservation;
  } | null = null;
  private _activeDispatchStaleRecoveryStarted = false;
  private _stalePendingCancelFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private _ignoreProviderSnapshotForNextLocalStopDrain = false;
  // Consecutive recoverable dispatch-failure count for the current run of
  // retries; reset to 0 on any provider activity / successful send.
  private _recoverableDispatchRetries = 0;
  /** When this runtime last compacted on its own (see maybeAutoCompact). */
  private _lastAutoCompactAt = 0;
  /** The provider reported compacting or a compaction outcome during the active foreground dispatch/generation. */
  private _compactionObservedDispatch: {
    dispatchId: number | null;
    generation: number;
    outcome: 'inferred' | 'committed';
    originSource?: string;
  } | null = null;
  private _activeDispatchOriginSource: string | undefined = undefined;
  private readonly _runtimeInstanceId = randomUUID().slice(0, 8);
  // Pending backoff timer for the next auto-retry drain. While set, the session
  // counts as having active turn work (so new sends queue in order behind the
  // message being retried) and presents an in-progress status, not idle.
  private _recoverableRetryTimer: ReturnType<typeof setTimeout> | null = null;
  // Stable identities of the logical turn currently being retried. The IDs
  // preserve its batch boundary while backoff is active: messages queued later
  // must remain a separate turn or they would change provider-level delivery
  // identity and could replay already-accepted side effects.
  private _recoverableRetryEntryIds: string[] = [];
  private _capacityRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private _capacityRetryEntryIds: string[] = [];
  private _capacityRetryAttempt = 0;
  private _capacityRetryStartedAt = 0;
  private _capacityRetryAt = 0;
  private _capacityRetryError = '';
  private _capacityRetrySuccessTimer: ReturnType<typeof setTimeout> | null = null;
  /** Fired when a capacity-retry episode starts or ends, so the UI notice shows once per episode and clears on success. */
  onCapacityRetryChange: ((active: boolean) => void) | null = null;
  private _pendingAuthorityRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly _pendingAuthorityRetryAttempts = new Map<string, number>();
  private _nextDispatchId = 0;
  private _activityGeneration = 0;
  private _askQuestionOpenedSeq = 0;
  private _turnSawAskQuestionTool = false;
  private readonly _turnAskQuestionIds = new Set<string>();
  private readonly _turnSurfacedAskQuestionIds = new Set<string>();
  private _turnAskQuestionGeneration = 0;
  private readonly _seenAskQuestionToolIds = new Set<string>();
  private _askQuestionNudgeUsedForTurn = false;
  private _activeTurnSawIneligibleAppend = false;
  private readonly _openTools = new Map<string, { generation: number; name: string; status: 'running'; isAskQuestion?: boolean; hasSurfacedQuestions?: boolean; askAnswered?: true }>();
  private readonly _activeBackgroundSubagents = new Set<string>();
  private readonly _pendingBackgroundSubagentWake = new Map<string, SdkSubagentDetail>();
  private _backgroundSubagentWakeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly _locallyCancelledDispatchIds = new Set<number>();
  private readonly _externalCancelIssuedDispatchIds = new Set<number>();
  private readonly _confirmingStopDispatchIds = new Set<number>();
  private readonly _locallyCancelledActivityGenerations = new Set<string>();
  private _currentActivityGenerationLocallyCancelled = false;
  private _activeDispatchHasSideEffectEvidence = false;
  private readonly _sdkTurnLostRecoveryAttempts = new Map<string, number>();
  private readonly _sdkTurnLostRecoveryPhaseKeys = new Set<string>();
  private _sdkTurnLostRecoveryAttempt: SdkTurnLostRecoveryAttemptState | null = null;
  private _externalCompletionSettlementsToIgnore = 0;
  private _externalCompletionGraceCancelsToIgnore = 0;
  private _externalCompletionGraceCancelDispatchId: number | null = null;
  private _cancelledProviderErrorsToIgnore = 0;
  private _codexRolloutBackstopTimer: ReturnType<typeof setTimeout> | null = null;
  private _codexRolloutBackstopInFlight = false;
  /**
   * True when this runtime normalized or purged durable rows while proving
   * queue ownership. Session-manager uses this to rehydrate SQLite-only rows
   * even when canonicalization had to run before SessionRecord epoch rotation.
   */
  private _queueRecipientRecoveryChanged = false;

  /** Callback fired when pending messages are drained into a new turn. */
  private _onDrain?: (messages: PendingTransportMessage[], mergedMessage: string, count: number, metadata: ActivityDrainMetadata) => void;
  /** Synchronous authority check run immediately before a queued entry drains. */
  private _pendingDrainAdmission?: (message: PendingTransportMessage) => boolean | TransportQueueAdmissionDecision;
  /** Callback fired when composer rows are admitted into the current provider turn. */
  private _onActiveAppend?: (messages: PendingTransportMessage[], snapshot: QueueSnapshot) => void;
  private _onSessionInfoChange?: (info: SessionInfoUpdate) => void;
  /** Fired when the provider session binds (a non-null providerSessionId is
   *  established) and the runtime is fully configured. The daemon uses this to
   *  drain the transport resend queue for messages enqueued while the runtime
   *  was not yet ready — notably Auto-Deliver prompts. */
  private _onProviderSessionReady?: () => void;
  private _onApprovalRequest?: (request: ApprovalRequest) => void;
  /** Fired exactly once per runtime lifetime, after startup memory is accepted
   *  by the provider on the first dispatch. Session-manager persists the flag
   *  to SessionRecord so future restores skip injection. */
  private _onStartupMemoryInjected?: () => void;
  private _onCloudSkillDocsStartupDelivered?: (meta?: {
    epoch?: string | null;
    fingerprint?: string | null;
    lastVerifiedAt?: number | null;
    actorKey?: string | null;
    hadNonEmpty?: boolean;
    actorStates?: Record<string, CloudSkillDocsActorDeliveryState>;
    sharedHistory?: boolean;
    privateInThread?: boolean;
    threadScope?: CloudSkillDocsThreadScope;
  }) => void;
  private _onCloudSkillDocsStartupCleared?: (options?: {
    preserveSharedHistory?: boolean;
    sharedHistory?: boolean;
    clearPrivateInThread?: boolean;
    clearThreadScope?: boolean;
    clearResumeIds?: boolean;
  }) => void;

  constructor(
    private readonly provider: TransportProvider,
    private readonly sessionKey: string,
    /**
     * The identity of the instance THIS runtime serves, captured at construction.
     * It is deliberately not looked up later: after a same-named session takes
     * over, a late lookup would return the successor and hand it the previous
     * instance's durable queue.
     */
    private queueRecipient?: QueueRecipientIdentity,
    /** Persisted-record evidence used only to recover pre-identity queue rows. */
    private readonly queueOwnershipEvidence?: LegacyQueueOwnershipEvidence,
  ) {
    this._unsubscribes.push(
      this.provider.onDelta((sid: string, _delta: MessageDelta) => {
        if (sid !== this._providerSessionId) return;
        this._lastActivityAt = Date.now();
        this._lastProviderOutputAt = this._lastActivityAt;
        this._providerOutputSeq += 1;
        this._unacknowledgedActiveAppends = [];
        if (this._activeDispatchCancelled) return;
        // A delta with no active turn is a late/stray callback from an
        // already-settled turn (provider callbacks are not dispatch-id scoped).
        // This is COSMETIC only: the relay forwards the delta TEXT independently
        // of this runtime state, so nothing is dropped here — we merely avoid
        // resurrecting the "working" animation for a turn that is already done.
        // (Reply delivery is governed by onComplete/onError below, which must
        // never silently drop a settlement.)
        if (!this.hasActiveTurnWork()) return;
        this.markSdkTurnLostRecoveredOnProviderActivity();
        this.setStatus('streaming');
      }),
      this.provider.onComplete((sid: string, message: AgentMessage) => {
        if (sid !== this._providerSessionId) return;
        this._lastActivityAt = Date.now();
        this._lastProviderOutputAt = this._lastActivityAt;
        this._providerOutputSeq += 1;
        this._unacknowledgedActiveAppends = [];
        const hadLocalActiveTurn = this.hasLocalActiveTurnWork();
        // Provider callbacks are not dispatch-scoped. A completion belonging
        // to the turn that just failed with capacity must not clear the
        // pending retry owned by this runtime, or it would bypass backoff (and
        // could strand the preserved entry when no active turn remains).
        if (!hadLocalActiveTurn
          && (this._capacityRetryTimer !== null || this._capacityRetryEntryIds.length > 0)) {
          logger.warn(
            { sessionKey: this.sessionKey, pendingCount: this._pendingMessages.length },
            'transport runtime ignored late completion while capacity retry is pending',
          );
          return;
        }
        // A completed turn means the provider is responsive and queued work is
        // about to drain — clear any recoverable-retry streak.
        this._recoverableDispatchRetries = 0;
        if (hadLocalActiveTurn) this.cancelCapacityRetry(false);
        if (this._externalCompletionSettlementsToIgnore > 0) {
          this._externalCompletionSettlementsToIgnore--;
          logger.warn(
            { sessionKey: this.sessionKey, status: this._status },
            'transport runtime ignored late provider completion for externally completed dispatch',
          );
          this.reconcileIdleOrDrainAfterExternalSettlement(this._providerSessionId);
          return;
        }
        if (!this.hasActiveTurnWork()) {
          // Late/out-of-band completion with no active turn to resolve (provider
          // callbacks are not dispatch-id scoped, so hasActiveTurnWork() can lag
          // reality after a settle/drain). Do NOT return early — that would DROP
          // the message: skip recording it to history and stall queued work.
          // Per "a transport turn must never silently complete" AND "never drop
          // any update/text", fall through to the normal settle path so the
          // message IS pushed to history and any queued message drains. The
          // body's null-guarded `_activeTurn?.resolve()` is a safe no-op.
          logger.warn(
            { sessionKey: this.sessionKey, status: this._status, pendingCount: this._pendingMessages.length },
            'transport runtime got provider completion without active turn; settling normally (not dropped)',
          );
        }
        // An ordinary completion callback may be a provider-local watchdog.
        // The captured strong source publishes its physical proof separately.
        if (this._unconfirmedProviderStop) return;
        if (this._activeDispatchCancelled) {
          this.clearInferredCompactionObservation();
          this.rollbackActiveSummarySyncReservation(this._activeDispatchId ?? undefined);
          this.clearStalePendingCancelFallbackTimer();
          this.settleActiveDispatchHandoffs(this._activeDispatchEntries, {
            providerStarted: true,
            providerAccepted: true,
            reason: 'provider_complete_after_cancel',
          });
          this._sending = false;
          this.clearTurnAskQuestionState();
          this._activeTurnSawIneligibleAppend = false;
          this._activeTurn?.reject(makeCancelledProviderError());
          this._activeTurn = null;
          this._activeDispatchEntries = [];
          this._activeDispatchCancelled = false;
          this._activeDispatchProviderStarted = false;
          this.closeOpenTools('cancelled', 'user_cancelled');
          if (this._activeDispatchId !== null) {
            this.clearDispatchCancellationState(this._activeDispatchId);
          }
          // Settles any committed compaction before clearing dispatch ownership and draining queued turns.
          this.clearActiveDispatchOwner();
          this._activeDispatchStaleRecoveryStarted = false;
          if (!this._drainPending()) {
            this.setStatus('idle');
          }
          return;
        }
        if (!this._activeDispatchCancelled && this.hasActiveTurnWork()) {
          this.markSdkTurnLostRecoveredOnProviderActivity();
        }
        // Compaction is recognized three ways: the provider tagged the
        // completion; the turn answered a `/compact` the runtime dispatched
        // (Claude's slash command completes untagged); or the provider
        // reported compacting during the current active dispatch/generation.
        const compactionObserved = this.consumeCompactionObservedForActiveDispatch();
        const compacted = isTransportCompactionCompletion(message)
          || this.activeDispatchIsCompactCommand()
          || compactionObserved;
        this.clearStalePendingCancelFallbackTimer();
        // Some providers emit onComplete synchronously while sendProviderTurn is
        // still unwinding. In that ordering the acceptance continuation below
        // observes a cleared dispatch; record the durable delivery boundary
        // before onComplete releases the active entries instead.
        if (this._activeDispatchId !== null && !this._activeDispatchProviderAccepted) {
          this._activeDispatchProviderAccepted = true;
          this.commitActiveDispatchHostCollabActivity();
          this.recordDirectDispatchDelivery(this._activeDispatchId);
        }
        this._sending = false;
        this._history.push(message);
        const completedEntries = [...this._activeDispatchEntries];
        const completedEntry = completedEntries.length === 1
          ? completedEntries[0]
          : undefined;
        const completedTurnOriginSource = this.resolveActiveTurnOriginSource(completedEntries);
        if (compacted) this.reinjectAfterCompaction('compaction', completedTurnOriginSource);
        const completedTurnEligible = completedEntries.length > 0
          && completedEntries.every(isEligibleInteractiveAskGuardEntry)
          && !this._activeTurnSawIneligibleAppend
          && !this.requiresSharedMachineAuthority();
        const activeUserTriggered = this.isCurrentTurnUserTriggered();
        if (activeUserTriggered !== null) {
          this._lastTurnUserTriggered = activeUserTriggered;
        }
        this._activeTurnSawIneligibleAppend = false;
        const sawAskQuestionTool = this._turnSawAskQuestionTool;
        this.clearTurnAskQuestionState();
        this._lastCompletedTurn = completedEntry && !completedEntry.peerAudit && !completedEntry.delegationReply
          ? {
              taskCommandId: completedEntry.clientMessageId,
              assistantText: message.content,
              completedEventId: `transport:${this.sessionKey}:${message.id}`,
              completedAt: this._lastActivityAt,
              generationOrEpoch: this._activityGeneration,
            }
          : null;
        this.commitActiveSummarySyncReservation(this._activeDispatchId ?? undefined);
        this._needsAuthRefreshBeforeNextSend = false;
        this._activeTurn?.resolve();
        this._activeTurn = null;
        this._activeDispatchEntries = [];
        this._activeDispatchProviderStarted = false;
        this.clearActiveDispatchOwner();
        this._activeDispatchStaleRecoveryStarted = false;
        try {
          quickCollabMirrorHooks?.onTurnComplete?.(
            this.sessionKey,
            completedEntries.map((entry) => entry.clientMessageId).filter((id): id is string => Boolean(id)),
            typeof message.content === 'string' ? message.content : '',
          );
        } catch (err) {
          logger.warn({ err, sessionKey: this.sessionKey }, 'quick-collab mirror onTurnComplete hook threw');
        }
        try {
          advisoryCouncilDriftHooks?.onSubstantiveTurn?.(this.sessionKey, {
            ...(completedTurnOriginSource ? { source: completedTurnOriginSource } : {}),
            ...(typeof message.content === 'string' ? { assistantText: message.content } : {}),
          });
        } catch { /* non-fatal watchdog hook */ }
        // Provider completion is authoritative terminal evidence for the
        // foreground turn. Some SDKs can deliver the final assistant message
        // without a matching final tool event for every previously-running
        // provider tool (or the timeline/display path may observe the tool
        // terminal while the runtime-local _openTools map misses it). Leaving
        // those open locally makes the activity reconciler map the subsequent
        // idle state back to running and blocks pending queue drain. Close any
        // remaining runtime-local tool evidence before drain/idle reconciliation.
        this.closeOpenTools('succeeded', 'provider_result');
        // Drain pending messages before transitioning to idle.
        // If there are queued messages, merge and send — status stays running.
        if (!this._drainPending()) {
          this.setStatus('idle');
          if (!compacted) {
            this.maybeAutoCompact(message);
            this.maybeAutoNudgeMissedAskQuestion(completedTurnEligible, message, sawAskQuestionTool);
          }
        }
      }),
      this.provider.onError((sid: string, error: ProviderError) => {
        if (sid !== this._providerSessionId) return;
        this._lastActivityAt = Date.now();
        if (this._unconfirmedProviderStop) {
          if (error.code === PROVIDER_ERROR_CODES.CANCELLED) {
            if (this._cancelledProviderErrorsToIgnore > 0) {
              this._cancelledProviderErrorsToIgnore--;
            } else {
              this.consumeExternalCompletionGraceCancel();
            }
          }
          this.recordProviderError(error);
          return; // Generic error/connection loss is not captured terminal proof.
        }
        if (this._externalCompletionSettlementsToIgnore > 0) {
          this._externalCompletionSettlementsToIgnore--;
          logger.warn(
            {
              sessionKey: this.sessionKey,
              status: this._status,
              errorCode: error.code,
              errorMessage: error.message,
              recoverable: error.recoverable,
            },
            'transport runtime ignored late provider error for externally completed dispatch',
          );
          this.reconcileIdleOrDrainAfterExternalSettlement(this._providerSessionId);
          return;
        }
        const consumedStopIgnore = error.code === PROVIDER_ERROR_CODES.CANCELLED
          && this._cancelledProviderErrorsToIgnore > 0;
        const consumedExternalGraceIgnore = !consumedStopIgnore
          && error.code === PROVIDER_ERROR_CODES.CANCELLED
          && this.consumeExternalCompletionGraceCancel();
        if (consumedStopIgnore || consumedExternalGraceIgnore) {
          if (consumedStopIgnore) this._cancelledProviderErrorsToIgnore--;
          logger.warn(
            {
              sessionKey: this.sessionKey,
              status: this._status,
              errorCode: error.code,
              errorMessage: error.message,
              recoverable: error.recoverable,
              pendingCount: this._pendingMessages.length,
            },
            consumedExternalGraceIgnore
              ? 'transport runtime ignored late provider cancellation for externally settled dispatch'
              : 'transport runtime ignored late provider cancellation for locally stopped dispatch',
          );
          // The cancellation belongs to the turn that STOP already settled
          // locally, so do not surface it as a user-visible error. It is still
          // an authoritative provider terminal signal: retry queued work now
          // and let the reconciler evaluate the provider snapshot. Only
          // zero-work stale/unattributed evidence may be ignored; real active
          // work, snapshot errors, and unavailable snapshots still block.
          if (!this.hasLocalActiveTurnWork() && this._pendingMessages.length > 0) {
            this.clearStalePendingCancelFallbackTimer();
            this._activeDispatchCancelled = false;
            this._activeDispatchProviderStarted = false;
            this.clearActiveDispatchOwner();
            this._activeDispatchStaleRecoveryStarted = false;
            if (this._drainPending()) return;
            if (this.isInProgressStatus(this._status)) this.setStatus('idle');
          }
          if (!this.hasActiveTurnWork() && this.isInProgressStatus(this._status)) {
            this.setStatus('idle');
          }
          return;
        }
        if (this.handleSdkTurnLostRecovery(error)) {
          return;
        }
        if (!this.hasLocalActiveTurnWork() && this._capacityRetryTimer !== null && this._capacityRetryEntryIds.length > 0) {
          // A duplicate/late error notification for the turn that already failed with capacity: the retry timer owns the
          // queued turn. Surfacing it as a session error would look like the retry had died (and the pair heartbeat would react).
          logger.debug({ sessionKey: this.sessionKey, errorCode: error.code }, 'transport runtime absorbed a late provider error while a capacity retry is pending');
          return;
        }
        if (!this.hasActiveTurnWork()) {
          // Late/out-of-band error with no active turn to reject. If there is no
          // queued work, keep the already-settled session idle instead of
          // resurrecting a stale provider callback into a user-visible error. If
          // queued work exists, fall through so recoverable/cancel errors can
          // drain it through the normal path; unrecoverable errors still surface
          // as terminal error without consuming the queue.
          logger.warn(
            {
              sessionKey: this.sessionKey,
              status: this._status,
              errorCode: error.code,
              errorMessage: error.message,
              recoverable: error.recoverable,
              pendingCount: this._pendingMessages.length,
            },
            'transport runtime got provider error without active turn',
          );
          if (this._pendingMessages.length === 0) {
            this.clearInferredCompactionObservation();
            this.clearStalePendingCancelFallbackTimer();
            this._activeDispatchCancelled = false;
            this._activeDispatchProviderStarted = false;
            this.clearActiveDispatchOwner();
            this._activeDispatchStaleRecoveryStarted = false;
            if (this.isInProgressStatus(this._status) || this._status === 'error') this.setStatus('idle');
            return;
          }
        }
        this.recordProviderError(error);
        // Capacity retry is safe only before provider admission. Once the
        // provider has started/accepted the send (or emitted side-effect
        // evidence), the outcome is ambiguous and the handoff must be
        // terminalized rather than released back into the durable queue.
        const capacityRetryEligible = this.canRetryBeforeProviderBoundary(error)
          && this.willRetryAsCapacity(error);
        const errorTurnOriginSource = this.resolveActiveTurnOriginSource();
        const errorDispatchId = this._activeDispatchId;
        const errorGeneration = this._activityGeneration;
        // A capacity failure that is about to be retried logs at debug: the episode start (warn) and the periodic count carry it.
        (capacityRetryEligible ? logger.debug : logger.warn).call(
          logger,
          {
            sessionKey: this.sessionKey,
            provider: this.provider.id,
            status: this._status,
            errorCode: error.code,
            errorMessage: error.message,
            recoverable: error.recoverable,
            pendingCount: this._pendingMessages.length,
            activeDispatchCount: this._activeDispatchEntries.length,
          },
          'transport runtime provider error',
        );
        // Capacity/overload is retryable on this exact session, even when the
        // SDK marked the error non-recoverable. Preserve the failed logical
        // turn and keep the runtime in-progress while the bounded timer owns
        // the next drain; never fail over or switch provider here.
        if (capacityRetryEligible && this.requeueAndScheduleCapacityRetry(error)) {
          this.emitDriftTurnFailure(
            `capacity-retry:${this._runtimeInstanceId}:${errorDispatchId ?? errorGeneration}:${this._capacityRetryAttempt}`,
            errorTurnOriginSource,
          );
          this.rollbackActiveSummarySyncReservation(this._activeDispatchId ?? undefined);
          this.clearInferredCompactionObservation();
          this._sending = false;
          this._activeTurn?.reject(error);
          this._activeTurn = null;
          this.clearStalePendingCancelFallbackTimer();
          this._activeDispatchProviderStarted = false;
          this._activeDispatchProviderAccepted = false;
          this._activeDispatchCancelled = false;
          this.closeOpenTools('errored', 'provider_error');
          this.clearActiveDispatchOwner();
          this._activeDispatchStaleRecoveryStarted = false;
          this.setStatus('thinking');
          return;
        }
        // Not retryable (permanent, or unclassified): a capacity episode that was in progress ends here.
        if (this._activeDispatchEntries.length > 0) this.cancelCapacityRetry(false);
        this.rollbackActiveSummarySyncReservation(this._activeDispatchId ?? undefined);
        this.clearInferredCompactionObservation();
        this._sending = false;
        this._activeTurn?.reject(error);
        this._activeTurn = null;
        this.clearStalePendingCancelFallbackTimer();
        const activeEntries = this._activeDispatchEntries;
        const hasProviderBoundaryEvidence = this._activeDispatchProviderStarted
          || this._activeDispatchProviderAccepted
          || this._activeDispatchHasSideEffectEvidence;
        if (hasProviderBoundaryEvidence) {
          this.settleActiveDispatchHandoffs(activeEntries, {
            providerStarted: this._activeDispatchProviderStarted,
            providerAccepted: this._activeDispatchProviderAccepted,
            sideEffectEvidence: this._activeDispatchHasSideEffectEvidence,
            reason: `provider_error:${error.code}`,
          });
        }
        this._activeDispatchProviderStarted = false;
        this.clearTurnAskQuestionState();
        this.closeOpenTools(error.code === 'CANCELLED' ? 'cancelled' : 'errored', error.code === 'CANCELLED' ? 'user_cancelled' : 'provider_error');
        if (this._activeDispatchId !== null) {
          this.clearDispatchCancellationState(this._activeDispatchId);
        }
        this.clearActiveDispatchOwner();
        this._activeDispatchStaleRecoveryStarted = false;
        // Only drain pending on recoverable/cancel errors — unrecoverable errors
        // (auth failure, provider down) would just fail again and consume queued messages.
        const canDrain = error.code === 'CANCELLED' || error.recoverable;
        this._activeDispatchCancelled = false;
        if (canDrain) {
          this._activeDispatchEntries = [];
          if (!hasProviderBoundaryEvidence) {
            this.settleAbandonedActiveDispatchEntries(activeEntries, `provider_error:${error.code}`, {
              preserveForRecovery: this.isPreservablePreAcceptanceError(error),
              dropReason: error.code === 'CANCELLED' ? 'user_cleared' : 'expired',
            });
          }
          if (this._drainPending()) return;
        }
        // A provider onError means the turn was ACCEPTED and then failed/produced
        // nothing (e.g. "exited without producing a response") — distinct from a
        // DELIVERY failure (handled in the dispatch catch with auto-retry). We do
        // NOT re-deliver here: queued work drains and moves on. Recoverable errors
        // and cancellations leave the session usable (idle); only genuinely
        // unrecoverable errors surface as a terminal error.
        if (error.code !== PROVIDER_ERROR_CODES.CANCELLED) {
          this.emitDriftTurnFailure(
            errorDispatchId !== null
              ? `dispatch:${this._runtimeInstanceId}:${errorDispatchId}`
              : `provider-error:${this._runtimeInstanceId}:${errorGeneration}:${error.code}`,
            errorTurnOriginSource,
          );
        }
        this.setStatus(canDrain ? 'idle' : 'error');
        if (!canDrain) {
          // Let synchronous status listeners preserve the active payload first
          // (CONNECTION_LOST / already-busy recovery needs it), then settle any
          // unowned pre-acceptance entries and clear local active state so
          // non-relaunch errors cannot wedge future sends or strand cron waits.
          this._activeDispatchEntries = [];
          if (!hasProviderBoundaryEvidence) {
            this.settleAbandonedActiveDispatchEntries(activeEntries, `provider_error:${error.code}`, {
              preserveForRecovery: this.isPreservablePreAcceptanceError(error),
            });
          }
          // The session-level queue is not tied to this one turn: a genuinely
          // unrecoverable provider error (crash, auth failure, restart) must
          // not leave anything queued behind it waiting forever for a turn
          // that will never resume. Drain it as a fresh turn; if the provider
          // really is down, the next attempt fails fast the same way instead
          // of the session sitting stuck in a permanent "working" state.
          this._drainPending();
        }
      }),
      ...(this.provider.onSessionInfo ? [this.provider.onSessionInfo((sid: string, info: SessionInfoUpdate) => {
        if (sid !== (this._providerSessionId ?? this._initializingProviderSessionId)) return;
        this._lastActivityAt = Date.now();
        this._onSessionInfoChange?.(info);
      })] : []),
      ...(this.provider.onStatus ? [this.provider.onStatus((sid: string, status: ProviderStatusUpdate) => {
        if (sid !== this._providerSessionId) return;
        this._lastActivityAt = Date.now();
        const activity = this.getActivitySnapshot();
        // Providers either report an explicit compactionOutcome (`committed` vs
        // `failed`) or only emit `status: 'compacting'` (legacy inference,
        // including provider-initiated foreground turns such as retained task
        // wakes). Bind the state to the active dispatch/generation while live
        // foreground work exists so cancel, error, idle late frames, or a
        // failed summary cannot misclassify an unrelated turn.
        const hasProviderForegroundWork = activity.blockingWorkCount > 0
          && !!activity.providerSnapshot
          && !this.hasLocallyCancelledActivityGeneration(activity.providerSnapshot);
        const hasLiveForegroundTurn = (this.hasLocalTurnInFlight() || hasProviderForegroundWork)
          && !this._activeDispatchCancelled
          && !this._currentActivityGenerationLocallyCancelled
          && !this._unconfirmedProviderStop
          && !this._stopQueueBarrier
          && this._recoverableRetryTimer === null
          && this._capacityRetryTimer === null;
        const hasVerifiedCommittedCompaction =
          status?.compactionOutcome === 'committed' && status?.compactionSessionVerified === true;
        if (hasLiveForegroundTurn) {
          const sameActive = this._compactionObservedDispatch?.dispatchId === this._activeDispatchId
            && this._compactionObservedDispatch?.generation === this._activityGeneration;
          if (status?.compactionOutcome === 'committed') {
            this._compactionObservedDispatch = {
              dispatchId: this._activeDispatchId,
              generation: this._activityGeneration,
              outcome: 'committed',
              originSource: this.resolveActiveTurnOriginSource() ?? this._activeDispatchOriginSource,
            };
          } else if (status?.compactionOutcome === 'failed') {
            if (!sameActive || this._compactionObservedDispatch?.outcome !== 'committed') {
              this._compactionObservedDispatch = null;
            }
          } else if (status?.status === 'compacting') {
            if (!sameActive || this._compactionObservedDispatch?.outcome !== 'committed') {
              this._compactionObservedDispatch = {
                dispatchId: this._activeDispatchId,
                generation: this._activityGeneration,
                outcome: 'inferred',
                originSource: this.resolveActiveTurnOriginSource() ?? this._activeDispatchOriginSource,
              };
            }
          }
        } else if (hasVerifiedCommittedCompaction) {
          // Even when locally cancelled or behind a Stop confirmation barrier, a verified
          // committed compaction must invalidate runtime injection caches without touching
          // session working status, Stop barriers, or next-turn cancellation state.
          const originSource = this._compactionObservedDispatch?.originSource
            ?? this.resolveActiveTurnOriginSource()
            ?? this._activeDispatchOriginSource;
          this.reinjectAfterCompaction('compaction', originSource);
        }
        const canKeepActive = this.hasActiveTurnWork() || activity.backgroundKeepsSessionRunning;
        if (!this._activeDispatchCancelled && status?.status && canKeepActive) {
          const nextStatus: AgentStatus = status.status === 'waiting' ? 'tool_running' : 'thinking';
          if (this._status === 'idle' || (!this.hasLocalTurnInFlight() && activity.backgroundKeepsSessionRunning && this._status !== nextStatus)) {
            this.setStatus(nextStatus);
          }
          if (
            activity.backgroundKeepsSessionRunning
            && !this.hasLocalTurnInFlight()
            && !this.hasActiveTurnWork()
            && !this.hasPendingAskQuestion()
            && this._pendingMessages.length > 0
          ) {
            if (!this.releaseAskQuestionBlockedHumanEntries({ drainReason: 'provider-background-only' })) {
              this.drainPendingIfNoActiveTurn('provider-background-only');
            }
          }
        } else if (
          !status?.status
          && !this.hasLocalTurnInFlight()
          && !canKeepActive
        ) {
          if (this._status === 'tool_running' || this._status === 'thinking') {
            this.setStatus('idle');
          }
          if (!this.hasPendingAskQuestion() && this._pendingMessages.length > 0) {
            if (!this.releaseAskQuestionBlockedHumanEntries({ drainReason: 'provider-status-idle' })) {
              this.drainPendingIfNoActiveTurn('provider-status-idle');
            }
          }
        }
      })] : []),
      ...(this.provider.onUsage ? [this.provider.onUsage((sid: string, _update: ProviderUsageUpdate) => {
        if (sid !== this._providerSessionId) return;
        this._lastActivityAt = Date.now();
      })] : []),
    );
    const unsubscribeToolCall = this.provider.onToolCall?.((sid: string, tool) => {
      if (sid !== this._providerSessionId) return;
      this._lastActivityAt = Date.now();
      this._lastProviderOutputAt = this._lastActivityAt;
      this._providerOutputSeq += 1;
      this._unacknowledgedActiveAppends = [];
      const backgroundedSubagent = isBackgroundedSdkSubagentTool(tool);
      this.recordToolActivity(tool);
      if (!this._activeDispatchCancelled && this._status === 'idle' && this.hasActiveTurnWork()) {
        this.setStatus('streaming');
      }
      if (!backgroundedSubagent && !tool.terminalSynthetic) this._activeDispatchHasSideEffectEvidence = true;
      if (this._activeDispatchId === null || !this._activeTurn || tool.terminalSynthetic) return;
      // Provider-visible tool events mean the SDK has already accepted work,
      // even if the shared-context dispatcher has not crossed its provider.send
      // callback boundary yet. STOP must then delegate to provider.cancel so
      // SDKs can abort/rotate poisoned sessions instead of taking the purely
      // local pre-send skip path.
      this._activeDispatchProviderStarted = true;
      this.markSdkTurnLostRecoveredOnProviderActivity();
    }) as unknown;
    if (typeof unsubscribeToolCall === 'function') {
      this._unsubscribes.push(unsubscribeToolCall as () => void);
    }
    if (this.provider.onApprovalRequest) {
      this.provider.onApprovalRequest((sid: string, req: ApprovalRequest) => {
        if (sid !== this._providerSessionId) return;
        this._lastActivityAt = Date.now();
        if (this.requiresSharedMachineAuthority()) {
          const cwd = getSession(this.sessionKey)?.projectDir;
          const capturedDispatchId = this._activeDispatchId;
          const capturedTurnEpoch = getParticipantToolTurnEpoch(this.sessionKey);
          void evaluateParticipantToolAccess({
            toolName: req.tool ?? '',
            description: req.description,
            inputPreview: req.inputPreview,
            cwd,
            ...(req.providerToolUseId ? { toolUseId: req.providerToolUseId } : {}),
          }, {
            cwd,
            sessionName: this.sessionKey,
            providerSessionId: sid,
            dispatchId: capturedDispatchId,
          }).then((decision) => {
            if (
              sid !== this._providerSessionId
              || this._activeDispatchId !== capturedDispatchId
              || getParticipantToolTurnEpoch(this.sessionKey) !== capturedTurnEpoch
              || !this.requiresSharedMachineAuthority()
            ) {
              return;
            }
            if (!decision.allow) {
              logger.warn(
                { sessionName: this.sessionKey, providerSessionId: sid, requestId: req.id, tool: req.tool },
                'Auto-denying sensitive-path approval request during shared-participant turn',
              );
              void this.provider.respondApproval?.(sid, req.id, false)?.catch((err: unknown) => {
                logger.warn({ sessionName: this.sessionKey, requestId: req.id, err }, 'Failed to auto-deny sensitive-path approval');
              });
              return;
            }
            this._activeDispatchHasSideEffectEvidence = true;
            this._onApprovalRequest?.(req);
          }).catch((err: unknown) => {
            if (
              sid !== this._providerSessionId
              || this._activeDispatchId !== capturedDispatchId
              || getParticipantToolTurnEpoch(this.sessionKey) !== capturedTurnEpoch
              || !this.requiresSharedMachineAuthority()
            ) {
              return;
            }
            logger.warn({ sessionName: this.sessionKey, providerSessionId: sid, requestId: req.id, err }, 'Participant privacy evaluation threw on approval; auto-denying');
            void this.provider.respondApproval?.(sid, req.id, false)?.catch(() => {});
          });
          return;
        }
        this._activeDispatchHasSideEffectEvidence = true;
        this._onApprovalRequest?.(req);
      });
    }
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  /** Register a callback for status changes (idle/streaming/thinking/error). */
  set onStatusChange(cb: (status: AgentStatus) => void) { this._onStatusChange = cb; }

  /** Register a callback fired only when a new turn or appended turn origin is admitted. */
  set onTurnAdmitted(
    cb: (
      origins: ReadonlyArray<Pick<PendingTransportMessage, 'collabMessageId' | 'sharedActor' | 'sharedMachineAuthority' | 'ownerMachineAuthority'>>,
      dispatchId: number | null,
    ) => number | null,
  ) {
    this._onTurnAdmitted = cb;
  }

  /** Register a callback for when pending messages are drained into a new turn. */
  set onDrain(cb: (messages: PendingTransportMessage[], mergedMessage: string, count: number, metadata: ActivityDrainMetadata) => void) { this._onDrain = cb; }
  set pendingDrainAdmission(cb: (message: PendingTransportMessage) => boolean | TransportQueueAdmissionDecision) { this._pendingDrainAdmission = cb; }
  set onActiveAppend(cb: (messages: PendingTransportMessage[], snapshot: QueueSnapshot) => void) { this._onActiveAppend = cb; }
  /** Register a callback fired exactly once when startup memory reaches the provider. */
  set onStartupMemoryInjected(cb: () => void) { this._onStartupMemoryInjected = cb; }
  /** Register a callback fired when Cloud Skill Docs startup/refreshed index is actually delivered. */
  set onCloudSkillDocsStartupDelivered(cb: (meta?: {
    epoch?: string | null;
    fingerprint?: string | null;
    lastVerifiedAt?: number | null;
    actorKey?: string | null;
    hadNonEmpty?: boolean;
    actorStates?: Record<string, CloudSkillDocsActorDeliveryState>;
    sharedHistory?: boolean;
    privateInThread?: boolean;
    threadScope?: CloudSkillDocsThreadScope;
  }) => void) {
    this._onCloudSkillDocsStartupDelivered = cb;
  }
  /** Register a callback fired when compaction clears delivered Cloud Skill Docs state. */
  set onCloudSkillDocsStartupCleared(cb: (options?: {
    preserveSharedHistory?: boolean;
    sharedHistory?: boolean;
    clearPrivateInThread?: boolean;
    clearThreadScope?: boolean;
    clearResumeIds?: boolean;
  }) => void) {
    this._onCloudSkillDocsStartupCleared = cb;
  }
  /** Register a callback for provider session metadata updates. */
  set onSessionInfoChange(cb: (info: SessionInfoUpdate) => void) { this._onSessionInfoChange = cb; }
  /** Register a callback fired when the provider session binds (becomes ready
   *  to accept sends). See `_onProviderSessionReady`. */
  set onProviderSessionReady(cb: () => void) { this._onProviderSessionReady = cb; }
  set onApprovalRequest(cb: (request: ApprovalRequest) => void) { this._onApprovalRequest = cb; }

  /** Set providerSessionId directly (restore from store without initialize). */
  setProviderSessionId(id: string): void {
    const wasUnset = !this._providerSessionId;
    if (this._providerSessionId !== id) {
      clearPreEvaluatedParticipantToolDecisions(this.sessionKey);
    }
    this._providerSessionId = id;
    if (wasUnset && id) this._notifyProviderSessionReady();
  }

  /** Fire the provider-session-ready callback. Safe to call repeatedly — the
   *  daemon's drain is idempotent (the resend queue is cleared before dispatch),
   *  so an overlapping launch drain + this hook re-deliver each entry at most
   *  once. */
  private _notifyProviderSessionReady(): void {
    const cb = this._onProviderSessionReady;
    if (!cb) return;
    try {
      cb();
    } catch (err) {
      logger.warn({ err }, 'onProviderSessionReady callback threw');
    }
  }
  setDescription(desc: string): void { this._description = clampUserSessionText(desc); }
  setSystemPrompt(prompt: string): void { this._systemPrompt = clampUserSessionText(prompt); }
  setCcPreset(ccPreset: string | null | undefined): void {
    const next = ccPreset?.trim() || undefined;
    if (this._ccPreset === next) return;
    this._ccPreset = next;
    if (this._providerSessionId) this.provider.refreshSessionSystemText?.(this._providerSessionId);
  }
  private currentIdentityLiveTarget() {
    const sessionName = this._sessionIdentity?.sessionName ?? this._identitySessionName ?? this.sessionKey;
    return {
      sessionName,
      ...(this._identityInstanceId ? { sessionInstanceId: this._identityInstanceId } : {}),
      ...(this._identityRuntimeEpoch ? { runtimeEpoch: this._identityRuntimeEpoch } : {}),
      runtime: this,
      ...(this._identityLaunchToken ? { launchToken: this._identityLaunchToken } : {}),
    };
  }
  getIdentityAuthState(): { effectiveHash: string | undefined; authorized: boolean } {
    return {
      effectiveHash: identityPromptHash(this._identityPrompt),
      authorized: Boolean(this._identityAuthSnapshot && this.isSnapshotCurrent(this._identityAuthSnapshot)),
    };
  }
  private isSnapshotCurrent(snapshot: IdentityAuthorizationSnapshot | null): boolean {
    if (!snapshot) return false;
    if (Object.keys(identityResolver).includes('isIdentityAuthorizationSnapshotCurrent')
      && typeof identityResolver.isIdentityAuthorizationSnapshotCurrent === 'function') {
      return identityResolver.isIdentityAuthorizationSnapshotCurrent(snapshot, this.currentIdentityLiveTarget());
    }
    return true;
  }
  private resolveCurrentTurnIdentityPrompt(): string | undefined {
    if (!this._identityPrompt) return undefined;
    if (this._identityAuthSnapshot && !this.isSnapshotCurrent(this._identityAuthSnapshot)) {
      const prev = this._identityPrompt;
      this._identityPrompt = this._identityPlainPrompt;
      this._identityAuthSnapshot = null;
      if (Object.keys(identityResolver).includes('clearAppliedSessionIdentityProof')
        && typeof identityResolver.clearAppliedSessionIdentityProof === 'function') {
        identityResolver.clearAppliedSessionIdentityProof(this._sessionIdentity?.sessionName ?? this._identitySessionName ?? this.sessionKey);
      }
      if (this._identityPrompt !== prev) {
        this.reinjectAfterCompaction('session_text');
      }
      return this._identityPlainPrompt;
    }
    return this._identityPrompt;
  }
  setIdentityPrompt(
    promptOrContract:
      | string
      | { prompt: string | undefined; plainPrompt?: string; snapshot?: IdentityAuthorizationSnapshot | null }
      | undefined,
  ): void {
    if (promptOrContract && typeof promptOrContract === 'object') {
      const nextPlain = promptOrContract.plainPrompt?.trim() || undefined;
      const nextSnapshot = promptOrContract.snapshot ?? null;
      this._identityPlainPrompt = nextPlain;
      this._identityHasPlainContract = true;
      if (nextSnapshot && !this.isSnapshotCurrent(nextSnapshot)) {
        this._identityPrompt = nextPlain;
        this._identityAuthSnapshot = null;
      } else {
        this._identityPrompt = promptOrContract.prompt?.trim() || undefined;
        this._identityAuthSnapshot = nextSnapshot;
      }
      return;
    }
    this._identityPrompt = promptOrContract?.trim() || undefined;
    this._identityPlainPrompt = this._identityPrompt;
    this._identityHasPlainContract = false;
    this._identityAuthSnapshot = null;
  }
  refreshIdentityPrompt(): void {
    this.reinjectAfterCompaction('session_text');
  }
  /** Mark that the next non-slash turn must emit a fresh `<important-memories>` prefix. */
  markImportantMemoryRefresh(reason: ImportantMemoryResetReason): void {
    this._importantMemoryRefreshReason = reason;
  }
  /**
   * Update the session-stable IM.codes identity injected into every
   * transport turn's `sessionSystemText`. Daemon-injected and NOT subject
   * to `USER_SESSION_TEXT_MAX_CHARS` — see p2p audit 37bfbb85-430 N-A.
   */
  setSessionIdentity(
    sessionName: string,
    label: string | null | undefined,
    role?: SessionRecord['role'],
  ): void {
    const exact = sessionName.trim();
    if (!exact) return;
    if (this._sessionIdentity && this._sessionIdentity.sessionName !== exact) {
      if (this._agyRegisteredSystemContracts.size && this._agySystemContractInstance && this._agySystemContractOwner) {
        getTransportQueueStore().writeSessionSystemContracts(this.sessionKey,this._agySystemContractInstance,
          this._agySystemContractOwner,this._agySystemContractEpoch,
          [...this._agyRegisteredSystemContracts.keys()].map(contractId => ({contractId,body:''})));
      }
      this._agyRegisteredSystemContracts.clear();
    }
    // `role` is the authoritative session-record value. It gates the per-turn
    // Brain delegation contract, so it must never be derived from sessionName.
    this._sessionIdentity = {
      sessionName: exact,
      label: label?.trim() || null,
      ...(role ? { role } : {}),
    };
  }
  setSupervisionSnapshotResolver(
    resolver: (() => Pick<SessionSupervisionSnapshot, 'mode'> | null | undefined) | null,
  ): void {
    this._supervisionSnapshotResolver = resolver;
  }

  /**
   * This turn's answer from the single supervision mode authority. Anything that
   * prevents establishing the mode -- no resolver, a throwing resolver, an
   * unknown mode -- answers false: automatic supervision fails closed.
   */
  private resolveAutomaticSupervisionEnabled(): boolean {
    const resolver = this._supervisionSnapshotResolver;
    if (!resolver) return false;
    try {
      return isAutomaticSupervisionEnabled(resolver() ?? null);
    } catch (err) {
      logger.warn({ err, sessionKey: this.sessionKey }, 'supervision mode unavailable; treating automatic supervision as off');
      return false;
    }
  }
  /**
   * Default-ON audit mode authority for `pairs`-engine Brain sessions.
   * Absent snapshot or resolver error keeps audit mode enabled unless the
   * user explicitly saved mode='off' or mode='supervised'.
   */
  private resolveAuditModeEnabled(): boolean {
    const resolver = this._supervisionSnapshotResolver;
    if (!resolver) return true;
    try {
      return isAuditModeEnabled(resolver() ?? null);
    } catch (err) {
      logger.warn({ err, sessionKey: this.sessionKey }, 'audit mode unavailable; defaulting audit mode to on');
      return true;
    }
  }
  /**
   * Which task-pair engine state governs this session's manual-audited-work
   * contract: `pairs`, `legacy`, or `off` (no engine explicitly configured,
   * or the project is unknown -- neither pairs nor legacy automation may
   * run, so the contract must not fall back to `pairs` or `legacy` just
   * because it isn't the other one). A Brain of a project with supervision off
   * still gets the pairs contract (its manual-only variant): manual pairs work
   * in every supervision mode.
   */
  private resolveTaskPairEngine(): TaskPairEngineState {
    // No `!project` short-circuit: resolveTaskPairEngineState already checks
    // the env override before it needs a project, and an override must win
    // even for a session whose project cannot be resolved.
    try {
      return resolveTaskPairPromptEngineState(this.sessionKey);
    } catch {
      return 'off';
    }
  }
  /**
   * The pair workspace this turn must run in (an open pair's executor/auditor),
   * resolved from live pair state on every turn so nothing needs reverting when
   * the pair ends. Never throws: a turn must not fail because of a lookup.
   */
  private resolvePairTurnCwd(): string | undefined {
    try {
      return resolveTaskPairTurnCwd(this.sessionKey)?.cwd;
    } catch (err) {
      logger.warn({ err, sessionKey: this.sessionKey }, 'pair turn cwd unavailable; the turn runs in the session cwd');
      return undefined;
    }
  }
  private resolveSessionUiLocale(): string | undefined {
    try {
      const visited = new Set<string>();
      let currentKey: string | undefined = this.sessionKey;
      while (currentKey && !visited.has(currentKey)) {
        visited.add(currentKey);
        const record = getSession(currentKey);
        if (!record) break;
        const cfg = record.transportConfig;
        const cfgObj = cfg && typeof cfg === 'object' && !Array.isArray(cfg)
          ? cfg
          : undefined;
        const rawTopLevel = cfgObj?.[TRANSPORT_CONFIG_UI_LOCALE_KEY];
        const rawSupervision = cfgObj?.[SUPERVISION_TRANSPORT_CONFIG_KEY];
        const rawSnapshotUiLocale = rawSupervision && typeof rawSupervision === 'object' && !Array.isArray(rawSupervision)
          ? (rawSupervision as Record<string, unknown>).uiLocale
          : undefined;
        const normalized = normalizeStrictUiLocaleTag(rawTopLevel)
          ?? normalizeStrictUiLocaleTag(rawSnapshotUiLocale);
        if (normalized) return normalized;
        currentKey = record.parentSession?.trim() || undefined;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }
  get modelIntentRevision(): number { return this._modelIntentRevision; }

  setPendingModelConfirmPromise(promise: Promise<void>): void {
    const tracked = promise.catch(() => {}).finally(() => {
      if (this._pendingModelConfirmPromise === tracked) {
        this._pendingModelConfirmPromise = null;
      }
    });
    this._pendingModelConfirmPromise = tracked;
  }

  async awaitPendingModelConfirmation(): Promise<string | undefined> {
    const pending = this._pendingModelConfirmPromise;
    if (pending) await pending;
    return this._systemPrompt;
  }

  setAgentId(agentId: string): void {
    this._modelIntentRevision += 1;
    const changed = this._agentId !== agentId;
    this._agentId = agentId;
    if (changed) this.reinjectAfterCompaction('session_text');
    if (this._providerSessionId) {
      this.provider.setSessionAgentId?.(this._providerSessionId, agentId);
    }
  }
  get supportsConfirmedModelSelection(): boolean { return typeof this.provider.applySessionModel === 'function'; }

  getOpencodePreset(): import('../../shared/cc-presets.js').OpencodePresetConfig | undefined {
    return this._lastInitConfig?.opencodePreset;
  }

  async applyAgentId(agentId: string): Promise<import('../../shared/session-model-control.js').SessionModelApplied> {
    this._modelIntentRevision += 1;
    const sid = this._providerSessionId;
    if (!sid || !this.provider.applySessionModel) {
      this.setAgentId(agentId);
      return SESSION_MODEL_APPLIED.NEXT_START;
    }
    const applied = await this.provider.applySessionModel(sid, agentId);
    // The caller rechecks the complete durable runtime owner after this await.
    if (this._providerSessionId !== sid) throw new Error('Model selection owner changed');
    const changed = this._agentId !== agentId;
    this._agentId = agentId;
    if (changed) this.reinjectAfterCompaction('session_text');
    return applied;
  }

  setEffort(effort: TransportEffortLevel): void {
    this._effort = effort;
    if (this._providerSessionId) {
      this.provider.setSessionEffort?.(this._providerSessionId, effort);
    }
  }

  /**
   * Switches this session's provider service tier -- Codex's "Fast" being the
   * one that spends plan usage faster. Rejects rather than pretending when the
   * provider has no tier or the session has not been created yet, so a viewer's
   * "turn it off" never reports success it cannot deliver.
   */
  async setServiceTier(tier: string): Promise<void> {
    if (!this.provider.capabilities.serviceTier || !this.provider.setServiceTier) {
      throw new Error('service_tier_unsupported');
    }
    if (!this._providerSessionId) throw new Error('service_tier_no_session');
    await this.provider.setServiceTier(this._providerSessionId, tier);
  }

  /**
   * How the provider serving this runtime keeps native agent tools out of
   * managed work, and for a `session_fence` provider the fence of THIS
   * runtime's provider session. Anything the provider cannot state or answer
   * is reported as an unproven default, never as a fence.
   */
  async resolveNativeAgentAdmission(): Promise<{ mode: NativeAgentAdmissionMode; fence?: NativeAgentFence }> {
    const mode = readNativeAgentAdmissionMode(this.provider.capabilities?.nativeAgentAdmission);
    if (mode !== NATIVE_AGENT_ADMISSION_MODES.SESSION_FENCE) return { mode };
    const providerSessionId = this._providerSessionId;
    if (!providerSessionId || !this.provider.getNativeAgentFence) {
      return { mode, fence: NATIVE_AGENT_FENCES.PROVIDER_DEFAULT };
    }
    try {
      return { mode, fence: await this.provider.getNativeAgentFence(providerSessionId) };
    } catch (error) {
      logger.warn({ provider: this.provider.id, providerSessionId, error }, 'native agent fence query failed; treating as unproven');
      return { mode, fence: NATIVE_AGENT_FENCES.PROVIDER_DEFAULT };
    }
  }

  get providerId(): string { return this.provider.id; }
  get providerSessionId(): string | null { return this._providerSessionId; }
  get sending(): boolean { return this._sending; }
  get lastProviderError(): { code: string; message: string; recoverable: boolean; at: number } | null {
    if (!this._lastProviderError) return null;
    return {
      code: this._lastProviderError.code,
      message: this._lastProviderError.message,
      recoverable: this._lastProviderError.recoverable,
      at: this._lastProviderErrorAt,
    };
  }
  /** Number of messages waiting in the queue. */
  get pendingCount(): number { return this._pendingMessages.length; }
  /** Monotonic version of the pending-queue. See `_pendingVersion`. */
  get pendingVersion(): number { return this._pendingVersion; }
  /** Snapshot of queued messages waiting to be drained (legacy text-only view). */
  get pendingMessages(): string[] { return this._pendingMessages.map((entry) => entry.text); }
  /** Snapshot of queued messages waiting to be drained (stable entity ids for UI/edit/undo). */
  get pendingEntries(): PendingTransportMessage[] { return this._pendingMessages.map(publicPendingEntry); }
  /** Snapshot of queued messages for internal resend preservation, including idempotency markers. */
  get pendingEntriesForResend(): PendingTransportMessage[] { return this._pendingMessages.map((entry) => ({ ...entry })); }
  /** Snapshot of the message entries currently being dispatched. */
  get activeDispatchEntries(): PendingTransportMessage[] { return this._activeDispatchEntries.map(publicPendingEntry); }
  /** Snapshot of active entries for internal resend preservation, including idempotency markers. */
  get activeDispatchEntriesForResend(): PendingTransportMessage[] { return this._activeDispatchEntries.map((entry) => ({ ...entry })); }

  /**
   * Every message that fed the CURRENT turn: the dispatched entries and whatever was appended into the running turn since. The turn's
   * origin class is the weakest of them (a participant anywhere makes it participant-origin).
   */
  private resolveActiveTurnOriginSource(
    overrideEntries?: readonly Partial<Pick<PendingTransportMessage, 'originSource'>>[],
  ): string | undefined {
    const appended = this._appendedTurnOrigins;
    const stillSameTurn = appended !== null && (
      appended.dispatchId !== null
        ? appended.dispatchId === this._activeDispatchId
        : appended.turn !== null && appended.turn === this._activeTurn
    );
    const baseEntries = overrideEntries ?? this._activeDispatchEntries;
    const entries: Array<Partial<Pick<PendingTransportMessage, 'originSource'>>> = stillSameTurn
      ? [...baseEntries, ...appended.entries]
      : [...baseEntries];
    if (entries.length === 0) return this._activeDispatchOriginSource;
    return entries.every((entry) => entry.originSource === ADVISORY_COUNCIL_L1_SOURCE)
      ? ADVISORY_COUNCIL_L1_SOURCE
      : undefined;
  }

  private emitDriftTurnFailure(failureKey: string, source?: string): void {
    try {
      advisoryCouncilDriftHooks?.onTurnFailure?.(this.sessionKey, {
        failureKey,
        ...(source ? { source } : {}),
      });
    } catch { /* non-fatal watchdog hook */ }
  }

  private turnOriginEntries(): Array<Pick<PendingTransportMessage, 'collabMessageId' | 'sharedActor' | 'sharedMachineAuthority' | 'ownerMachineAuthority' | 'authorityIssueSeq' | 'originSource'>> {
    const appended = this._appendedTurnOrigins;
    const stillSameTurn = appended !== null && (
      appended.dispatchId !== null
        ? appended.dispatchId === this._activeDispatchId
        : appended.turn !== null && appended.turn === this._activeTurn
    );
    return stillSameTurn ? [...this._activeDispatchEntries, ...appended.entries] : this._activeDispatchEntries;
  }

  getTurnOriginSummary(): SdkTurnOriginSummary {
    return summarizeSdkTurnOrigins(this.turnOriginEntries());
  }

  /**
   * Whether the active turn (or, when idle, the most recently dispatched turn)
   * contains at least one real human-user-triggered entry. Returns `null` only
   * before any turn has ever been dispatched on this runtime instance.
   */
  isCurrentTurnUserTriggered(): boolean | null {
    const entries = this.turnOriginEntries() as Array<
      Partial<Pick<
        PendingTransportMessage,
        | 'clientMessageId'
        | 'text'
        | 'messageOrigin'
        | 'peerAudit'
        | 'delegationReply'
        | 'supervisionReference'
        | 'commandMode'
        | 'askQuestionAutoNudge'
        | 'askAnswer'
        | 'askAsyncAnswer'
        | 'askDeferredInternal'
      >>
    >;
    if (entries.length > 0) {
      return entries.some(isUserTriggeredTurnEntry);
    }
    return this._lastTurnUserTriggered;
  }

  /**
   * Pre-bind an out-of-band in-place `ask.answer` into the currently active turn's
   * origin/authority state (weakest-sender rule) BEFORE issuing the provider call.
   * Returns a turn-pinned settlement handle, or `null` when no active turn exists.
   * Neither `commit()` nor `rollback()` can mutate a later replacement turn.
   */
  beginInPlaceAnswerOrigin(
    entry: Pick<PendingTransportMessage, 'sharedActor' | 'sharedMachineAuthority' | 'ownerMachineAuthority' | 'authorityIssueSeq'>,
  ): { commit: () => void; rollback: () => void } | null {
    if (this._activeDispatchId === null && this._activeTurn === null) {
      return null;
    }
    const boundDispatchId = this._activeDispatchId;
    const boundTurn = this._activeTurn;
    const token = Symbol('in-place-origin');
    const isSameBoundTurn = (): boolean => (
      boundDispatchId !== null
        ? this._activeDispatchId === boundDispatchId
        : this._activeDispatchId === null && this._activeTurn === boundTurn
    );
    const appended = this._appendedTurnOrigins;
    const sameTurn = appended !== null && (
      appended.dispatchId !== null
        ? appended.dispatchId === boundDispatchId
        : appended.turn !== null && appended.turn === boundTurn
    );
    const kept = sameTurn ? appended.entries : [];
    this._appendedTurnOrigins = {
      dispatchId: boundDispatchId,
      turn: boundTurn,
      entries: [
        ...kept,
        {
          ...(entry.sharedActor ? { sharedActor: entry.sharedActor } : {}),
          ...(entry.sharedMachineAuthority ? { sharedMachineAuthority: entry.sharedMachineAuthority } : {}),
          ...(entry.ownerMachineAuthority ? { ownerMachineAuthority: entry.ownerMachineAuthority } : {}),
          ...(typeof entry.authorityIssueSeq === 'number' ? { authorityIssueSeq: entry.authorityIssueSeq } : {}),
          _inPlaceToken: token,
        },
      ],
    };
    this.notifyTurnAdmitted();

    let settled = false;
    return {
      commit: () => {
        settled = true;
      },
      rollback: () => {
        if (settled) return;
        settled = true;
        if (!isSameBoundTurn()) return;
        const current = this._appendedTurnOrigins;
        if (!current) return;
        const matchesCurrent = current.dispatchId !== null
          ? current.dispatchId === boundDispatchId
          : current.turn === boundTurn;
        if (!matchesCurrent) return;
        this._appendedTurnOrigins = {
          dispatchId: current.dispatchId,
          turn: current.turn,
          entries: current.entries.filter((e) => e._inPlaceToken !== token),
        };
        this.notifyTurnAdmitted();
      },
    };
  }

  /**
   * Bind an out-of-band in-place `ask.answer` into the currently active turn's
   * origin/authority state (weakest-sender rule), so a shared participant's
   * answer immediately downgrades an owner-started paused turn and enforces
   * participant constraints for the rest of that turn.
   */
  recordInPlaceAnswerOrigin(
    entry: Pick<PendingTransportMessage, 'sharedActor' | 'sharedMachineAuthority' | 'ownerMachineAuthority' | 'authorityIssueSeq'>,
  ): void {
    if (this.beginInPlaceAnswerOrigin(entry)) return;
    const appended = this._appendedTurnOrigins;
    const sameTurn = appended !== null && (
      appended.dispatchId !== null
        ? appended.dispatchId === this._activeDispatchId
        : appended.turn !== null && appended.turn === this._activeTurn
    );
    const kept = sameTurn ? appended.entries : [];
    this._appendedTurnOrigins = {
      dispatchId: this._activeDispatchId,
      turn: this._activeTurn,
      entries: [
        ...kept,
        {
          ...(entry.sharedActor ? { sharedActor: entry.sharedActor } : {}),
          ...(entry.sharedMachineAuthority ? { sharedMachineAuthority: entry.sharedMachineAuthority } : {}),
          ...(entry.ownerMachineAuthority ? { ownerMachineAuthority: entry.ownerMachineAuthority } : {}),
          ...(typeof entry.authorityIssueSeq === 'number' ? { authorityIssueSeq: entry.authorityIssueSeq } : {}),
        },
      ],
    };
    this.notifyTurnAdmitted();
  }

  /** Opaque authority for the active turn only; ambiguity fails closed. */
  getActiveSharedMachineAuthority(): string | null {
    const summary = this.getTurnOriginSummary();
    return summary.state === 'participant' ? summary.authority : null;
  }

  /** Opaque owner-turn authority for non-participant turns only; any participant or unstamped origin fails closed. */
  getActiveOwnerMachineAuthority(): string | null {
    const summary = this.getTurnOriginSummary();
    return summary.state === 'owner' ? summary.authority : null;
  }

  requiresSharedMachineAuthority(): boolean {
    const summary = this.getTurnOriginSummary();
    return summary.state === 'participant' || summary.state === 'mixed';
  }

  getParticipantToolBinding(): { providerSessionId: string | null; dispatchId: number | null } {
    return {
      providerSessionId: this._providerSessionId,
      dispatchId: this._activeDispatchId,
    };
  }

  /** The participant users that fed the current turn (for stamping what this turn sends onward). */
  activeTurnParticipantUserIds(): string[] {
    return [...new Set(this.turnOriginEntries()
      .filter((entry) => entry.sharedActor?.effectiveActorRole === 'participant')
      .map((entry) => entry.sharedActor!.actorUserId)
      .filter((id) => typeof id === 'string' && id))];
  }

  getActiveTreeGeneration(): number | null {
    return this._activeDispatchEntries.length > 0 ? this._activeTreeGeneration : null;
  }

  private didTurnAuthorityScrubAcross(
    preAppendScrubGen: number,
    preAppendFence: TurnAuthorityFence,
  ): boolean {
    return this._turnAuthorityScrubGeneration !== preAppendScrubGen || !preAppendFence.isCurrent();
  }

  private scrubEntryTurnAuthorities(
    entry: Pick<PendingTransportMessage, 'sharedMachineAuthority' | 'ownerMachineAuthority' | 'authorityIssueSeq'>,
  ): void {
    delete entry.sharedMachineAuthority;
    delete entry.ownerMachineAuthority;
    delete entry.authorityIssueSeq;
  }

  scrubTurnAuthorities(): void {
    this._turnAuthorityScrubGeneration += 1;
    for (const entry of this._activeDispatchEntries) this.scrubEntryTurnAuthorities(entry);
    const keptPending: PendingTransportMessage[] = [];
    const scrubbedCollabPending: Array<{ clientMessageId: string; collabMessageId: string }> = [];
    for (const entry of this._pendingMessages) {
      this.scrubEntryTurnAuthorities(entry);
      const collabMessageId = entry.collabMessageId ?? extractCollabMessageIdFromSharedActor(entry.sharedActor);
      if (collabMessageId) {
        scrubbedCollabPending.push({ clientMessageId: entry.clientMessageId, collabMessageId });
      } else {
        keptPending.push(entry);
      }
    }
    if (scrubbedCollabPending.length > 0) {
      this._pendingMessages = keptPending;
      this._pendingVersion++;
      for (const item of scrubbedCollabPending) {
        this._queuedViaRuntimeIds.delete(item.clientMessageId);
        this._pendingAuthorityRetryAttempts.delete(item.clientMessageId);
        try {
          getTransportQueueStore().drop(this.sessionKey, item.clientMessageId, 'user_cleared', undefined, this.queueRecipient ?? null);
        } catch (err) {
          logger.warn({ err, sessionKey: this.sessionKey, clientMessageId: item.clientMessageId }, 'scrubTurnAuthorities: sqlite drop failed for scrubbed collab pending entry');
        }
        notifyCollabResendScrubbed(item.collabMessageId, this.sessionKey);
      }
      notifyRootTreeBusyReleased(this.sessionKey);
    }
    for (const item of this._unacknowledgedActiveAppends) this.scrubEntryTurnAuthorities(item.entry);
    for (const batch of this._inFlightActiveAppends.values()) {
      for (const entry of batch) this.scrubEntryTurnAuthorities(entry);
    }
    if (this._appendedTurnOrigins) {
      for (const entry of this._appendedTurnOrigins.entries) this.scrubEntryTurnAuthorities(entry);
    }
    this._activeTreeGeneration = null;
  }

  /**
   * Remove one server-rejected owner token from active/queued/appended turn entries
   * without disturbing participant grants or newer owner grants.
   */
  scrubMatchingOwnerAuthority(usedAuthority: string): boolean {
    if (!usedAuthority) return false;
    let scrubbed = false;
    const clearIfMatch = (entry: Pick<PendingTransportMessage, 'ownerMachineAuthority'>): void => {
      if (entry.ownerMachineAuthority === usedAuthority) {
        delete entry.ownerMachineAuthority;
        scrubbed = true;
      }
    };
    for (const entry of this._activeDispatchEntries) clearIfMatch(entry);
    for (const entry of this._pendingMessages) clearIfMatch(entry);
    for (const item of this._unacknowledgedActiveAppends) clearIfMatch(item.entry);
    for (const batch of this._inFlightActiveAppends.values()) {
      for (const entry of batch) clearIfMatch(entry);
    }
    if (this._appendedTurnOrigins) {
      for (const entry of this._appendedTurnOrigins.entries) clearIfMatch(entry);
    }
    return scrubbed;
  }

  private notifyTurnAdmitted(): void {
    if (!this._onTurnAdmitted) return;
    try {
      const generation = this._onTurnAdmitted(this.turnOriginEntries(), this._activeDispatchId);
      this._activeTreeGeneration = typeof generation === 'number' ? generation : null;
    } catch {
      this._activeTreeGeneration = null;
    }
  }

  getProviderOutputSilenceMs(nowMs: number = Date.now(), liveThinkingAt?: number | null): number | null {
    const resolvedThinkingAt = liveThinkingAt === undefined
      ? this.getActivitySnapshot().lastThinkingAt
      : liveThinkingAt;
    const validThinkingAt = typeof resolvedThinkingAt === 'number'
      && Number.isFinite(resolvedThinkingAt)
      && resolvedThinkingAt > 0
      ? resolvedThinkingAt
      : 0;
    if (this._activeDispatchStartedAt > 0) {
      const clampedThinkingAt = validThinkingAt >= this._activeDispatchStartedAt ? validThinkingAt : 0;
      const anchor = Math.max(this._lastProviderOutputAt, this._activeDispatchStartedAt, clampedThinkingAt);
      return Math.max(0, nowMs - anchor);
    }
    const anchor = Math.max(this._lastProviderOutputAt, validThinkingAt);
    return anchor > 0 ? Math.max(0, nowMs - anchor) : null;
  }

  /**
   * Re-queue any active-turn steering messages that were admitted to the
   * provider into an active turn that produced zero subsequent provider output.
   * Placed at the front of the FIFO in chronological order with
   * `timelineCommitted: true` so recovery replays them without duplicating user
   * chat bubbles.
   */
  requeueUnacknowledgedActiveAppendsFront(): PendingTransportMessage[] {
    if (this._unacknowledgedActiveAppends.length === 0) return [];
    const replayed = this._unacknowledgedActiveAppends.map(({ entry }) => {
      const clone: PendingTransportMessage = {
        ...entry,
        timelineCommitted: true,
        historyCommitted: true,
      };
      delete clone.deliveryMode;
      delete clone.activeTurnDeliveryKind;
      delete clone.queueHandoff;
      delete clone.appendFallbackReason;
      return clone;
    });
    this._unacknowledgedActiveAppends = [];
    for (const entry of replayed) {
      try {
        getTransportQueueStore().clearDeliveryTombstone(this.sessionKey, entry.clientMessageId);
        this.enqueueEntryDurably(entry, 'front', true);
      } catch (err) {
        logger.warn(
          { err, sessionKey: this.sessionKey, clientMessageId: entry.clientMessageId },
          'transport queue sqlite enqueue failed when replaying unacknowledged active append; keeping runtime-local queue',
        );
      }
    }
    this._pendingMessages.unshift(...replayed);
    this._pendingVersion++;
    return replayed;
  }

  getDiagnosticSnapshot(
    nowMs: number = Date.now(),
    options?: ProviderActiveWorkSnapshotOptions,
  ): TransportRuntimeDiagnosticSnapshot {
    let providerDiagnostics: Record<string, unknown> | null | undefined;
    if (this._providerSessionId) {
      try {
        providerDiagnostics = this.provider.getSessionDiagnostics?.(this._providerSessionId);
      } catch (err) {
        logger.warn({
          provider: this.provider.id,
          providerSessionId: this._providerSessionId,
          err,
        }, 'Transport provider diagnostics read failed');
      }
    }
    const activitySnapshot = this.getActivitySnapshot(options);
    const oldestUnacked = this._unacknowledgedActiveAppends[0]?.appendedAt ?? null;
    return {
      status: this._status,
      sending: this._sending,
      pendingCount: this._pendingMessages.length,
      pendingVersion: this._pendingVersion,
      activeDispatchCount: this._activeDispatchEntries.length,
      stalePendingRecoveryActive: this._activeDispatchStaleRecoveryStarted,
      providerSessionBound: !!this._providerSessionId,
      ...(providerDiagnostics ? { providerDiagnostics } : {}),
      ...(this.lastProviderError ? { lastProviderError: this.lastProviderError } : {}),
      lastActivityAt: this._lastActivityAt,
      lastActivityAgeMs: Math.max(0, nowMs - this._lastActivityAt),
      lastProviderOutputAt: this._lastProviderOutputAt,
      lastProviderOutputAgeMs: this._lastProviderOutputAt > 0 ? Math.max(0, nowMs - this._lastProviderOutputAt) : null,
      ...(this._activeDispatchStartedAt > 0 ? { activeDispatchStartedAt: this._activeDispatchStartedAt } : {}),
      providerOutputSilenceMs: this.getProviderOutputSilenceMs(nowMs, activitySnapshot.lastThinkingAt),
      unacknowledgedActiveAppendCount: this._unacknowledgedActiveAppends.length,
      oldestUnacknowledgedActiveAppendAt: oldestUnacked,
      activityGeneration: this.currentActivityGeneration(),
      ...(this._lastCompletedTurn ? { completedTurn: { ...this._lastCompletedTurn } } : {}),
      blockingWorkCount: activitySnapshot.blockingWorkCount,
      backgroundWorkCount: activitySnapshot.backgroundWorkCount,
      ...(activitySnapshot.backgroundKeepsSessionRunning ? { backgroundKeepsSessionRunning: true } : {}),
      ...(activitySnapshot.lastBackgroundProgressAt !== null ? { lastBackgroundProgressAt: activitySnapshot.lastBackgroundProgressAt } : {}),
      ...(activitySnapshot.lastThinkingAt !== null ? { lastThinkingAt: activitySnapshot.lastThinkingAt } : {}),
      ...(activitySnapshot.streamTimeoutCount > 0 && activitySnapshot.lastStreamTimeoutAt !== null
        ? {
            lastStreamTimeoutAt: activitySnapshot.lastStreamTimeoutAt,
            streamTimeoutCount: activitySnapshot.streamTimeoutCount,
          }
        : {}),
      ...(activitySnapshot.retryableErrorCount > 0 && activitySnapshot.lastRetryableErrorAt !== null
        ? {
            lastRetryableErrorAt: activitySnapshot.lastRetryableErrorAt,
            retryableErrorCount: activitySnapshot.retryableErrorCount,
          }
        : {}),
      activeToolCount: activitySnapshot.activeToolCount,
      busyReasons: activitySnapshot.busyReasons,
      ...(this._capacityRetryStartedAt > 0
        ? { capacityRetry: { attempt: this._capacityRetryAttempt, retryAt: this._capacityRetryAt, since: this._capacityRetryStartedAt, error: this._capacityRetryError } }
        : {}),
    };
  }

  /**
   * Codex-only store-driven settle backstop passthrough. Delegates to the
   * CodexSdkProvider's rollout-terminality backstop when this runtime is bound
   * to a codex-sdk provider session; a no-op (returns false) for every other
   * provider. Feature-detected structurally so this module needs no dependency
   * on the codex provider type. The always-on health poll calls this so a turn
   * the rollout proves complete cannot stay "working" forever after the
   * per-turn settle timer / fs.watch is torn down.
   */
  async reconcileCompletedCodexTurnFromRollout(
    opts: ProviderRolloutCompletionReconcileOptions = {},
  ): Promise<boolean> {
    const sid = this._providerSessionId;
    if (!sid) return false;
    const provider = this.provider as unknown as {
      settleCompletedTurnFromRolloutBackstop?: (
        sessionId: string,
        opts?: ProviderRolloutCompletionReconcileOptions,
      ) => Promise<boolean>;
    };
    if (typeof provider.settleCompletedTurnFromRolloutBackstop !== 'function') return false;
    const runtimeHasActiveDispatchOwnership = Boolean(
      this._sending
      || this._activeTurn
      || this._activeDispatchEntries.length > 0,
    );
    return provider.settleCompletedTurnFromRolloutBackstop(sid, {
      ...opts,
      // This is stronger evidence than the provider's tool/turn bookkeeping:
      // an in-progress UI status with no send and no dispatch entries means the
      // runtime has nothing that can legitimately own the terminal rollout.
      // A fresh dispatch installs its entries before provider.send(), so the
      // pre-start/bootstrap window never satisfies this predicate.
      runtimeHasNoDispatchOwnership:
        this.isInProgressStatus(this._status)
        && !this._sending
        && !this._activeTurn
        && this._activeDispatchEntries.length === 0,
      runtimeActivityGeneration: this.currentActivityGeneration(),
      runtimeHasActiveDispatchOwnership,
      runtimeActiveDispatchProviderStarted:
        runtimeHasActiveDispatchOwnership && this._activeDispatchProviderStarted,
    });
  }

  /**
   * Post-restart check: returns true if the provider's Codex rollout tail
   * proves the interrupted turn already reached `task_complete`.
   */
  async hasCompletedCodexRolloutTurn(): Promise<boolean> {
    const sid = this._providerSessionId;
    if (!sid) return false;
    const provider = this.provider as unknown as {
      hasCompletedRolloutTurn?: (sessionId: string) => Promise<boolean>;
    };
    if (typeof provider.hasCompletedRolloutTurn !== 'function') return false;
    return provider.hasCompletedRolloutTurn(sid);
  }

  private supportsCodexRolloutBackstop(): boolean {
    return typeof (this.provider as unknown as {
      settleCompletedTurnFromRolloutBackstop?: unknown;
    }).settleCompletedTurnFromRolloutBackstop === 'function';
  }

  private shouldKeepCodexRolloutBackstopRunning(): boolean {
    return Boolean(this._providerSessionId)
      && this.supportsCodexRolloutBackstop()
      && Boolean(
        this._sending
        || this._activeTurn
        || this._activeDispatchEntries.length > 0
        || this.isInProgressStatus(this._status),
      );
  }

  private startCodexRolloutBackstop(): void {
    if (this._codexRolloutBackstopTimer || this._codexRolloutBackstopInFlight) return;
    if (!this.shouldKeepCodexRolloutBackstopRunning()) return;
    this._codexRolloutBackstopTimer = setTimeout(() => {
      this._codexRolloutBackstopTimer = null;
      if (!this.shouldKeepCodexRolloutBackstopRunning()) return;
      this._codexRolloutBackstopInFlight = true;
      void this.reconcileCompletedCodexTurnFromRollout({
        minCompleteAgeMs: CODEX_RUNTIME_ROLLOUT_BACKSTOP_MIN_AGE_MS,
      }).catch((err) => {
        logger.debug(
          { err, sessionKey: this.sessionKey },
          'transport runtime Codex rollout backstop check failed',
        );
      }).finally(() => {
        this._codexRolloutBackstopInFlight = false;
        this.startCodexRolloutBackstop();
      });
    }, CODEX_RUNTIME_ROLLOUT_BACKSTOP_POLL_MS);
    this._codexRolloutBackstopTimer.unref?.();
  }

  private stopCodexRolloutBackstop(): void {
    if (this._codexRolloutBackstopTimer) {
      clearTimeout(this._codexRolloutBackstopTimer);
      this._codexRolloutBackstopTimer = null;
    }
  }

  /**
   * Repair the only invalid queue-visible idle state: no active turn, runtime
   * status idle, but queued messages are still waiting. This can happen when a
   * provider surfaces an idle/finished status without a matching completion
   * callback. The daemon polls session-list frequently, so nudging here keeps
   * the queue moving without requiring a user Stop click.
   */
  drainPendingIfIdle(reason = 'idle-observed'): boolean {
    if (this._status !== 'idle' && this._status !== 'tool_running') return false;
    return this.drainPendingIfNoActiveTurn(reason);
  }

  /**
   * Rehydrate the in-memory pending queue from the SQLite queue authority after
   * a daemon restart / runtime recreation. On a fresh daemon process BOTH
   * in-memory holders start empty — this runtime's `_pendingMessages` AND the
   * resend queue — so a message that was `queued` (enqueued behind an in-flight
   * turn, then the daemon died before it drained) survives ONLY in
   * `transport-queue.sqlite`. Nothing reads it back, so the daemon reports
   * `pending 0` while SQLite still holds the `queued` row and the message lingers
   * forever. This method closes that read-back gap.
   *
   * Safety contract — MUST never cause a queued send to dispatch twice:
   *   - Recovers ONLY `queued` (never-dispatched) rows. `handoff_inflight` rows
   *     were mid-dispatch when the daemon died and MAY already have executed at
   *     the provider; re-sending them risks double execution, so they are left to
   *     a dedicated proof-backed handoff-recovery path (out of scope here).
   *   - Intended to run AFTER the resend drain, and dedups by `clientMessageId`
   *     against everything already live (`_pendingMessages`, active dispatch) plus
   *     delivery tombstones — an id recovered/dispatched by any other path is
   *     skipped.
   *   - Preserves store order (front placement + ordinal already applied by
   *     `readSnapshot`). Does NOT itself dispatch; the caller kicks a drain.
   * Returns the number of entries recovered into `_pendingMessages`.
   */
  /** The identity this runtime serves; rotation is allowed only within the same logical instance. */
  get recipientIdentity(): QueueRecipientIdentity | undefined { return this.queueRecipient; }

  /** Whether ownership recovery changed durable rows during this runtime launch. */
  get queueRecipientRecoveryChanged(): boolean { return this._queueRecipientRecoveryChanged; }

  /**
   * Resume a bounded legacy-row migration. True means recipient-sensitive
   * reads are safe now; false leaves the queue quarantined.
   */
  adoptLegacyQueueRecipient(): boolean {
    const store = getTransportQueueStore();
    if (!this.queueRecipient) return false;
    if (this.queueOwnershipEvidence) {
      for (let batch = 0; batch < 8; batch++) {
        const result = store.adoptLegacyRecipientIdentity(
          this.sessionKey,
          this.queueRecipient,
          this.queueOwnershipEvidence,
        );
        if (result.status === 'adopted' || result.migrated > 0 || (result.purged ?? 0) > 0) {
          this._queueRecipientRecoveryChanged = true;
        }
        if (result.status === 'adopted' || result.status === 'already_bound') return true;
        if (result.status === 'identity_conflict'
          || (result.migrated === 0 && (result.purged ?? 0) === 0)) return false;
      }
      return false;
    }
    return store.queueBelongsTo(this.sessionKey, this.queueRecipient);
  }

  /**
   * Ownership recovery that repairs before it destroys.
   *
   * `adoptLegacyQueueRecipient` only migrates pre-identity NULL rows; every
   * other mismatch fell straight through to discarding the whole durable queue.
   * But a queue one epoch behind THIS SAME instance is not a foreign queue --
   * it is this session's own work, left behind because the epoch rotated on a
   * path that never called `rebindQueueRecipient`. Daemon restart is exactly
   * that path: it rebuilds the runtime directly from the already-rotated
   * persisted record, so the store is still bound to the previous epoch and the
   * user's queued messages were silently deleted on every restart.
   *
   * The INSTANCE dimension stays absolute. A same-named successor instance is
   * refused here and still falls through to the destructive path, so a
   * replacement session can never inherit its predecessor's queue.
   */
  adoptOrRebindQueueRecipient(): boolean {
    if (this.adoptLegacyQueueRecipient()) return true;
    const mine = this.queueRecipient;
    if (!mine) return false;
    const store = getTransportQueueStore();
    const bound = store.boundRecipient(this.sessionKey);
    if (!bound
      || bound.sessionInstanceId !== mine.sessionInstanceId
      || bound.runtimeEpoch === mine.runtimeEpoch) return false;
    if (!store.rebindRecipientRuntimeEpoch(this.sessionKey, bound, mine)) return false;
    this._queueRecipientRecoveryChanged = true;
    return true;
  }

  /**
   * Destructive self-heal for a same-name queue bound to a different canonical
   * recipient. This preserves the ownership invariant by never draining stale
   * rows into this runtime; it clears them and binds an empty durable queue so
   * the session can reconnect/send instead of remaining permanently unavailable.
   */
  discardDurableQueueStateForRecipientConflict(
    recipient?: QueueRecipientIdentity,
  ): DiscardTransportQueueStateResult | undefined {
    const targetRecipient = recipient ?? this.queueRecipient;
    if (!targetRecipient) return undefined;
    const discarded = getTransportQueueStore().discardSessionQueueState(this.sessionKey, targetRecipient);
    this.queueRecipient = targetRecipient;
    this._queueRecipientRecoveryChanged = true;
    return discarded;
  }

  /** Update the live runtime after the store rotated only its runtime epoch. */
  rebindQueueRecipient(expected: QueueRecipientIdentity, next: QueueRecipientIdentity): boolean {
    if (!this.queueRecipient
      || this.queueRecipient.sessionInstanceId !== expected.sessionInstanceId
      || this.queueRecipient.runtimeEpoch !== expected.runtimeEpoch) return false;
    if (!getTransportQueueStore().rebindRecipientRuntimeEpoch(this.sessionKey, expected, next)) return false;
    this.queueRecipient = next;
    return true;
  }

  rehydratePendingFromStore(reason = 'startup'): number {
    if (!this._providerSessionId) return 0; // not bound yet — caller retries post-initialize
    const store = getTransportQueueStore();
    // The durable queue under this NAME may belong to a previous instance. A
    // same-named successor must not recover it; legacy rows carrying no identity
    // are quarantined by the same gate.
    if (this.queueRecipient && !store.queueBelongsTo(this.sessionKey, this.queueRecipient)) {
      if (!this.adoptOrRebindQueueRecipient()) {
        const discarded = this.discardDurableQueueStateForRecipientConflict();
        logger.warn({ session: this.sessionKey, discarded }, 'Discarded stale transport queue state during rehydrate ownership recovery');
        return 0;
      }
    }
    // A callback that died with the previous runtime leaves a leased row. Once
    // that lease expires it becomes retryable under the SAME clientMessageId;
    // the store caps attempts and projects `failed` on exhaustion.
    store.restoreExpiredHandoffs(this.sessionKey);
    // Rows the provider already received must not be replayed or displayed.
    try {
      store.reconcileDeliveredQueueRows(this.sessionKey);
    } catch (err) {
      logger.warn({ err, sessionKey: this.sessionKey }, 'rehydratePendingFromStore: delivered-row reconcile failed');
    }
    // Peer-audit capabilities and controller state are intentionally daemon-memory
    // only. After restart no attempt can still own a queued audit brief, so scrub
    // those rows before ordinary queue rehydration while preserving user traffic.
    try {
      store.scrubPeerAuditOrphans(this.sessionKey);
    } catch (err) {
      logger.warn({ err, sessionKey: this.sessionKey }, 'rehydratePendingFromStore: peer-audit orphan scrub failed');
      return 0;
    }
    const snapshot = (() => {
      try {
        return store.readSnapshot(this.sessionKey, 'restart_rehydrate');
      } catch (err) {
        logger.warn({ err, sessionKey: this.sessionKey }, 'rehydratePendingFromStore: readSnapshot failed; skipping recovery');
        return null;
      }
    })();
    if (!snapshot) return 0;
    const liveIds = new Set<string>([
      ...this._pendingMessages.map((entry) => entry.clientMessageId),
      ...this._activeDispatchEntries.map((entry) => entry.clientMessageId),
    ]);
    const recovered: PendingTransportMessage[] = [];
    for (const projection of snapshot.pendingMessageEntries) {
      if (projection.status !== 'queued') continue; // only never-dispatched work is re-send-safe
      const clientMessageId = projection.clientMessageId;
      if (liveIds.has(clientMessageId)) continue; // already live via resend/runtime — no double
      try {
        if (store.hasDeliveryTombstone(this.sessionKey, clientMessageId)) continue; // already delivered
      } catch { /* treat missing tombstone table as "no tombstone" */ }
      let entry: PendingTransportMessage | null = null;
      let materialCollabMessageId: string | undefined;
      try {
        const materialJson = store.readPrivateDispatchMaterial(this.sessionKey, clientMessageId, this.queueRecipient ?? null);
        if (materialJson) {
          const material = JSON.parse(materialJson) as {
            collabMessageId?: unknown;
            quickCollabMirror?: unknown;
            quickCollabWakeupCoverage?: unknown;
            busyOnlySteering?: unknown;
            text?: unknown;
            providerText?: unknown;
            aliasAudit?: unknown;
            messageOrigin?: unknown;
            originSource?: unknown;
            messagePreamble?: unknown;
            targetMachineNodeId?: unknown;
            attachmentRefs?: unknown;
            sharedActorEnvelope?: unknown;
            sharedMachineAuthority?: unknown;
            ownerMachineAuthority?: unknown;
            authorityIssueSeq?: unknown;
            timelineCommitted?: unknown;
            historyCommitted?: unknown;
            deliveryMode?: unknown;
            activeTurnDeliveryKind?: unknown;
            peerAudit?: unknown;
            delegationReply?: unknown;
            commandMode?: unknown;
            askAnswer?: unknown;
            askAsyncAnswer?: unknown;
            askToolUseId?: unknown;
            askQuestionEventId?: unknown;
            askAnswerCommandId?: unknown;
            askQuestionBlocked?: unknown;
            restoreAppendAfterAsk?: unknown;
            askDeferredInternal?: unknown;
            askOriginalDeliveryMode?: unknown;
            askOriginalActiveTurnDeliveryKind?: unknown;
            askQuestionAutoNudge?: unknown;
            supervisionReference?: unknown;
            registeredSystemContract?: unknown;
            nonEvictable?: unknown;
            noExpiry?: unknown;
            cronOrder?: unknown;
            commandId?: unknown;
            cronRun?: unknown;
          };
          if (material.busyOnlySteering === true) {
            // Busy-only steering notifications belong strictly to the original
            // active turn; never rehydrate or replay them after restart.
            try {
              store.drop(this.sessionKey, clientMessageId, 'user_cleared', undefined, this.queueRecipient ?? null);
            } catch (dropErr) {
              logger.debug({ dropErr, sessionKey: this.sessionKey, clientMessageId }, 'failed dropping stale busyOnlySteering row on rehydrate');
            }
            continue;
          }
          if (typeof material.collabMessageId === 'string' && material.collabMessageId.trim()) {
            materialCollabMessageId = material.collabMessageId.trim();
          }
          const rehydratedQuickCollabMirror = parseQuickCollabMirrorContext(material.quickCollabMirror);
          const rehydratedWakeupCoverage = parseQuickCollabWakeupCoverage(material.quickCollabWakeupCoverage);
          if (rehydratedQuickCollabMirror) {
            notifyQuickCollabMirrorRestored(this.sessionKey, clientMessageId, rehydratedQuickCollabMirror);
          }
          if (typeof material.text === 'string') {
            const rehydratedIssueSeq = typeof material.authorityIssueSeq === 'number'
              && Number.isFinite(material.authorityIssueSeq)
              ? material.authorityIssueSeq
              : undefined;
            entry = {
              clientMessageId,
              text: material.text,
              ...(typeof material.providerText === 'string' ? { providerText: material.providerText } : {}),
              ...(material.aliasAudit && typeof material.aliasAudit === 'object'
                ? { aliasAudit: material.aliasAudit as AliasSendAudit }
                : {}),
              ...(isChatMessageOrigin(material.messageOrigin) ? { messageOrigin: material.messageOrigin } : {}),
              ...(typeof material.messagePreamble === 'string' && material.messagePreamble ? { messagePreamble: material.messagePreamble } : {}),
              ...(() => {
                const resolvedNodeId = typeof material.targetMachineNodeId === 'string' && material.targetMachineNodeId.trim()
                  ? material.targetMachineNodeId.trim()
                  : extractTargetMachineNodeIdFromPreamble(
                      typeof material.messagePreamble === 'string' ? material.messagePreamble : undefined,
                    );
                return resolvedNodeId ? { targetMachineNodeId: resolvedNodeId } : {};
              })(),
              ...(materialCollabMessageId ? { collabMessageId: materialCollabMessageId } : {}),
              ...(rehydratedQuickCollabMirror ? { quickCollabMirror: rehydratedQuickCollabMirror } : {}),
              ...(rehydratedWakeupCoverage ? { quickCollabWakeupCoverage: rehydratedWakeupCoverage } : {}),
              ...(Array.isArray(material.attachmentRefs) && material.attachmentRefs.length ? { attachments: material.attachmentRefs as TransportAttachment[] } : {}),
              ...(material.sharedActorEnvelope ? { sharedActor: material.sharedActorEnvelope as SharedActorEnvelope } : {}),
              ...(rehydratedIssueSeq !== undefined && typeof material.sharedMachineAuthority === 'string' && material.sharedMachineAuthority
                ? { sharedMachineAuthority: material.sharedMachineAuthority }
                : {}),
              ...(rehydratedIssueSeq !== undefined && typeof material.ownerMachineAuthority === 'string' && material.ownerMachineAuthority
                ? { ownerMachineAuthority: material.ownerMachineAuthority }
                : {}),
              ...(rehydratedIssueSeq !== undefined ? { authorityIssueSeq: rehydratedIssueSeq } : {}),
              ...(material.timelineCommitted === true ? { timelineCommitted: true } : {}),
              ...(material.historyCommitted === true ? { historyCommitted: true } : {}),
              ...readQueueDeliveryPolicy(material),
              ...(material.deliveryMode === MEMORY_MCP_SEND_DELIVERY_MODES.APPEND
                ? { deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND }
                : {}),
              ...(Object.values(PROVIDER_ACTIVE_TURN_DELIVERY_KINDS).includes(
                material.activeTurnDeliveryKind as ProviderActiveTurnDeliveryKind,
              )
                ? { activeTurnDeliveryKind: material.activeTurnDeliveryKind as ProviderActiveTurnDeliveryKind }
                : {}),
              ...(typeof material.originSource === 'string' && material.originSource.trim()
                ? { originSource: material.originSource.trim() }
                : {}),
              ...(material.peerAudit && typeof material.peerAudit === 'object'
                ? { peerAudit: material.peerAudit as PendingTransportMessage['peerAudit'] }
                : {}),
              ...(material.delegationReply && typeof material.delegationReply === 'object'
                ? { delegationReply: material.delegationReply as PendingTransportMessage['delegationReply'] }
                : {}),
              ...(material.commandMode === true ? { commandMode: true as const } : {}),
              ...(material.askAnswer === true ? { askAnswer: true as const } : {}),
              ...(material.askAsyncAnswer === true ? { askAsyncAnswer: true as const } : {}),
              ...(typeof material.askToolUseId === 'string' && material.askToolUseId.trim()
                ? { askToolUseId: material.askToolUseId.trim() }
                : {}),
              ...(typeof material.askQuestionEventId === 'string' && material.askQuestionEventId.trim()
                ? { askQuestionEventId: material.askQuestionEventId.trim() }
                : {}),
              ...(typeof material.askAnswerCommandId === 'string' && material.askAnswerCommandId.trim()
                ? { askAnswerCommandId: material.askAnswerCommandId.trim() }
                : {}),
              ...(material.askQuestionBlocked === true ? { askQuestionBlocked: true as const } : {}),
              ...(material.askQuestionBlocked === true && material.restoreAppendAfterAsk === true
                ? { restoreAppendAfterAsk: true as const }
                : {}),
              ...(material.askQuestionBlocked === true && material.askDeferredInternal === true
                ? { askDeferredInternal: true as const }
                : {}),
              ...(Object.prototype.hasOwnProperty.call(material, 'askOriginalDeliveryMode')
                ? {
                    askOriginalDeliveryMode: (
                      material.askOriginalDeliveryMode === MEMORY_MCP_SEND_DELIVERY_MODES.APPEND
                      || material.askOriginalDeliveryMode === MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE
                    )
                      ? material.askOriginalDeliveryMode
                      : null,
                  }
                : {}),
              ...(Object.prototype.hasOwnProperty.call(material, 'askOriginalActiveTurnDeliveryKind')
                ? {
                    askOriginalActiveTurnDeliveryKind: Object.values(PROVIDER_ACTIVE_TURN_DELIVERY_KINDS).includes(
                      material.askOriginalActiveTurnDeliveryKind as ProviderActiveTurnDeliveryKind,
                    )
                      ? material.askOriginalActiveTurnDeliveryKind as ProviderActiveTurnDeliveryKind
                      : null,
                  }
                : {}),
              ...(material.askQuestionAutoNudge === true ? { askQuestionAutoNudge: true as const } : {}),
              ...((material.supervisionReference && typeof material.supervisionReference === 'object'
                ? material.supervisionReference
                : projection.supervisionReference)
                ? { supervisionReference: (material.supervisionReference ?? projection.supervisionReference) as QueueSupervisionReference }
                : {}),
              ...(material.registeredSystemContract && typeof material.registeredSystemContract === 'object'
                ? { registeredSystemContract: material.registeredSystemContract as PendingTransportMessage['registeredSystemContract'] }
                : {}),
              ...(material.nonEvictable === true ? { nonEvictable: true as const } : {}),
              ...(material.noExpiry === true ? { noExpiry: true as const } : {}),
              ...(typeof material.cronOrder === 'number' && Number.isFinite(material.cronOrder)
                ? { cronOrder: material.cronOrder }
                : {}),
              ...(typeof material.commandId === 'string' && material.commandId.trim()
                ? { commandId: material.commandId.trim() }
                : {}),
              ...(() => {
                const parsedCronRun = readCronRunTimelineProjection(material.cronRun);
                return parsedCronRun ? { cronRun: parsedCronRun } : {};
              })(),
            };
          }
        }
      } catch (err) {
        logger.warn({ err, sessionKey: this.sessionKey, clientMessageId }, 'rehydratePendingFromStore: private material parse failed; falling back to projection text');
      }
      if (!entry) {
        // Private material gone/corrupt. The projection `text` is lossless per the
        // queue privacy contract, so use it. If even that is empty there is nothing
        // to dispatch — mark the row failed so it stops lingering as a stuck bubble.
        if (typeof projection.text === 'string' && projection.text.length > 0) {
          entry = { clientMessageId, text: projection.text };
        } else {
          try { store.markMissingPrivateMaterialFailed(this.sessionKey, clientMessageId); } catch { /* best-effort */ }
          continue;
        }
      }
      const collabMsgId = materialCollabMessageId ?? extractCollabMessageIdFromSharedActor(entry.sharedActor);
      if (collabMsgId && !entry.sharedMachineAuthority) {
        try {
          store.drop(this.sessionKey, clientMessageId, 'user_cleared', undefined, this.queueRecipient ?? null);
        } catch (err) {
          logger.warn({ err, sessionKey: this.sessionKey, clientMessageId }, 'rehydratePendingFromStore: failed dropping un-admitted scrubbed collab row');
        }
        notifyCollabResendScrubbed(collabMsgId, this.sessionKey);
        continue;
      }
      this._queuedViaRuntimeIds.add(clientMessageId);
      recovered.push(entry);
      liveIds.add(clientMessageId);
    }
    if (recovered.length === 0) return 0;
    // Append in store order. On a genuine fresh restart the resend drain found an
    // empty in-memory queue, so `_pendingMessages` is empty here and this is the
    // exact persisted order; in the rarer reconnect-with-resend case recovered
    // (older) work simply trails any resend entries — still single-dispatch-safe.
    this._pendingMessages.push(...recovered);
    this._pendingVersion++;
    logger.info(
      { sessionKey: this.sessionKey, recovered: recovered.length, reason },
      reason === 'startup'
        ? 'rehydratePendingFromStore: recovered queued transport messages from SQLite after restart'
        : 'rehydratePendingFromStore: recovered queued transport messages from SQLite',
    );
    return recovered.length;
  }

  /**
   * Queue-visible watchdog for the harder split-brain case: the provider/UI
   * has gone quiet, but the runtime never received onComplete/onError, so an
   * active dispatch pins `_sending=true` and queued user messages never drain.
   * First nudge the provider's normal cancel path once; its recoverable
   * CANCELLED callback owns the preferred drain path. If that callback never
   * arrives, a short local fallback abandons the stale active turn so queued
   * work is not pinned behind it indefinitely.
   */
  cancelStaleActiveTurnWithPending(options?: {
    reason?: string;
    nowMs?: number;
    staleMs?: number;
  }): boolean {
    if (this._unconfirmedProviderStop) return false;
    if (this._activeDispatchStaleRecoveryStarted) return false;
    if (!this._providerSessionId) return false;
    if (this._pendingMessages.length === 0) return false;
    if (!this._sending && !this._activeTurn && this._activeDispatchEntries.length === 0) return false;
    const nowMs = options?.nowMs ?? Date.now();
    const staleMs = options?.staleMs ?? getTransportStalePendingRecoveryMs();
    const providerOutputAt = this._lastProviderOutputAt || this._lastActivityAt;
    const lastActivityAgeMs = Math.max(0, nowMs - providerOutputAt);
    if (lastActivityAgeMs < staleMs) return false;

    this._activeDispatchStaleRecoveryStarted = true;
    logger.warn(
      {
        sessionKey: this.sessionKey,
        reason: options?.reason ?? 'stale-pending',
        status: this._status,
        sending: this._sending,
        activeDispatchCount: this._activeDispatchEntries.length,
        pendingCount: this._pendingMessages.length,
        pendingVersion: this._pendingVersion,
        lastActivityAgeMs,
        lastProviderOutputAt: this._lastProviderOutputAt,
        staleMs,
      },
      'transport runtime active turn is stale with queued messages; cancelling once so pending work can drain',
    );
    const dispatchId = this._activeDispatchId;
    this.scheduleStalePendingCancelFallback(dispatchId);
    void this.cancel().catch((err) => {
      this._activeDispatchStaleRecoveryStarted = false;
      this.clearStalePendingCancelFallbackTimer();
      logger.warn(
        { err, sessionKey: this.sessionKey, pendingCount: this._pendingMessages.length },
        'transport stale pending recovery cancel failed',
      );
    });
    return true;
  }

  /**
   * Health-poll safety net for a PHANTOM active turn — the provider finished a
   * turn but never emitted a completion event (observed with Codex), so the
   * runtime stays "working" forever and the session never returns to idle (and
   * any queued work never drains). Unlike `cancelStaleActiveTurnWithPending`,
   * this fires even when NOTHING is queued (a stuck spinner with no follow-up),
   * which is the common case. Once the provider has been silent (no delta /
   * completion / status / error) for `staleMs`, settle the dispatch locally to
   * idle and drain any pending work. Uses the external-completion settle so the
   * resulting provider CANCELLED is swallowed (clean idle, never an error). A
   * genuine late reply (false positive on a long silent turn) still renders via
   * the relay's no-active-turn path. Returns true if it recovered.
   */
  recoverSilentActiveTurn(options?: { staleMs?: number; nowMs?: number; reason?: string }): boolean {
    if (this._unconfirmedProviderStop) return false;
    if (!this.hasActiveTurnWork()) return false;
    if (!this._providerSessionId) return false;
    const nowMs = options?.nowMs ?? Date.now();
    const baseStaleMs = options?.staleMs ?? getTransportStalePendingRecoveryMs();
    // A turn whose tool is still RUNNING is legitimately silent — the command is
    // doing work outside the provider's event stream (a 180s `tcpdump` wait, a
    // long build/test). Cancelling it at the short phantom threshold kills real
    // work. Only the truly phantom case (provider quiet with NO tool open) uses
    // a long last-resort threshold; while a tool is open, require a long
    // tool-aware silence as well.
    const activitySnapshot = this.getActivitySnapshot();
    const activeToolCount = activitySnapshot.activeToolCount;
    const staleMs = activeToolCount > 0
      ? Math.max(baseStaleMs, TRANSPORT_STALE_ACTIVE_TURN_WITH_TOOL_MS)
      : Math.max(baseStaleMs, TRANSPORT_STALE_SILENT_ACTIVE_TURN_MS);
    const silenceMs = this.getProviderOutputSilenceMs(nowMs, activitySnapshot.lastThinkingAt) ?? Math.max(0, nowMs - this._lastActivityAt);
    if (silenceMs < staleMs) return false;
    const reason = options?.reason ?? 'stale-active-turn-silent';
    logger.warn(
      {
        sessionKey: this.sessionKey,
        reason,
        status: this._status,
        sending: this._sending,
        activeDispatchCount: this._activeDispatchEntries.length,
        pendingCount: this._pendingMessages.length,
        activeToolCount,
        silenceMs,
        lastProviderOutputAt: this._lastProviderOutputAt,
        lastActivityAgeMs: Math.max(0, nowMs - this._lastActivityAt),
        staleMs,
      },
      'transport runtime active turn is stale (provider silent past threshold); settling to idle so the session cannot stay "working" forever',
    );
    return this.settleActiveDispatchFromExternalCompletion(reason);
  }

  /**
   * Some daemon workflows have their own durable completion proof outside the
   * provider stream, such as an Auto Deliver or P2P marker file. Once that
   * proof is accepted, waiting for a late SDK onComplete/onError can keep the
   * session visually "working" and block queued workflow continuations. Settle
   * the current dispatch locally, optionally nudge the provider to stop in the
   * background, and then drain queued runtime sends through the normal
   * one-turn-at-a-time path.
   */
  settleActiveDispatchFromExternalCompletion(reason = 'external-completion'): boolean {
    if (this._unconfirmedProviderStop) return false;
    const activity = this.getActivitySnapshot();
    if (activity.blockingWorkCount <= 0) return false;
    const dispatchId = this._activeDispatchId;
    if (dispatchId !== null) this._locallyCancelledDispatchIds.add(dispatchId);
    this.markCurrentActivityGenerationLocallyCancelled();
    const providerSessionId = this._providerSessionId;
    const providerStarted = this._activeDispatchProviderStarted;
    const providerCanCancel = !!this.provider.cancel && !!providerSessionId;
    const providerSnapshotHasActiveWork = (activity.providerSnapshot?.activeWorkCount ?? 0) > 0
      || (activity.providerSnapshot?.activeToolCount ?? 0) > 0
      || (activity.providerSnapshot?.busyReasons.length ?? 0) > 0;
    const shouldCancelProvider = providerCanCancel && (providerStarted || providerSnapshotHasActiveWork);
    if (shouldCancelProvider) this._externalCompletionSettlementsToIgnore += 1;

    logger.warn(
      {
        sessionKey: this.sessionKey,
        reason,
        status: this._status,
        activeDispatchCount: this._activeDispatchEntries.length,
        pendingCount: this._pendingMessages.length,
        providerStarted,
        providerSnapshotHasActiveWork,
        busyReasons: activity.busyReasons,
      },
      'transport runtime active dispatch externally completed; settling locally',
    );

    this._sending = false;
    this.clearInferredCompactionObservation();
    this.commitActiveSummarySyncReservation(dispatchId ?? undefined);
    this._activeTurn?.resolve();
    this._activeTurn = null;
    this.clearStalePendingCancelFallbackTimer();
    const activeEntries = this._activeDispatchEntries;
    this.settleActiveDispatchHandoffs(activeEntries, {
      providerStarted,
      providerAccepted: this._activeDispatchProviderAccepted,
      sideEffectEvidence: this._activeDispatchHasSideEffectEvidence,
      abandonIfUnaccepted: true,
      reason,
    });
    this._activeDispatchEntries = [];
    this._activeDispatchCancelled = false;
    this._activeDispatchProviderStarted = false;
    this.clearActiveDispatchOwner(dispatchId);
    this._activeDispatchStaleRecoveryStarted = false;
    this.closeOpenTools('stale', 'provider_stale');

    if (shouldCancelProvider) {
      if (dispatchId !== null) this.markExternalCancelIssued(dispatchId);
      try {
        const cancelResult = this.provider.cancel!(providerSessionId, {
          origin: reason.includes('stale-active-turn') || reason === 'stale-silent-active-turn'
            ? PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG
            : PROVIDER_CANCEL_ORIGINS.EXTERNAL_COMPLETION,
          reason,
        });
        void Promise.resolve(cancelResult)
          .catch((err) => {
            logger.warn(
              { err, sessionKey: this.sessionKey, providerSessionId, reason },
              'transport runtime external completion provider cancel failed',
            );
          })
          .finally(() => {
            this.reconcileIdleOrDrainAfterExternalSettlement(providerSessionId);
          });
      } catch (err) {
        if (dispatchId !== null) this._externalCancelIssuedDispatchIds.delete(dispatchId);
        logger.warn(
          { err, sessionKey: this.sessionKey, providerSessionId, reason },
          'transport runtime external completion provider cancel threw',
        );
      }
    }

    if (!this._drainPending()) {
      this.setStatus('idle');
    }
    return true;
  }

  private reconcileIdleOrDrainAfterExternalSettlement(expectedProviderSessionId?: string | null): void {
    if (this._unconfirmedProviderStop || !this._providerSessionId) return;
    if (expectedProviderSessionId !== undefined && this._providerSessionId !== expectedProviderSessionId) return;
    if (
      this.hasLocalActiveTurnWork()
      || this._capacityRetryTimer !== null
      || this._capacityRetryEntryIds.length > 0
    ) {
      return;
    }
    if (!this._drainPending()) {
      this.setStatus('idle');
    }
  }

  /**
   * Durably record provider acceptance for the entries of a direct dispatch.
   *
   * Best effort and non-fatal: the turn HAS been accepted by the provider, so a
   * bookkeeping failure must not fail the send. A missing record only makes a
   * later reader conservative, which is the safe direction.
   */
  private recordDirectDispatchDelivery(dispatchId: number): void {
    this.recordAcceptedDispatchDelivery(dispatchId);
  }

  /**
   * Provider acceptance is the only delivery boundary.  Queue rows are leased
   * before context assembly/provider admission, but they are not finalized
   * until this method records acceptance.  A daemon restart in that window can
   * therefore leave the lease quarantined instead of manufacturing a delivery
   * tombstone for text the provider never saw.
   */
  private emitQueueFailureEvent(
    clientMessageId: string,
    dropReason: QueueDropReason,
    failureReason?: string,
    snapshot?: QueueSnapshot,
    canonicalCommandId?: string,
  ): void {
    this._queuedViaRuntimeIds.delete(clientMessageId);
    try {
      const resolvedSnapshot = snapshot ?? getTransportQueueStore().readSnapshotSafely(this.sessionKey, failureReason ?? dropReason);
      timelineEmitter.emit(this.sessionKey, 'transport.queue.failure', {
        type: 'transport.queue.failure',
        sessionName: this.sessionKey,
        clientMessageId,
        queueEpoch: resolvedSnapshot.queueEpoch || 'ephemeral',
        queueAuthorityId: resolvedSnapshot.queueAuthorityId || 'ephemeral',
        pendingMessageVersion: resolvedSnapshot.pendingMessageVersion ?? this._pendingVersion,
        dropReason,
        ...(failureReason ? { failureReason } : {}),
      }, { source: 'daemon', confidence: 'high' });
    } catch (err) {
      logger.warn({ err, sessionKey: this.sessionKey, clientMessageId, dropReason }, 'runtime: queue failure event emit failed');
    }
    if (dropReason === 'superseded' && cronTransportSupersededHook) {
      const effectiveCommandId = canonicalCommandId ?? clientMessageId;
      const scheduleId = extractCronScheduleId(effectiveCommandId);
      if (scheduleId) {
        try {
          cronTransportSupersededHook({
            sessionName: this.sessionKey,
            clientMessageId: effectiveCommandId,
            scheduleId,
            executionId: extractCronExecutionId(effectiveCommandId),
          });
        } catch (err) {
          logger.warn({ err, sessionKey: this.sessionKey, clientMessageId: effectiveCommandId }, 'runtime: cronTransportSupersededHook threw');
        }
      }
    }
  }

  /**
   * Provider acceptance is irreversible: a reply or queued command can no
   * longer be lost across restarts or treated as unsent. Emit delivery facts
   * for finalized queue handoffs AND for queued entries that fell back to
   * direct delivery (e.g. transient SQLite enqueue outage).
   */
  private recordAcceptedDispatchDelivery(dispatchId: number): void {
    if (this._activeDispatchId !== dispatchId) return;
    const store = getTransportQueueStore();
    const deliveryFrameId = randomUUID();
    const queueClientMessageIds = this._activeDispatchEntries
      .filter((entry) => !!entry.queueHandoff)
      .map((entry) => entry.clientMessageId);
    const clientMessageIds = this._activeDispatchEntries.map((entry) => entry.clientMessageId);
    for (const entry of this._activeDispatchEntries) {
      try {
        if (entry.queueHandoff) {
          store.recordDeliveryTombstone(
            this.sessionKey,
            entry.clientMessageId,
            deliveryFrameId,
            undefined,
            this.queueRecipient ?? null,
          );
        } else {
          store.recordDirectDelivery(
            this.sessionKey,
            entry.clientMessageId,
            deliveryFrameId,
            undefined,
            this.queueRecipient ?? null,
          );
        }
      } catch (err) {
        logger.warn(
          { err, sessionKey: this.sessionKey, clientMessageId: entry.clientMessageId, deliveryFrameId },
          'runtime: delivery acceptance record failed; delivery itself was accepted',
        );
      }
    }
    const finalizedIds = new Set<string>();
    if (queueClientMessageIds.length > 0) {
      try {
        const finalized = store.finalizeSentBatch(
          this.sessionKey,
          queueClientMessageIds,
          deliveryFrameId,
          undefined,
          this.queueRecipient ?? null,
        );
        for (const fact of finalized.deliveryFacts) {
          finalizedIds.add(fact.clientMessageId);
          const deliveredEntry = this._activeDispatchEntries.find(
            (entry) => entry.clientMessageId === fact.clientMessageId,
          );
          const deliveredCmdId = deliveredEntry?.commandId ?? fact.clientMessageId;
          const deliveredScheduleId = deliveredEntry?.cronRun?.scheduleId ?? extractCronScheduleId(deliveredCmdId);
          if (deliveredScheduleId) {
            try {
              cronTransportDeliveredHook?.({
                sessionName: this.sessionKey,
                clientMessageId: deliveredCmdId,
                scheduleId: deliveredScheduleId,
                executionId: deliveredEntry?.cronRun?.executionId ?? extractCronExecutionId(deliveredCmdId),
                hasCronRun: Boolean(deliveredEntry?.cronRun),
              });
            } catch (hookErr) {
              logger.warn({ hookErr, sessionKey: this.sessionKey, clientMessageId: fact.clientMessageId }, 'cron transport delivered hook threw');
            }
          }
          if (deliveredEntry?.cronRun) {
            timelineEmitter.emit(this.sessionKey, 'user.message', {
              text: deliveredEntry.text,
              allowDuplicate: true,
              cronRun: deliveredEntry.cronRun,
              [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.SYSTEM,
            }, { source: 'daemon', confidence: 'high' });
          }
          timelineEmitter.emit(this.sessionKey, 'transport.queue.delivery', { ...fact }, {
            source: 'daemon',
            confidence: 'high',
          });
        }
        this._pendingVersion = Math.max(this._pendingVersion, finalized.snapshot.pendingMessageVersion);
      } catch (err) {
        // The tombstones above make the rows non-replayable; a later reconcile
        // removes any handoff rows left by a crash or transient SQLite failure.
        logger.warn(
          { err, sessionKey: this.sessionKey, clientMessageIds, deliveryFrameId },
          'runtime: queue finalization failed after provider acceptance; tombstone will reconcile later',
        );
      }
    }
    const directQueuedEntries = this._activeDispatchEntries.filter(
      (entry) => this._queuedViaRuntimeIds.has(entry.clientMessageId) && !finalizedIds.has(entry.clientMessageId),
    );
    for (const entry of this._activeDispatchEntries) {
      if (finalizedIds.has(entry.clientMessageId) || this._queuedViaRuntimeIds.has(entry.clientMessageId)) {
        this._queuedViaRuntimeIds.delete(entry.clientMessageId);
      }
    }
    if (directQueuedEntries.length > 0) {
      const snapshot = store.readSnapshotSafely(this.sessionKey, 'direct_queued_delivery');
      for (const entry of directQueuedEntries) {
        const directCmdId = entry.commandId ?? entry.clientMessageId;
        const directScheduleId = entry.cronRun?.scheduleId ?? extractCronScheduleId(directCmdId);
        if (directScheduleId) {
          try {
            cronTransportDeliveredHook?.({
              sessionName: this.sessionKey,
              clientMessageId: directCmdId,
              scheduleId: directScheduleId,
              executionId: entry.cronRun?.executionId ?? extractCronExecutionId(directCmdId),
              hasCronRun: Boolean(entry.cronRun),
            });
          } catch (hookErr) {
            logger.warn({ hookErr, sessionKey: this.sessionKey, clientMessageId: entry.clientMessageId }, 'cron transport delivered hook threw');
          }
        }
        if (entry.cronRun) {
          timelineEmitter.emit(this.sessionKey, 'user.message', {
            text: entry.text,
            allowDuplicate: true,
            cronRun: entry.cronRun,
            [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.SYSTEM,
          }, { source: 'daemon', confidence: 'high' });
        }
        timelineEmitter.emit(this.sessionKey, 'transport.queue.delivery', {
          type: 'transport.queue.delivery',
          sessionName: this.sessionKey,
          clientMessageId: entry.clientMessageId,
          queueEpoch: snapshot.queueEpoch || 'ephemeral',
          queueAuthorityId: snapshot.queueAuthorityId || 'ephemeral',
          pendingMessageVersion: snapshot.pendingMessageVersion ?? this._pendingVersion,
          deliveryFrameId,
          deliveryFrameVersion: snapshot.pendingMessageVersion ?? this._pendingVersion,
        }, { source: 'daemon', confidence: 'high' });
      }
    }
  }

  private acquireDispatchHandoffs(entries: PendingTransportMessage[]): PendingTransportMessage[] | null {
    const store = getTransportQueueStore();
    let durableStatuses = new Map<string, string>();
    try {
      const snapshot = store.readSnapshot(this.sessionKey, 'dispatch_handoff_probe');
      durableStatuses = new Map(snapshot.pendingMessageEntries.map((entry) => [entry.clientMessageId, entry.status]));
    } catch {
      // Direct runtime retries have no durable row; a read outage must not turn
      // those in-memory entries into a false handoff failure.
    }
    const unleased = entries.filter((entry) => (
      !entry.queueHandoff && durableStatuses.get(entry.clientMessageId) === 'queued'
    ));
    if (unleased.length === 0) return entries.map((entry) => ({ ...entry }));
    const leased = store.markHandoffInFlight(
      this.sessionKey,
      unleased.map((entry) => entry.clientMessageId),
      RESEND_EXPIRY_MS,
      Date.now(),
      this.queueRecipient ?? null,
    );
    if (leased.length !== unleased.length) {
      if (leased.length > 0) {
        const handoffId = leased[0]?.handoffId;
        if (handoffId) {
          try {
            store.releaseHandoff(this.sessionKey, handoffId, leased.map((item) => item.entry.clientMessageId));
          } catch (err) {
            logger.warn({ err, sessionKey: this.sessionKey, handoffId }, 'transport queue handoff release failed after partial admission');
          }
        }
      }
      return null;
    }
    const handoffById = new Map(leased.map((item) => [item.entry.clientMessageId, item.handoffId]));
    return entries.map((entry) => {
      const handoffId = handoffById.get(entry.clientMessageId);
      return handoffId
        ? { ...entry, queueHandoff: { clientMessageId: entry.clientMessageId, handoffId } }
        : { ...entry };
    });
  }

  private releaseDispatchHandoffs(entries: PendingTransportMessage[]): void {
    const grouped = new Map<string, string[]>();
    for (const entry of entries) {
      const handoff = entry.queueHandoff;
      if (!handoff) continue;
      grouped.set(handoff.handoffId, [
        ...(grouped.get(handoff.handoffId) ?? []),
        handoff.clientMessageId,
      ]);
    }
    const store = getTransportQueueStore();
    for (const [handoffId, ids] of grouped) {
      try {
        store.releaseHandoff(this.sessionKey, handoffId, ids);
      } catch (err) {
        logger.warn({ err, sessionKey: this.sessionKey, handoffId, clientMessageIds: ids }, 'transport queue handoff release failed after provider rejection');
      }
    }
  }

  private isPreservablePreAcceptanceError(providerError: ProviderError): boolean {
    if (providerError.code === PROVIDER_ERROR_CODES.CONNECTION_LOST) return true;
    if (
      providerError.code === PROVIDER_ERROR_CODES.PROVIDER_ERROR
      && /already busy|session is busy|provider is busy/i.test(providerError.message)
    ) {
      return true;
    }
    return Boolean(
      providerError.details
      && typeof providerError.details === 'object'
      && (providerError.details as Record<string, unknown>)[AGY_NATIVE_START_NOT_ATTEMPTED] === true,
    );
  }

  private isEntryEligibleForHostCollabActivity(entry: PendingTransportMessage): boolean {
    if (
      entry.peerAudit
      || entry.delegationReply
      || entry.commandMode === true
      || entry.askQuestionAutoNudge === true
      || entry.busyOnlySteering === true
    ) {
      return false;
    }
    if (isSlashControlCommandText(entry.text.trim())) return false;
    const origin = classifyUserMessageOrigin({
      text: entry.text,
      ...(entry.messageOrigin ? { [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: entry.messageOrigin } : {}),
    });
    return origin === CHAT_MESSAGE_ORIGINS.USER;
  }

  private hostCollabActivitySplitFn(
    entries: readonly PendingTransportMessage[],
  ): ((entry: PendingTransportMessage) => boolean) | undefined {
    if (entries.length <= 1 || !hasUnseenQuickCollabHostActivity(this.sessionKey)) return undefined;
    const firstEligible = this.isEntryEligibleForHostCollabActivity(entries[0]!);
    const hasMixed = entries.some(
      (entry, index) => index > 0 && this.isEntryEligibleForHostCollabActivity(entry) !== firstEligible,
    );
    return hasMixed ? (entry) => this.isEntryEligibleForHostCollabActivity(entry) : undefined;
  }

  private shouldInjectHostCollabActivity(
    entries: readonly PendingTransportMessage[] | undefined,
    suppressTurnContext = false,
  ): boolean {
    if (suppressTurnContext || !entries || entries.length === 0) return false;
    return entries.every((entry) => this.isEntryEligibleForHostCollabActivity(entry));
  }

  private mergeWakeupCoverages(
    entries: readonly PendingTransportMessage[] | undefined,
  ): QuickCollabWakeupCoverage | undefined {
    if (!entries || entries.length === 0) return undefined;
    const messageIds: string[] = [];
    const correlationIds: string[] = [];
    for (const entry of entries) {
      if (!entry.quickCollabWakeupCoverage) continue;
      if (entry.quickCollabWakeupCoverage.messageIds) {
        messageIds.push(...entry.quickCollabWakeupCoverage.messageIds);
      }
      if (entry.quickCollabWakeupCoverage.correlationIds) {
        correlationIds.push(...entry.quickCollabWakeupCoverage.correlationIds);
      }
    }
    if (messageIds.length === 0 && correlationIds.length === 0) return undefined;
    return {
      ...(messageIds.length > 0 ? { messageIds: [...new Set(messageIds)] } : {}),
      ...(correlationIds.length > 0 ? { correlationIds: [...new Set(correlationIds)] } : {}),
    };
  }

  private commitWakeupCoverages(entries: readonly PendingTransportMessage[]): void {
    const merged = this.mergeWakeupCoverages(entries);
    if (!merged) return;
    try {
      markQuickCollabHostActivitySeen(this.sessionKey, merged, Date.now());
    } catch (err) {
      logger.debug({ err, sessionKey: this.sessionKey }, 'quickCollabWakeupCoverage commit failed');
    }
  }

  private commitActiveDispatchHostCollabActivity(): void {
    const pending = this._activeDispatchHostCollabActivity;
    if (pending && (this._activeDispatchId === null || pending.dispatchId === this._activeDispatchId)) {
      this._activeDispatchHostCollabActivity = undefined;
      try {
        pending.handle.commit();
      } catch (err) {
        logger.debug({ err, sessionKey: this.sessionKey }, 'hostCollabActivity commit failed');
      }
    }
    this.commitWakeupCoverages(this._activeDispatchEntries);
  }

  /**
   * Settle pre-acceptance active entries when the runtime permanently abandons
   * them without a retry timer, FIFO requeue, or CONNECTION_LOST/busy relaunch.
   * Transitions SQLite handoffs to `'failed'` (never back to `'queued'`, so a
   * restart cannot replay dead pre-send work) and emits `transport.queue.failure`
   * for any entry that came through the queue so cron/waiters settle immediately.
   */
  private settleAbandonedActiveDispatchEntries(
    entries: PendingTransportMessage[],
    reason: string,
    options: { preserveForRecovery?: boolean; dropReason?: QueueDropReason } = {},
  ): void {
    if (entries.length === 0) return;
    if (options.preserveForRecovery === true) {
      this.releaseDispatchHandoffs(entries);
      return;
    }
    const store = getTransportQueueStore();
    for (const entry of entries) {
      if (this._pendingMessages.some((pending) => pending.clientMessageId === entry.clientMessageId)) {
        continue;
      }
      const entryCollabId = entry.collabMessageId ?? extractCollabMessageIdFromSharedActor(entry.sharedActor);
      let failedSnapshot: QueueSnapshot | undefined;
      if (entry.queueHandoff) {
        try {
          failedSnapshot = entryCollabId
            ? store.drop(this.sessionKey, entry.clientMessageId, 'user_cleared', undefined, this.queueRecipient ?? null)
            : store.markFailed(this.sessionKey, entry.clientMessageId, 'dispatch_failed');
        } catch (err) {
          logger.warn(
            { err, sessionKey: this.sessionKey, clientMessageId: entry.clientMessageId, reason },
            'runtime: failed to mark abandoned pre-acceptance handoff failed',
          );
        }
      }
      if (entryCollabId) {
        this.cancelDroppedCollabEntries([entry], reason);
      }
      if (entry.queueHandoff || this._queuedViaRuntimeIds.has(entry.clientMessageId)) {
        this.emitQueueFailureEvent(
          entry.clientMessageId,
          options.dropReason ?? 'expired',
          reason,
          failedSnapshot,
        );
      }
    }
  }

  /**
   * Settle the durable handoffs owned by an active dispatch before its local
   * state is discarded.  A handoff may be returned to the queue only when we
   * have proof that the provider was never admitted.  Once provider admission,
   * provider acceptance, or any provider-side effect is observable, the outcome
   * is ambiguous: retrying after a restart could duplicate an already-delivered
   * user message.  Mark those rows terminal and leave a delivery tombstone so
   * lease expiry/restore cannot enqueue them again.  Both operations are
   * idempotent and therefore safe when a late callback races this settlement.
   */
  private settleActiveDispatchHandoffs(
    entries: PendingTransportMessage[],
    options: {
      providerStarted?: boolean;
      providerAccepted?: boolean;
      sideEffectEvidence?: boolean;
      forceTerminal?: boolean;
      abandonIfUnaccepted?: boolean;
      dropReason?: QueueDropReason;
      reason?: string;
    } = {},
  ): void {
    if (entries.length === 0) return;
    const terminal = options.forceTerminal === true
      || options.providerStarted === true
      || options.providerAccepted === true
      || options.sideEffectEvidence === true;
    if (!terminal) {
      if (options.abandonIfUnaccepted === true) {
        this.settleAbandonedActiveDispatchEntries(entries, options.reason ?? 'dispatch_failed', {
          dropReason: options.dropReason,
        });
      } else {
        this.releaseDispatchHandoffs(entries);
      }
      return;
    }
    const store = getTransportQueueStore();
    const deliveryFrameId = randomUUID();
    for (const entry of entries) {
      try {
        // A tombstone covers both queue-backed and direct dispatch ids.  For a
        // queue-backed row, markFailed additionally makes the terminal state
        // visible to queue projection and prevents handoff expiry from
        // restoring it.  INSERT OR IGNORE/UPDATE-by-id make late callbacks
        // harmless and keep exactly one durable terminal record.
        store.recordDeliveryTombstone(
          this.sessionKey,
          entry.clientMessageId,
          deliveryFrameId,
          undefined,
          this.queueRecipient ?? null,
        );
        const failedSnapshot = entry.queueHandoff
          ? store.markFailed(this.sessionKey, entry.clientMessageId, 'dispatch_failed')
          : undefined;
        if (entry.queueHandoff || this._queuedViaRuntimeIds.has(entry.clientMessageId)) {
          this.emitQueueFailureEvent(
            entry.clientMessageId,
            'expired',
            options.reason ?? 'dispatch_failed',
            failedSnapshot,
          );
        }
      } catch (err) {
        logger.warn(
          {
            err,
            sessionKey: this.sessionKey,
            clientMessageId: entry.clientMessageId,
            reason: options.reason ?? 'provider_boundary_unknown',
          },
          'runtime: failed to terminalize an ambiguous dispatch handoff',
        );
      }
    }
  }

  private drainPendingIfNoActiveTurn(reason: string): boolean {
    if (this._sending || this._activeTurn) return false;
    if (this._activeDispatchEntries.length > 0) {
      logger.warn(
        {
          sessionKey: this.sessionKey,
          pendingCount: this._pendingMessages.length,
          pendingVersion: this._pendingVersion,
          reason,
          activeDispatchCount: this._activeDispatchEntries.length,
        },
        'transport runtime cleared stale active dispatch entries before idle/drain reconciliation',
      );
      this.settleActiveDispatchHandoffs(this._activeDispatchEntries, {
        providerStarted: this._activeDispatchProviderStarted,
        providerAccepted: this._activeDispatchProviderAccepted,
        sideEffectEvidence: this._activeDispatchHasSideEffectEvidence,
        abandonIfUnaccepted: true,
        reason: `stale_dispatch:${reason}`,
      });
      this._activeDispatchEntries = [];
      this.clearActiveDispatchOwner();
      this._activeDispatchProviderStarted = false;
      this._activeDispatchCancelled = false;
      this._activeDispatchStaleRecoveryStarted = false;
    }
    const activity = this.getActivitySnapshot();
    if (activity.blockingWorkCount > 0) {
      logger.warn(
        {
          sessionKey: this.sessionKey,
          pendingCount: this._pendingMessages.length,
          reason,
          activityGeneration: this.currentActivityGeneration(),
          blockingWorkCount: activity.blockingWorkCount,
          busyReasons: activity.busyReasons,
        },
        'transport runtime idle drain deferred because provider still reports active work',
      );
      if (this._status === 'idle') this.setStatus('tool_running');
      return false;
    }
    if (this._pendingMessages.length === 0 || (!this._providerSessionId && !this._pendingThreadRotation)) return false;
    logger.warn(
      {
        sessionKey: this.sessionKey,
        pendingCount: this._pendingMessages.length,
        pendingVersion: this._pendingVersion,
        reason,
      },
      'transport runtime idle with pending messages; draining queued messages',
    );
    return this._drainPending();
  }

  private hasActiveTurnWork(): boolean {
    return this.getActivitySnapshot().blockingWorkCount > 0;
  }

  /**
   * True while a turn this runtime dispatched has not settled. Tool calls are
   * owned by such a turn; see {@link recordToolActivity}.
   */
  private hasLocalTurnInFlight(): boolean {
    return Boolean(this._sending || this._activeTurn) || this._activeDispatchEntries.length > 0;
  }

  /**
   * True while this runtime owns a dispatch OR a retry of one that has not
   * settled. Messages queued behind it are drained by its settle path.
   */
  private hasLocalDispatchInFlight(): boolean {
    return this.hasLocalTurnInFlight()
      || this._recoverableRetryTimer !== null
      || this._capacityRetryTimer !== null;
  }

  /**
   * A tool-start that arrived with no turn to own it. It is not tracked, but
   * the timeline already shows it as running (the relay forwards provider
   * events independently), so end it there as well -- unless the provider
   * itself reports live work, i.e. a provider-initiated turn that will send its
   * own end event (its snapshot also keeps the queue blocked meanwhile).
   */
  private rejectLateToolOpen(tool: Pick<ToolCallEvent, 'id' | 'name'>, generation: number): void {
    incrementCounter('transport.tool_event.late_after_settle', { provider: this.provider.id });
    logger.debug(
      { sessionKey: this.sessionKey, toolId: tool.id, tool: tool.name, generation },
      'transport runtime ignored a tool start that arrived after its turn was settled',
    );
    const snapshot = this.getProviderActiveWorkSnapshot();
    const providerHasLiveWork = !!snapshot
      && (snapshot.activeWorkCount > 0 || snapshot.activeToolCount > 0 || snapshot.busyReasons.length > 0);
    if (providerHasLiveWork) return;
    this.emitSyntheticToolTerminal(tool.id, { generation, name: tool.name }, 'stale', 'provider_stale');
  }

  private hasLocalActiveTurnWork(): boolean {
    return Boolean(this._sending || this._activeTurn)
      || this._activeDispatchEntries.length > 0
      || this._recoverableRetryTimer !== null
      || this._openTools.size > 0;
  }

  private getProviderActiveWorkSnapshot(options?: ProviderActiveWorkSnapshotOptions): ProviderActiveWorkSnapshot | null {
    if (!this._providerSessionId || !this.provider.getActiveWorkSnapshot) return null;
    try {
      return this.provider.getActiveWorkSnapshot(this._providerSessionId, options);
    } catch (err) {
      logger.warn(
        { err, sessionKey: this.sessionKey, providerSessionId: this._providerSessionId, provider: this.provider.id },
        'transport runtime provider active-work snapshot read failed',
      );
      return {
        status: 'error',
        activeWorkCount: 0,
        activeToolCount: 0,
        busyReasons: ['snapshot_error'],
        activityGeneration: this.currentActivityGeneration(),
        updatedAt: Date.now(),
      };
    }
  }

  private currentActivityGeneration(): ActivityGeneration {
    return {
      scope: 'session',
      sessionName: this.sessionKey,
      generation: this._activityGeneration,
    };
  }

  private activityGenerationFor(generation: number): ActivityGeneration {
    return {
      scope: 'session',
      sessionName: this.sessionKey,
      generation,
    };
  }

  private markCurrentActivityGenerationLocallyCancelled(): void {
    if (this._activityGeneration <= 0) return;
    this._currentActivityGenerationLocallyCancelled = true;
    const generationKey = normalizeActivityGeneration(this.currentActivityGeneration());
    if (!generationKey) return;
    this._locallyCancelledActivityGenerations.add(generationKey);
    while (this._locallyCancelledActivityGenerations.size > LOCALLY_CANCELLED_ACTIVITY_GENERATION_LIMIT) {
      const oldest = this._locallyCancelledActivityGenerations.values().next().value;
      if (!oldest) break;
      this._locallyCancelledActivityGenerations.delete(oldest);
    }
  }

  private hasLocallyCancelledActivityGeneration(providerSnapshot: ProviderActiveWorkSnapshot): boolean {
    const snapshotGeneration = providerSnapshot.activityGeneration ?? providerSnapshot.generation;
    const generationKey = normalizeActivityGeneration(snapshotGeneration);
    return Boolean(generationKey && this._locallyCancelledActivityGenerations.has(generationKey));
  }

  private hasInFlightDispatchWork(): boolean {
    return this._sending || !!this._activeTurn || this._activeDispatchEntries.length > 0;
  }

  private shouldIgnoreZeroWorkProviderSnapshot(
    providerSnapshot: ProviderActiveWorkSnapshot,
    evaluationState: ProviderSnapshotEvaluation['state'],
  ): boolean {
    // A STOP is authoritative for the local dispatch generation. Providers
    // can answer that generation with a stale snapshot which still reports
    // active work after the turn has already finished (the same race that
    // surfaces "The active turn already finished" in the UI). Keep treating a
    // genuinely current provider turn as blocking, but do not let an explicit
    // stale/unattributed snapshot pin the durable FIFO forever.
    if (this._currentActivityGenerationLocallyCancelled
      && (evaluationState === 'stale' || evaluationState === 'unattributed_clear')) {
      return true;
    }
    if (this.hasLocallyCancelledActivityGeneration(providerSnapshot)
      && isProviderSnapshotNonBlockingForStoppedGeneration(providerSnapshot, providerSnapshot.activityGeneration ?? providerSnapshot.generation)) {
      return true;
    }
    if (providerSnapshot.activeWorkCount > 0 || providerSnapshot.activeToolCount > 0) return false;
    const isCurrentOrImplicitStatus = (providerSnapshot.status ?? 'current') === 'current';
    const isGenerationDriftClear = evaluationState === 'unattributed_clear'
      || (evaluationState === 'stale' && isCurrentOrImplicitStatus);
    if (!isGenerationDriftClear && evaluationState !== 'stale') return false;
    const hasNonSnapshotBusyReasons = providerSnapshot.busyReasons.some((reason) => (
      reason !== 'snapshot_stale' && reason !== 'snapshot_unavailable'
    ));
    if (hasNonSnapshotBusyReasons) return false;
    // If the runtime has already settled the turn locally and has no in-flight
    // dispatch records, a clear provider snapshot from an older generation must
    // not resurrect "working" or prevent the next user message from dispatching.
    if (!this.hasInFlightDispatchWork() && isGenerationDriftClear) {
      return true;
    }
    // Explicit status:"stale" snapshots still fail closed unless the user
    // already stopped the generation above.
    return false;
  }

  private emitSyntheticToolTerminal(
    toolId: string,
    tool: { generation: number; name: string },
    terminalStatus: ToolTerminalStatus,
    terminalReason: ToolTerminalReason,
  ): void {
    const metadata = buildCodexLifecycleTerminalMetadata({
      sessionId: this.sessionKey,
      terminalStatus,
      terminalReason,
      activityGeneration: this.activityGenerationFor(tool.generation),
      toolCallId: toolId,
      synthetic: true,
      source: 'daemon_synthetic',
      decisionReason: terminalReason,
    });
    timelineEmitter.emit(this.sessionKey, 'tool.result', {
      toolCallId: toolId,
      tool: tool.name,
      ...metadata,
    }, {
      source: 'daemon',
      confidence: 'high',
      eventId: metadata.idempotencyKey,
    });
  }

  private closeOpenTools(
    terminalStatus: ToolTerminalStatus,
    terminalReason: ToolTerminalReason,
    options?: { olderThanGeneration?: number },
  ): number {
    let closed = 0;
    for (const [toolId, tool] of [...this._openTools]) {
      if (options?.olderThanGeneration !== undefined && tool.generation >= options.olderThanGeneration) continue;
      if (tool.isAskQuestion === true || isAskQuestionToolName(tool.name)) {
        this.rememberSeenAskQuestionToolId(toolId);
      }
      this.emitSyntheticToolTerminal(toolId, tool, terminalStatus, terminalReason);
      this._openTools.delete(toolId);
      closed++;
    }
    return closed;
  }

  private rememberSeenAskQuestionToolId(toolId: string): void {
    const trimmed = toolId.trim();
    if (!trimmed) return;
    if (this._seenAskQuestionToolIds.has(trimmed)) {
      this._seenAskQuestionToolIds.delete(trimmed);
    }
    this._seenAskQuestionToolIds.add(trimmed);
    while (this._seenAskQuestionToolIds.size > 512) {
      const oldest = this._seenAskQuestionToolIds.values().next().value;
      if (oldest === undefined) break;
      this._seenAskQuestionToolIds.delete(oldest);
    }
  }

  private clearTurnAskQuestionState(): void {
    for (const toolId of this._turnAskQuestionIds) {
      this.rememberSeenAskQuestionToolId(toolId);
    }
    this._turnSawAskQuestionTool = false;
    this._turnAskQuestionIds.clear();
    this._turnSurfacedAskQuestionIds.clear();
  }

  private getActivitySnapshot(options?: ProviderActiveWorkSnapshotOptions): {
    blockingWorkCount: number;
    backgroundWorkCount: number;
    backgroundKeepsSessionRunning: boolean;
    lastBackgroundProgressAt: number | null;
    lastThinkingAt: number | null;
    lastStreamTimeoutAt: number | null;
    streamTimeoutCount: number;
    lastRetryableErrorAt: number | null;
    retryableErrorCount: number;
    activeToolCount: number;
    busyReasons: SessionActivityBusyReason[];
    providerSnapshot: ProviderActiveWorkSnapshot | null;
  } {
    const busyReasons: SessionActivityBusyReason[] = [];
    let blockingWorkCount = 0;
    let backgroundWorkCount = 0;
    let backgroundKeepsSessionRunning = false;
    let lastBackgroundProgressAt: number | null = null;
    let lastThinkingAt: number | null = null;
    let lastStreamTimeoutAt: number | null = null;
    let streamTimeoutCount = 0;
    let lastRetryableErrorAt: number | null = null;
    let retryableErrorCount = 0;
    const add = (reason: SessionActivityBusyReason, count = 1) => {
      if (count <= 0) return;
      blockingWorkCount += count;
      if (!busyReasons.includes(reason)) busyReasons.push(reason);
    };

    if (this._stopQueueBarrier || this._unconfirmedProviderStop || this._sending || this._activeTurn) add('runtime_dispatch');
    add('active_dispatch_entry', this._activeDispatchEntries.length);
    if (this._recoverableRetryTimer !== null) add('recoverable_retry');
    if (this._capacityRetryTimer !== null) add('capacity_retry');
    const openToolCount = this._openTools.size;
    add('open_tool_call', openToolCount);

    const providerSnapshot = this.getProviderActiveWorkSnapshot(options);
    if (providerSnapshot) {
      const expectedGeneration = this._activityGeneration > 0
        ? this.currentActivityGeneration()
        : undefined;
      const evaluation = evaluateProviderSnapshot(providerSnapshot, expectedGeneration);
      if (evaluation.blocking) {
        if (!this.shouldIgnoreZeroWorkProviderSnapshot(providerSnapshot, evaluation.state)) {
          // Only TURN work gates dispatch. Background work (a Claude subagent
          // still running after the main turn settled) outlives the turn, so
          // counting it here made hasActiveTurnWork() queue every new message
          // behind it. Providers that do not report backgroundWorkCount get
          // `background === 0`, which reduces to the original expression — their
          // blocking/idle behaviour is bit-for-bit unchanged.
          const providerWork = this.providerWorkBreakdown(providerSnapshot);
          backgroundWorkCount = providerWork.backgroundWorkCount;
          backgroundKeepsSessionRunning = backgroundWorkCount > 0 && providerSnapshot.backgroundSessionStatus === 'running';
          if (
            backgroundWorkCount > 0
            && typeof providerSnapshot.lastBackgroundProgressAt === 'number'
            && Number.isFinite(providerSnapshot.lastBackgroundProgressAt)
          ) {
            lastBackgroundProgressAt = providerSnapshot.lastBackgroundProgressAt;
          }
          if (
            typeof providerSnapshot.lastThinkingAt === 'number'
            && Number.isFinite(providerSnapshot.lastThinkingAt)
            && providerSnapshot.lastThinkingAt > 0
          ) {
            lastThinkingAt = providerSnapshot.lastThinkingAt;
          }
          if (
            typeof providerSnapshot.streamTimeoutCount === 'number'
            && Number.isFinite(providerSnapshot.streamTimeoutCount)
            && providerSnapshot.streamTimeoutCount > 0
            && typeof providerSnapshot.lastStreamTimeoutAt === 'number'
            && Number.isFinite(providerSnapshot.lastStreamTimeoutAt)
          ) {
            streamTimeoutCount = Math.trunc(providerSnapshot.streamTimeoutCount);
            lastStreamTimeoutAt = providerSnapshot.lastStreamTimeoutAt;
          }
          if (
            typeof providerSnapshot.retryableErrorCount === 'number'
            && Number.isFinite(providerSnapshot.retryableErrorCount)
            && providerSnapshot.retryableErrorCount > 0
            && typeof providerSnapshot.lastRetryableErrorAt === 'number'
            && Number.isFinite(providerSnapshot.lastRetryableErrorAt)
          ) {
            retryableErrorCount = Math.trunc(providerSnapshot.retryableErrorCount);
            lastRetryableErrorAt = providerSnapshot.lastRetryableErrorAt;
          }
          const turnWork = providerWork.turnWorkCount;
          if (turnWork > 0 || providerWork.reportedBackgroundWorkCount === 0) {
            add(evaluation.reason, Math.max(1, turnWork || providerSnapshot.activeToolCount || 0));
          }
          // Background work still surfaces its busy reasons so the UI can show
          // the subagent running even though it no longer blocks input.
          for (const reason of providerSnapshot.busyReasons) {
            if (!busyReasons.includes(reason)) busyReasons.push(reason);
          }
        }
      }
    }

    return {
      blockingWorkCount,
      backgroundWorkCount,
      backgroundKeepsSessionRunning,
      lastBackgroundProgressAt,
      lastThinkingAt,
      lastStreamTimeoutAt,
      streamTimeoutCount,
      lastRetryableErrorAt,
      retryableErrorCount,
      activeToolCount: Math.max(openToolCount, Math.max(0, providerSnapshot?.activeToolCount ?? 0)),
      busyReasons,
      providerSnapshot,
    };
  }

  private providerWorkBreakdown(snapshot: ProviderActiveWorkSnapshot): {
    reportedBackgroundWorkCount: number;
    backgroundWorkCount: number;
    turnWorkCount: number;
  } {
    const total = snapshot.activeWorkCount || snapshot.activeToolCount || 0;
    const reportedBackgroundWorkCount = Math.max(0, snapshot.backgroundWorkCount ?? 0);
    const backgroundWorkCount = Math.min(total, reportedBackgroundWorkCount);
    return {
      reportedBackgroundWorkCount,
      backgroundWorkCount,
      turnWorkCount: Math.max(0, total - backgroundWorkCount),
    };
  }

  private recordToolActivity(tool: Pick<ToolCallEvent, 'id' | 'name' | 'status' | 'detail' | 'input'>): void {
    const sdkSubagentDetail = isSdkSubagentToolDetail(tool.detail) ? tool.detail : undefined;
    const trackedBackgroundTerminal = Boolean(
      sdkSubagentDetail?.meta.terminal
      && this._activeBackgroundSubagents.has(sdkSubagentDetail.meta.canonicalKey),
    );
    if (isBackgroundedSdkSubagentTool(tool) || trackedBackgroundTerminal) {
      this._openTools.delete(tool.id);
      if (sdkSubagentDetail) {
        this.recordBackgroundSubagentLifecycle(sdkSubagentDetail);
      }
      if (this._pendingMessages.length > 0 && !this._sending && !this._activeTurn) {
        this.drainPendingIfNoActiveTurn(`backgrounded-sdk-subagent-${tool.status}`);
      }
      return;
    }
    const generation = this._activityGeneration;
    const isAskTool = isAskQuestionToolEvent(tool);
    const surfacedAskEvent = isSurfacedAskQuestionEvent(tool);
    if (tool.status === 'running') {
      // A tool call belongs to the turn that ran it. With no turn in flight
      // there is nothing to own it: this is a late event from a turn that was
      // already settled (a stop, a timeout, a late provider callback). Opening
      // an entry for it would be unclosable -- the provider has no turn left to
      // send the end event -- and `open_tool_call` would pin the session-level
      // queue forever, while the next dispatch (whose generation rollover is
      // what would clear it) could never start. So it is never opened.
      if (!this.hasLocalTurnInFlight() && !this.hasActiveTurnWork()) {
        this.rejectLateToolOpen(tool, generation);
        return;
      }
      const existingOpen = this._openTools.get(tool.id);
      // Never re-open a previously terminated ask tool (e.g. a late/duplicate
      // running frame arriving in a later turn); streaming updates for the
      // currently open tool in the active turn remain allowed.
      if (
        tool.id
        && (!existingOpen || existingOpen.generation !== generation)
        && this._seenAskQuestionToolIds.has(tool.id)
        && (isAskTool || isAskQuestionToolName(tool.name))
      ) {
        return;
      }
      const alreadySeenAskTool = Boolean(tool.id && this._seenAskQuestionToolIds.has(tool.id));
      if (isAskTool && !alreadySeenAskTool) {
        this._turnSawAskQuestionTool = true;
        this._turnAskQuestionGeneration = generation;
        if (tool.id) this._turnAskQuestionIds.add(tool.id);
        this._askQuestionOpenedSeq += 1;
      }
      if (surfacedAskEvent && tool.id && !alreadySeenAskTool) {
        this._turnSurfacedAskQuestionIds.add(tool.id);
      }
      this._openTools.set(tool.id, {
        generation,
        name: tool.name,
        status: 'running',
        ...(isAskTool ? { isAskQuestion: true } : {}),
        ...(existingOpen?.hasSurfacedQuestions || surfacedAskEvent ? { hasSurfacedQuestions: true } : {}),
        ...(existingOpen?.generation === generation && existingOpen?.askAnswered ? { askAnswered: true } : {}),
      });
      return;
    }
    const openEntry = this._openTools.get(tool.id);
    const wasOpenAskTool = Boolean(openEntry?.isAskQuestion) || isAskQuestionToolName(openEntry?.name ?? '');
    const wasAskTool = wasOpenAskTool || isAskQuestionToolName(tool.name) || isAskTool;
    const alreadySeenAskTool = Boolean(tool.id && this._seenAskQuestionToolIds.has(tool.id));
    if (tool.status === 'error') {
      // Distinguish a genuine surfaced question whose row closed with a generic
      // tool error (e.g. ACP `Run ask_question` -> `tool` error `output=aborted`,
      // which transport-relay promotes to `nonBlocking: true`) from an empty/failed
      // ask event that never surfaced a valid question.
      const alreadySurfacedThisTurn = Boolean(
        tool.id
        && this._turnAskQuestionGeneration === generation
        && this._turnSurfacedAskQuestionIds.has(tool.id),
      );
      const hadSurfacedInCurrentTurn = Boolean(
        !alreadySeenAskTool
        && (
          (openEntry?.generation === generation && openEntry.hasSurfacedQuestions)
          || (surfacedAskEvent && (this.hasLocalTurnInFlight() || this.hasActiveTurnWork()))
        ),
      );
      if ((alreadySurfacedThisTurn || hadSurfacedInCurrentTurn) && tool.id) {
        this._turnSawAskQuestionTool = true;
        this._turnAskQuestionGeneration = generation;
        this._turnAskQuestionIds.add(tool.id);
        this._turnSurfacedAskQuestionIds.add(tool.id);
      } else if (tool.id && this._turnAskQuestionIds.delete(tool.id) && this._turnAskQuestionIds.size === 0) {
        this._turnSawAskQuestionTool = false;
      }
      if (wasAskTool && tool.id) this.rememberSeenAskQuestionToolId(tool.id);
      if (!wasAskTool) {
        this.emitDriftTurnFailure(
          `tool-error:${this._runtimeInstanceId}:${tool.id || `${generation}:${tool.name}`}`,
          this.resolveActiveTurnOriginSource(),
        );
      }
    } else if (
      wasAskTool
      && !alreadySeenAskTool
      && (this.hasLocalTurnInFlight() || this.hasActiveTurnWork())
      && (wasOpenAskTool || resolveAskQuestionToolCall(tool.name, tool.input) !== null)
    ) {
      this._turnSawAskQuestionTool = true;
      this._turnAskQuestionGeneration = generation;
      if (tool.id) {
        this._turnAskQuestionIds.add(tool.id);
        if (openEntry?.hasSurfacedQuestions || surfacedAskEvent) {
          this._turnSurfacedAskQuestionIds.add(tool.id);
        }
        this.rememberSeenAskQuestionToolId(tool.id);
      }
    } else if (wasAskTool && tool.id) {
      this.rememberSeenAskQuestionToolId(tool.id);
    }
    if (tool.status === 'complete' && !wasAskTool && !isBackgroundedSdkSubagentTool(tool)) {
      try {
        advisoryCouncilDriftHooks?.onToolSuccess?.(this.sessionKey, {
          source: this.resolveActiveTurnOriginSource(),
        });
      } catch { /* non-fatal watchdog hook */ }
    }
    this._openTools.delete(tool.id);
    if (wasAskTool && !this.hasPendingAskQuestion()) {
      if (this.releaseAskQuestionBlockedHumanEntries({ drainReason: 'ask-question-resolved' })) {
        return;
      }
    }
    if (this._pendingMessages.length > 0 && !this._sending && !this._activeTurn) {
      this.drainPendingIfNoActiveTurn(`tool-${tool.status}`);
      return;
    }
    if (wasAskTool && !this.hasActiveTurnWork() && this._pendingMessages.length > 0 && !this._sending && !this._activeTurn) {
      this.drainPendingIfNoActiveTurn('ask-question-resolved');
    }
    if (!this._sending && !this._activeTurn && this._status !== 'idle') {
      const activity = this.getActivitySnapshot();
      if (activity.blockingWorkCount === 0 && !activity.backgroundKeepsSessionRunning) {
        this.setStatus('idle');
      }
    }
  }

  private recordBackgroundSubagentLifecycle(detail: SdkSubagentDetail): void {
    if (this.provider.capabilities.backgroundSubagentWake !== BACKGROUND_SUBAGENT_WAKE_MODES.RUNTIME) return;
    const key = detail.meta.canonicalKey;
    if (detail.meta.active && !detail.meta.terminal) {
      this._activeBackgroundSubagents.add(key);
      return;
    }
    if (!detail.meta.terminal || !this._activeBackgroundSubagents.delete(key)) return;

    // If a foreground turn is active, the parent is already awake and the
    // provider-native turn owns the child terminal. Injecting another turn here
    // would duplicate the report. The wake bridge is only for the exact gap the
    // user sees: parent already idle, child terminal arrives out-of-band.
    if (this.hasActiveTurnWork()) return;
    this._pendingBackgroundSubagentWake.set(key, detail);
    this.scheduleBackgroundSubagentWake();
  }

  private scheduleBackgroundSubagentWake(): void {
    if (this._backgroundSubagentWakeTimer || this._pendingBackgroundSubagentWake.size === 0) return;
    this._backgroundSubagentWakeTimer = setTimeout(() => {
      this._backgroundSubagentWakeTimer = null;
      if (!this._providerSessionId || this._pendingBackgroundSubagentWake.size === 0) return;
      // A user/provider turn that started during the debounce means the parent
      // is already awake. Consume the notification rather than queueing a
      // duplicate synthetic turn behind the live one.
      if (this.hasActiveTurnWork()) {
        this._pendingBackgroundSubagentWake.clear();
        return;
      }
      const details = [...this._pendingBackgroundSubagentWake.values()];
      this._pendingBackgroundSubagentWake.clear();
      const prompt = buildSdkSubagentWakePrompt(details);
      const clientMessageId = `${SDK_SUBAGENT_WAKE_CLIENT_MESSAGE_PREFIX}:${randomUUID()}`;
      try {
        const result = this.send(prompt, clientMessageId, undefined, undefined, {
          queuePlacement: 'front',
          // The continuation is runtime-authored control context, not a human
          // chat message. Keep it out of both visible timeline and local user
          // history while still delivering it to the provider-owned session.
          timelineCommitted: true,
          historyCommitted: true,
        });
        logger.info({
          sessionKey: this.sessionKey,
          provider: this.provider.id,
          childCount: details.length,
          delivery: result,
        }, 'transport runtime woke idle parent for background subagent terminal');
      } catch (err) {
        logger.warn({ err, sessionKey: this.sessionKey, provider: this.provider.id }, 'transport runtime failed to wake idle parent for background subagent terminal');
      }
    }, 25);
    this._backgroundSubagentWakeTimer.unref?.();
  }

  private isInProgressStatus(status: AgentStatus): boolean {
    return status === 'streaming'
      || status === 'thinking'
      || status === 'tool_running'
      || status === 'permission';
  }

  setContextBootstrapResolver(
    resolver: ((options?: {
      cloudSkillDocsAlreadyDelivered?: boolean;
      startupMemoryAlreadyInjected?: boolean;
    }) => Promise<TransportContextBootstrap>) | undefined,
  ): void {
    this._contextBootstrapResolver = resolver;
  }

  /**
   * The launch gave up waiting for `pending` (context budget spent) and is going ahead without
   * it. Keep it: `initialize` skips its own bounded refresh (it would only burn the budget a
   * second time), a result that arrives before anything newer was applied is applied late, and
   * refreshes that start while it is still running wait on it rather than piling a duplicate
   * on the same backed-up store.
   */
  deferContextBootstrap(pending: Promise<TransportContextBootstrap>): void {
    this._deferredContextBootstrap = pending;
    this._deferredContextBootstrapBase = this._contextBootstrapGeneration;
    pending.then(
      (bootstrap) => {
        const stillCurrent = this._deferredContextBootstrap === pending;
        if (stillCurrent) this._deferredContextBootstrap = undefined;
        if (this._contextBootstrapGeneration !== this._deferredContextBootstrapBase) return;
        incrementCounter('transport.context.bootstrap_late_applied', { provider: this.provider.id });
        this.applyContextBootstrap(bootstrap);
      },
      () => {
        if (this._deferredContextBootstrap === pending) this._deferredContextBootstrap = undefined;
      },
    );
  }

  async initialize(config: SessionConfig): Promise<void> {
    this.incognito = config.incognito === true;
    this._identitySessionName = config.sessionName ?? this.sessionKey;
    this._identityInstanceId = config.sessionInstanceId;
    this._identityRuntimeEpoch = config.runtimeEpoch;
    this._identityLaunchToken = config.identityLaunchToken;
    const initPlainIdentity = config.identityPlainPrompt?.trim() || undefined;
    const initSnapshot = config.identityAuthSnapshot ?? null;
    const preCreateIdentity = initSnapshot && !this.isSnapshotCurrent(initSnapshot)
      ? initPlainIdentity
      : (initSnapshot ? (config.identityPrompt?.trim() || undefined) : (initPlainIdentity ?? (config.identityPrompt?.trim() || undefined)));
    const augmentedConfigEnv = buildBundledNodeToolchainEnvOverrides(config.env);
    const hasAugmentedEnv = config.env !== undefined || Object.keys(augmentedConfigEnv).length > 0;
    const baseConfig: SessionConfig = {
      ...config,
      ...(hasAugmentedEnv ? { env: augmentedConfigEnv } : {}),
      ...(preCreateIdentity !== undefined || 'identityPrompt' in config ? { identityPrompt: preCreateIdentity } : {}),
      providerId: this.provider.id,
    };
    config = this.incognito
      ? baseConfig
      : withMemoryMcpSessionEnv(baseConfig);
    this._pendingHandoff = config.pendingHandoff ?? null;
    // When resuming/restoring an existing conversation, mark startup memory
    // injected BEFORE applyContextBootstrap runs so the bootstrap's
    // `if (!this._startupMemoryInjected) this._startupMemory = …` guard
    // leaves `_startupMemory` as null. This is the mechanism that prevents
    // re-injecting "related past work" into a session that already has it.
    const alreadyInjected = config.startupMemoryAlreadyInjected === true;
    const effectiveModelKey = config.model ?? config.agentId;
    this._importantMemoryProjectName = config.projectName;
    if (this._lastImportantMemoryModel !== undefined && effectiveModelKey !== this._lastImportantMemoryModel) {
      this._importantMemoryRefreshReason = 'model_switch';
      this._knowledgeDocsNeedsRefresh = true;
      this._lastBoundaryImportantMemoryTokens = 0;
    } else if (!alreadyInjected) {
      this._importantMemoryRefreshReason = 'session_start';
      this._knowledgeDocsNeedsRefresh = true;
      this._lastBoundaryImportantMemoryTokens = 0;
    } else if (this._lastImportantMemoryModel === undefined) {
      this._importantMemoryRefreshReason = null;
      this._knowledgeDocsNeedsRefresh = false;
      this._lastBoundaryImportantMemoryTokens = 0;
      // Register resumed session baseline so future Web/MCP/cross-device mutations
      // still emit one-shot `<memory-delta>` and `<knowledge-delta>` without re-injecting prefixes.
      try {
        const resumedParentSession = (() => {
          try {
            return getSession(config.sessionName ?? this.sessionKey)?.parentSession?.trim() || null;
          } catch {
            return null;
          }
        })();
        registerResumedImportantMemorySessionForRuntime({
          sessionName: config.sessionName ?? this.sessionKey,
          serverId: this._serverId ?? config.serverId,
          trustedOwnerId: this._trustedOwnerId ?? config.trustedOwnerId,
          contextNamespace: this._contextNamespace ?? config.contextNamespace,
          projectName: this._importantMemoryProjectName,
          parentSession: resumedParentSession,
          participantRestricted: this.requiresSharedMachineAuthority(),
        });
        registerResumedKnowledgeSessionForRuntime({
          sessionName: config.sessionName ?? this.sessionKey,
          serverId: this._serverId ?? config.serverId,
          trustedOwnerId: this._trustedOwnerId ?? config.trustedOwnerId,
          contextNamespace: this._contextNamespace ?? config.contextNamespace,
          projectName: this._importantMemoryProjectName,
          parentSession: resumedParentSession,
          participantRestricted: this.requiresSharedMachineAuthority(),
        });
      } catch {
        // Non-fatal baseline registration.
      }
    }
    this._lastImportantMemoryModel = effectiveModelKey;
    this._cloudSkillDocsStartupDelivered = config.cloudSkillDocsAlreadyDelivered === true;
    if (alreadyInjected) {
      this._startupMemoryInjected = true;
      this._startupMemoryTimelineEmitted = true;
      this._managedSkillsStartupDelivered = true;
      this._startupMemory = null;
    }

    this._initializingProviderSessionId = config.bindExistingKey ?? config.sessionKey;
    try {
      this._providerSessionId = await this.provider.createSession(config);
      clearPreEvaluatedParticipantToolDecisions(this.sessionKey);
      // The bodies belong to the logical owner, not the native conversation.
      // clear/reset/restart replace the latter and invalidate only injection.
      const ns = config.contextNamespace;
      const owner = JSON.stringify([this.sessionKey, config.sessionName, config.sessionInstanceId,
        config.serverId, config.projectName, config.cwd, ns?.scope, ns?.localTenant,
        ns?.userId, ns?.projectId, ns?.workspaceId, ns?.enterpriseId, ns?.canonicalRepoId]);
      if (this._agySystemContractOwner !== owner) this._agyRegisteredSystemContracts.clear();
      // Set the canonical identity before hydrating the new owner's bodies;
      // switching identities must not withdraw that new owner's saved source.
      if (config.sessionName) this.setSessionIdentity(config.sessionName,config.label);
      this._agySystemContractOwner = owner;
      this._agySystemContractInstance = this.provider.id === AGY_SDK_PROVIDER_ID ? config.sessionInstanceId : undefined;
      this._agySystemContractEpoch = config.runtimeEpoch;
      if (this._agySystemContractInstance) {
        this._agyRegisteredSystemContracts = getTransportQueueStore().readSessionSystemContracts(
          this.sessionKey,this._agySystemContractInstance,owner);
      }
      if (this.provider.id === AGY_SDK_PROVIDER_ID) this.provider.refreshSessionSystemText?.(this._providerSessionId);
      this._brainContractRegisteredVariant = null;
      this._lastDispatchedNonDeveloperMode = undefined;
      this._lastDispatchedAuditModeEnabled = undefined;
      this._lastDispatchedAutomaticSupervisionEnabled = undefined;
      this._lastDispatchedUiLocale = undefined;
      this._registeredSystemContractSignatures.clear();
      quickCollabRosterInvalidator?.(this.sessionKey);
    } finally {
      this._initializingProviderSessionId = null;
    }
    // Cap user-authored text so a single oversized paste can't bloat every
    // subsequent turn — these get re-injected into the system prompt on
    // every model call. See `shared/user-session-text-caps.ts`.
    this._description = clampUserSessionText(config.description);
    this._systemPrompt = clampUserSessionText(config.systemPrompt);
    this._ccPreset = config.ccPreset?.trim() || undefined;
    this.setIdentityPrompt(
      initSnapshot !== null || config.identityPlainPrompt !== undefined
        ? { prompt: config.identityPrompt, plainPrompt: initPlainIdentity, snapshot: initSnapshot }
        : config.identityPrompt,
    );
    // Capture identity for assembly-time injection. Daemon-injected and
    // NOT subject to the user-authored cap — see p2p audit 37bfbb85-430 N-A.
    this._projectDir = config.cwd;
    this._lastInitConfig = { ...config };
    this._serverId = config.serverId;
    this._trustedOwnerId = config.trustedOwnerId;
    this._skillSessionId = config.sessionName ?? this.sessionKey;
    this._pendingThreadRotation = false;
    this._pendingCloseOldSessionId = null;
    this._skipIdleSilenceWaitOnRetry = false;
    this._deliveredCloudSkillDocsByActor.clear();
    this._deliveredCloudSkillDocsLegacyFallback = null;
    this._hasNonOwnerTurnInThread = !config.fresh && config.cloudSkillDocsSharedHistory === true;
    this._deliveredPrivateCloudSkillDocsInThread = !config.fresh && (
      config.cloudSkillDocsPrivateInThread === true
      || (
        config.cloudSkillDocsPrivateInThread === undefined
        && this._cloudSkillDocsStartupDelivered
        && !this._hasNonOwnerTurnInThread
        && !this.providerIsolatesCloudDocsHistory()
      )
    );
    this._threadCloudSkillDocsScope = !config.fresh && config.cloudSkillDocsThreadScope
      ? {
          ...(config.cloudSkillDocsThreadScope.visibility ? { visibility: config.cloudSkillDocsThreadScope.visibility } : {}),
          ...(config.cloudSkillDocsThreadScope.audienceDigest ? { audienceDigest: config.cloudSkillDocsThreadScope.audienceDigest } : {}),
          itemIds: [...config.cloudSkillDocsThreadScope.itemIds],
        }
      : null;
    if (this._cloudSkillDocsStartupDelivered) {
      const initServerId = this._serverId?.trim() || getSharedContextRuntimeCredentials()?.serverId?.trim() || '';
      const fallbackEpoch = config.cloudSkillDocsDeliveredEpoch
        ?? (initServerId ? readCloudSkillDocsCacheEpoch(initServerId) : null);
      this._deliveredCloudSkillDocsFingerprint = config.cloudSkillDocsDeliveredFingerprint ?? null;
      this._deliveredCloudSkillDocsEpoch = fallbackEpoch;
      this._deliveredCloudSkillDocsLastVerifiedAt = config.cloudSkillDocsLastVerifiedAt ?? null;
      this._deliveredCloudSkillDocsActorKey = config.cloudSkillDocsDeliveredActorKey ?? null;
      const isLegacyDeliveredRecord = config.cloudSkillDocsDeliveredHadNonEmpty === undefined
        && config.cloudSkillDocsDeliveredFingerprint === undefined
        && !config.cloudSkillDocsActorStates
        && !config.cloudSkillDocsDeliveredActorKey;
      this._deliveredCloudSkillDocsHadNonEmpty = config.cloudSkillDocsDeliveredHadNonEmpty
        ?? (isLegacyDeliveredRecord ? true : Boolean(config.cloudSkillDocsDeliveredFingerprint));
      if (config.cloudSkillDocsActorStates) {
        for (const [key, state] of Object.entries(config.cloudSkillDocsActorStates)) {
          if (!key || !state || typeof state !== 'object') continue;
          const restoredItemIds = Array.isArray(state.itemIds)
            ? state.itemIds.filter((id): id is string => typeof id === 'string')
            : undefined;
          this._deliveredCloudSkillDocsByActor.set(key, {
            fingerprint: state.fingerprint ?? null,
            epoch: state.epoch ?? null,
            lastVerifiedAt: typeof state.lastVerifiedAt === 'number' ? state.lastVerifiedAt : null,
            hadNonEmpty: state.hadNonEmpty ?? Boolean(state.fingerprint),
            ...(restoredItemIds !== undefined ? { itemIds: restoredItemIds } : {}),
            ...(state.needsReplacement ? { needsReplacement: true } : {}),
          });
        }
      }
      if (
        this._deliveredCloudSkillDocsActorKey
        && !this._deliveredCloudSkillDocsByActor.has(this._deliveredCloudSkillDocsActorKey)
      ) {
        this._deliveredCloudSkillDocsByActor.set(this._deliveredCloudSkillDocsActorKey, {
          fingerprint: this._deliveredCloudSkillDocsFingerprint,
          epoch: this._deliveredCloudSkillDocsEpoch,
          lastVerifiedAt: this._deliveredCloudSkillDocsLastVerifiedAt,
          hadNonEmpty: this._deliveredCloudSkillDocsHadNonEmpty,
        });
      } else if (this._deliveredCloudSkillDocsByActor.size === 0) {
        this._deliveredCloudSkillDocsLegacyFallback = {
          fingerprint: this._deliveredCloudSkillDocsFingerprint,
          epoch: this._deliveredCloudSkillDocsEpoch,
          lastVerifiedAt: this._deliveredCloudSkillDocsLastVerifiedAt,
          hadNonEmpty: this._deliveredCloudSkillDocsHadNonEmpty,
        };
      }
    } else {
      this._deliveredCloudSkillDocsFingerprint = null;
      this._deliveredCloudSkillDocsEpoch = null;
      this._deliveredCloudSkillDocsLastVerifiedAt = null;
      this._deliveredCloudSkillDocsActorKey = null;
      this._deliveredCloudSkillDocsHadNonEmpty = false;
    }
    this._agentId = config.agentId;
    this._effort = config.effort;
    this.applyContextBootstrap({
      namespace: config.contextNamespace,
      diagnostics: config.contextNamespaceDiagnostics ?? [],
      remoteProcessedFreshness: config.contextRemoteProcessedFreshness,
      localProcessedFreshness: config.contextLocalProcessedFreshness,
      retryExhausted: config.contextRetryExhausted,
      sharedPolicyOverride: config.contextSharedPolicyOverride,
      authoredContextLanguage: config.contextAuthoredContextLanguage,
      authoredContextFilePath: config.contextAuthoredContextFilePath,
    });
    // A launch that already spent its context budget without an answer must not spend it again.
    // The config values applied above are the baseline its late result is measured against.
    this._deferredContextBootstrapBase = this._contextBootstrapGeneration;
    if (!this._deferredContextBootstrap) await this.refreshContextBootstrap({ phase: 'initialize' });

    if (!alreadyInjected) {
      // Fresh conversation — reset the gate so the next turn will build and
      // inject startup memory. The timeline card is emitted later in
      // `_dispatchTurn` at the same boundary where the provider actually
      // accepts the startup payload (and `startupMemoryInjected` is
      // persisted). Emitting it here would leak a new card on every
      // restart-before-first-message, because the flag never gets persisted
      // until a turn lands — those duplicate cards then stack forever in
      // the timeline replay.
      this._startupMemoryTimelineEmitted = false;
      this._startupMemoryInjected = false;
      this._importantMemoryRefreshReason = 'clear';
      this._knowledgeDocsNeedsRefresh = true;
      this._lastBoundaryImportantMemoryTokens = 0;
      resetSessionKnowledgeState(config.sessionName ?? this.sessionKey);
      this._managedSkillsStartupDelivered = false;
    }
    // Provider session is now bound and the runtime is fully configured
    // (systemPrompt/description/identity/context all set above), so it can
    // accept sends. Notify listeners — the daemon drains the transport resend
    // queue here so messages enqueued while the runtime was still initializing
    // (notably Auto-Deliver prompts that took the `missing_transport_runtime` /
    // `transport_runtime_not_initialized` resend path) are delivered instead of
    // sitting in resend until the next restart.
    this._notifyProviderSessionReady();
  }

  /** Install a bounded one-shot handoff; it is rendered message-side only. */
  setPendingHandoff(pack: CrossVendorHandoffPack | undefined): void {
    this._pendingHandoff = pack ?? null;
    this._pendingHandoffReady = undefined;
  }

  /**
   * Register a one-shot redacted recovery note to inject if the first real
   * dispatch outraces an async handoff pack build (or if the build fails).
   */
  setPendingHandoffFallbackNote(note: string | undefined): void {
    this._pendingHandoffFallbackNote = note?.trim() || null;
    this._deliveredHandoffFallbackNote = null;
  }

  /** True when a handoff pack, async pack build, or undelivered fallback note is pending. */
  hasPendingHandoff(): boolean {
    return Boolean(this._pendingHandoff || this._pendingHandoffReady || this._pendingHandoffFallbackNote);
  }

  setPendingHandoffReady(
    ready: Promise<CrossVendorHandoffPack | undefined>,
    providerWaitMs: number = CROSS_VENDOR_HANDOFF_DEFAULTS.providerWaitMs,
  ): void {
    this._pendingHandoffReady = ready;
    this._pendingHandoffWaitMs = Math.max(0, providerWaitMs);
  }

  /** Called once after a provider accepts the turn carrying the handoff. */
  setPendingHandoffConsumedHandler(handler: (() => void) | undefined): void {
    this._onPendingHandoffConsumed = handler;
  }

  /**
   * Send a message to the provider.
   *
   * - If idle: dispatches immediately (starts a new turn).
   * - If busy: enqueues. When the current turn completes, all pending
   *   messages are merged and dispatched as a single turn.
   *
   * Returns 'sent' if dispatched immediately, 'queued' if enqueued.
   */
  send(
    message: string,
    clientMessageId?: string,
    attachments?: TransportAttachment[],
    messagePreamble?: string,
    metadata?: TransportSendMetadata,
  ): 'sent' | 'queued' {
    if (!this._providerSessionId && !this._pendingThreadRotation) {
      throw new Error('TransportSessionRuntime not initialized — call initialize() first');
    }
    // A message sent while a capacity retry is pending is ordinary queued work: it lands behind the retried turn (the activity
    // snapshot reports `capacity_retry`), so the failed turn is never dropped and never sent twice.
    const compactCap = this.effectiveCompactCapability();
    if (isSessionCompactCommandText(message) && compactCap?.execution === 'unsupported') {
      const reason = compactCap.reason?.trim();
      throw new Error(reason || `${this.provider.id} does not support /compact`);
    }

    const resolvedClientMessageId = clientMessageId ?? randomUUID();
    const queueHandoff = metadata?.queueHandoff;
    if (queueHandoff && (
      !queueHandoff.handoffId.trim()
      || queueHandoff.clientMessageId !== resolvedClientMessageId
    )) {
      throw new Error('Transport queue handoff does not match clientMessageId');
    }
    const isAskAnswer = metadata?.askAnswer === true;
    const isAskAsyncAnswer = isAskAnswer && metadata?.askAsyncAnswer === true;
    const allowNonBlockingHumanPreempt = !this.hasActiveTurnWork()
      && this.isManualHumanNonBlockingPreemptCandidate(
        message,
        resolvedClientMessageId,
        metadata,
      );
    const deferForPendingAskQuestion = (this.hasPendingAskQuestion() || metadata?.askQuestionBlocked === true)
      && !this.canBypassPendingAskQuestion(metadata)
      && !allowNonBlockingHumanPreempt;
    const askDeferredInternal = deferForPendingAskQuestion
      && !isAskAnswer
      && (metadata?.activeTurnDeliveryKind !== undefined || metadata?.askDeferredInternal === true);
    const isManualHumanAskEntry = this.isManualHumanAskDeferrableEntry(message, resolvedClientMessageId, metadata);
    const nativeAppendEligible = this.canSupportNativeAppend(message, attachments);
    const effectiveRequestedDeliveryMode = metadata?.deliveryMode
      ?? (!deferForPendingAskQuestion && metadata?.restoreAppendAfterAsk === true && isManualHumanAskEntry
        ? MEMORY_MCP_SEND_DELIVERY_MODES.APPEND
        : undefined);
    const nativeAppendRequested = !deferForPendingAskQuestion
      && effectiveRequestedDeliveryMode === MEMORY_MCP_SEND_DELIVERY_MODES.APPEND
      && nativeAppendEligible;
    const restoreAppendAfterAsk = deferForPendingAskQuestion
      && !askDeferredInternal
      && isManualHumanAskEntry
      && nativeAppendEligible
      && (
        effectiveRequestedDeliveryMode === MEMORY_MCP_SEND_DELIVERY_MODES.APPEND
        || metadata?.restoreAppendAfterAsk === true
      );
    const entry: PendingTransportMessage = {
      clientMessageId: resolvedClientMessageId,
      text: message,
      // Only carry providerText when it actually differs — keeps the common
      // (no-alias) path byte-identical and avoids persisting redundant material.
      ...(metadata?.providerText != null && metadata.providerText !== message
        ? { providerText: metadata.providerText }
        : {}),
      ...(metadata?.aliasAudit ? { aliasAudit: metadata.aliasAudit } : {}),
      ...(metadata?.messageOrigin ? { messageOrigin: metadata.messageOrigin } : {}),
      ...(messagePreamble?.trim() ? { messagePreamble: messagePreamble.trim() } : {}),
      ...(() => {
        const resolvedNodeId = metadata?.targetMachineNodeId?.trim()
          || extractTargetMachineNodeIdFromPreamble(messagePreamble);
        return resolvedNodeId ? { targetMachineNodeId: resolvedNodeId } : {};
      })(),
      ...(attachments?.length ? { attachments } : {}),
      ...(metadata?.sharedActor ? { sharedActor: metadata.sharedActor } : {}),
      ...(() => {
        const hasExplicitIssueSeq = typeof metadata?.authorityIssueSeq === 'number'
          && Number.isFinite(metadata.authorityIssueSeq);
        const isHandoffReplay = Boolean(queueHandoff);
        // Queued/resend replays must carry their original ingress authorityIssueSeq.
        // Never synthesize a brand-new seq (or accept an unprovenaged token) during handoff replay.
        const acceptMetadataAuthorities = !isHandoffReplay || hasExplicitIssueSeq;
        return {
          ...(acceptMetadataAuthorities && metadata?.sharedMachineAuthority
            ? { sharedMachineAuthority: metadata.sharedMachineAuthority }
            : {}),
          ...(acceptMetadataAuthorities && metadata?.ownerMachineAuthority
            ? { ownerMachineAuthority: metadata.ownerMachineAuthority }
            : {}),
          ...(hasExplicitIssueSeq
            ? { authorityIssueSeq: metadata!.authorityIssueSeq }
            : (!isHandoffReplay && (metadata?.sharedMachineAuthority || metadata?.ownerMachineAuthority))
              ? { authorityIssueSeq: allocateTurnAuthorityIssueSeq() }
              : {}),
        };
      })(),
      ...(metadata?.timelineCommitted ? { timelineCommitted: true } : {}),
      ...(metadata?.historyCommitted ? { historyCommitted: true } : {}),
      ...(nativeAppendRequested ? { deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND } : {}),
      ...(!deferForPendingAskQuestion && effectiveRequestedDeliveryMode === MEMORY_MCP_SEND_DELIVERY_MODES.APPEND && !nativeAppendRequested
        ? { appendFallbackReason: metadata?.appendFallbackReason
          ?? (this.hasUnsupportedAppendAttachments(attachments)
            ? TRANSPORT_APPEND_FALLBACK_REASONS.ATTACHMENTS_UNSUPPORTED
            : isDelegationUnsupportedControlText(message)
              ? TRANSPORT_APPEND_FALLBACK_REASONS.CONTROL_UNSUPPORTED
              : TRANSPORT_APPEND_FALLBACK_REASONS.UNSUPPORTED) }
        : metadata?.appendFallbackReason && !deferForPendingAskQuestion
          ? { appendFallbackReason: metadata.appendFallbackReason }
          : {}),
      ...(nativeAppendRequested && metadata?.activeTurnDeliveryKind
        ? { activeTurnDeliveryKind: metadata.activeTurnDeliveryKind }
        : {}),
      ...(typeof metadata?.originSource === 'string' && metadata.originSource.trim()
        ? { originSource: metadata.originSource.trim() }
        : {}),
      ...(metadata?.peerAudit ? { peerAudit: { ...metadata.peerAudit } } : {}),
      ...(metadata?.delegationReply ? { delegationReply: { ...metadata.delegationReply } } : {}),
      ...(metadata?.commandMode ? { commandMode: true as const } : {}),
      ...(isAskAnswer ? { askAnswer: true as const } : {}),
      ...(isAskAsyncAnswer ? { askAsyncAnswer: true as const } : {}),
      ...(typeof metadata?.askToolUseId === 'string' && metadata.askToolUseId.trim()
        ? { askToolUseId: metadata.askToolUseId.trim() }
        : {}),
      ...(typeof metadata?.askQuestionEventId === 'string' && metadata.askQuestionEventId.trim()
        ? { askQuestionEventId: metadata.askQuestionEventId.trim() }
        : {}),
      ...(typeof metadata?.askAnswerCommandId === 'string' && metadata.askAnswerCommandId.trim()
        ? { askAnswerCommandId: metadata.askAnswerCommandId.trim() }
        : {}),
      ...(deferForPendingAskQuestion ? { askQuestionBlocked: true as const } : {}),
      ...(deferForPendingAskQuestion && restoreAppendAfterAsk ? { restoreAppendAfterAsk: true as const } : {}),
      ...(deferForPendingAskQuestion && askDeferredInternal ? { askDeferredInternal: true as const } : {}),
      ...(deferForPendingAskQuestion
        ? {
            askOriginalDeliveryMode: metadata && Object.prototype.hasOwnProperty.call(metadata, 'askOriginalDeliveryMode')
              ? (metadata.askOriginalDeliveryMode ?? null)
              : (metadata?.deliveryMode ?? null),
            askOriginalActiveTurnDeliveryKind: metadata && Object.prototype.hasOwnProperty.call(metadata, 'askOriginalActiveTurnDeliveryKind')
              ? (metadata.askOriginalActiveTurnDeliveryKind ?? null)
              : (metadata?.activeTurnDeliveryKind ?? null),
          }
        : {}),
      ...(metadata?.askQuestionAutoNudge ? { askQuestionAutoNudge: true as const } : {}),
      ...(metadata?.emergency ? { emergency: true as const } : {}),
      ...(metadata?.supervisionReference
        ? { supervisionReference: { ...metadata.supervisionReference } }
        : {}),
      ...(queueHandoff ? { queueHandoff: { ...queueHandoff } } : {}),
      ...(typeof metadata?.collabMessageId === 'string' && metadata.collabMessageId.trim()
        ? { collabMessageId: metadata.collabMessageId.trim() }
        : {}),
      ...(metadata?.quickCollabMirror
        ? (() => {
            const parsed = parseQuickCollabMirrorContext(metadata.quickCollabMirror);
            return parsed ? { quickCollabMirror: parsed } : {};
          })()
        : {}),
      ...(metadata?.quickCollabWakeupCoverage
        ? (() => {
            const parsed = parseQuickCollabWakeupCoverage(metadata.quickCollabWakeupCoverage);
            return parsed ? { quickCollabWakeupCoverage: parsed } : {};
          })()
        : {}),
      ...(metadata?.busyOnlySteering ? { busyOnlySteering: true as const } : {}),
      ...(metadata?.registeredSystemContract
        ? { registeredSystemContract: { ...metadata.registeredSystemContract } }
        : {}),
      ...(metadata?.nonEvictable || metadata?.noExpiry || extractCronScheduleId(metadata?.commandId ?? clientMessageId)
        ? { nonEvictable: true as const }
        : {}),
      ...(metadata?.noExpiry || extractCronScheduleId(metadata?.commandId ?? clientMessageId)
        ? { noExpiry: true as const }
        : {}),
      ...(typeof metadata?.cronOrder === 'number' && Number.isFinite(metadata.cronOrder)
        ? { cronOrder: metadata.cronOrder }
        : {}),
      ...(typeof metadata?.commandId === 'string' && metadata.commandId.trim()
        ? { commandId: metadata.commandId.trim() }
        : {}),
      ...(metadata?.cronRun ? { cronRun: metadata.cronRun } : {}),
    };

    // Revalidate daemon-owned control messages at the last synchronous edge
    // before either direct provider dispatch or durable FIFO admission. The
    // callback admits ordinary traffic, but a heartbeat whose identity or
    // revision changed after scheduling is rejected without touching provider
    // or queue state.
    if (this._pendingDrainAdmission) {
      const admission = normalizeQueueAdmissionDecision(this._pendingDrainAdmission(entry));
      if (admission !== 'authorized') {
        throw new Error(admission === 'retry'
          ? 'transport message authority temporarily unavailable before dispatch'
          : 'transport message authority rejected before dispatch');
      }
    }

    if (isEligibleInteractiveAskGuardEntry(entry)) {
      this._askQuestionNudgeUsedForTurn = false;
    }

    const activity = this.getActivitySnapshot();
    if (entry.busyOnlySteering === true && (
      activity.blockingWorkCount === 0
      || deferForPendingAskQuestion
      || this._pendingThreadRotation
      || this._recoverableRetryTimer !== null
    )) {
      return 'queued';
    }
    if (activity.blockingWorkCount > 0 || deferForPendingAskQuestion || this._pendingThreadRotation || this._recoverableRetryTimer !== null) {
      const existing = this._pendingMessages.find((item) => item.clientMessageId === entry.clientMessageId);
      if (existing) {
        this._queuedViaRuntimeIds.add(entry.clientMessageId);
        if (queueHandoff && !existing.queueHandoff) {
          existing.queueHandoff = { ...queueHandoff };
        }
        if (deferForPendingAskQuestion && !this.canBypassPendingAskQuestion(existing)) {
          this.demoteAskQuestionBlockedEntriesToFifo([existing]);
        }
        if (
          !this.hasPendingAskQuestion()
          && activity.blockingWorkCount === 0
          && this._recoverableRetryTimer === null
          && !this._sending
          && !this._activeTurn
          && !this._pendingThreadRotation
        ) {
          this._drainPending();
        }
        return 'queued';
      }
      const cronSchedule = extractCronScheduleId(entry.commandId ?? entry.clientMessageId);
      const isCronEntry = Boolean(entry.noExpiry || cronSchedule);
      // Persist BEFORE mutating in-memory pending entries or emitting superseded events.
      // For cron idle-wait entries, SQLite failure MUST throw so callers never confirm
      // durable receipt to the server while leaving the old persisted row intact.
      let persistedCancelled = false;
      let persistedSnapshot: QueueSnapshot | undefined;
      let staleCronSuperseded = false;
      let persistedSupersededIds: string[] = [];
      let persistedSupersededCommandByClientId = new Map<string, string>();
      if (entry.queueHandoff) {
        try {
          if (deferForPendingAskQuestion && !this.canBypassPendingAskQuestion(entry)) {
            this.persistAskQuestionDeferral(entry);
          }
        } catch (err) {
          if (isCronEntry) throw err;
          logger.warn({ err, sessionKey: this.sessionKey, clientMessageId: entry.clientMessageId }, 'transport queue sqlite deferral failed; preserving runtime-local queue');
        }
      } else {
        try {
          const persisted = this.enqueueEntryDurably(entry, metadata?.queuePlacement ?? 'normal');
          persistedCancelled = Boolean(persisted.cancelled);
          persistedSnapshot = persisted.queueSnapshot;
          staleCronSuperseded = Boolean(persisted.staleCronSuperseded);
          persistedSupersededIds = persisted.supersededCronClientMessageIds ?? [];
          for (const pair of persisted.supersededCronEntries ?? []) {
            persistedSupersededCommandByClientId.set(pair.clientMessageId, pair.commandId);
          }
        } catch (err) {
          if (isCronEntry) throw err;
          logger.warn({ err, sessionKey: this.sessionKey, clientMessageId: entry.clientMessageId }, 'transport queue sqlite enqueue failed; preserving runtime-local queue');
        }
      }
      if (staleCronSuperseded) {
        this.emitQueueFailureEvent(entry.clientMessageId, 'superseded', 'superseded', persistedSnapshot, entry.commandId);
        return 'queued';
      }
      if (cronSchedule) {
        const supersededInMemory = this._pendingMessages.filter(
          (candidate) => candidate.clientMessageId !== entry.clientMessageId
            && (extractCronScheduleId(candidate.commandId ?? candidate.clientMessageId) === cronSchedule
              || persistedSupersededIds.includes(candidate.clientMessageId)),
        );
        if (supersededInMemory.length > 0 || persistedSupersededIds.length > 0) {
          const commandByClientId = new Map<string, string>(persistedSupersededCommandByClientId);
          for (const candidate of supersededInMemory) {
            if (candidate.commandId && !commandByClientId.has(candidate.clientMessageId)) {
              commandByClientId.set(candidate.clientMessageId, candidate.commandId);
            }
          }
          const supersededIds = new Set([
            ...supersededInMemory.map((candidate) => candidate.clientMessageId),
            ...persistedSupersededIds,
          ]);
          this._pendingMessages = this._pendingMessages.filter(
            (candidate) => !supersededIds.has(candidate.clientMessageId),
          );
          for (const oldId of supersededIds) {
            this._queuedViaRuntimeIds.delete(oldId);
            this.emitQueueFailureEvent(oldId, 'superseded', 'superseded', undefined, commandByClientId.get(oldId));
          }
        }
      }
      this._queuedViaRuntimeIds.add(entry.clientMessageId);
      if (metadata?.queuePlacement === 'front') {
        this._pendingMessages.unshift(entry);
      } else {
        this._pendingMessages.push(entry);
      }
      if (persistedCancelled) {
        this._pendingMessages = this._pendingMessages.filter(
          (candidate) => candidate.clientMessageId !== entry.clientMessageId,
        );
        this._queuedViaRuntimeIds.delete(entry.clientMessageId);
        this.cancelDroppedCollabEntries([entry], 'cancelled_tombstone');
        this.emitQueueFailureEvent(entry.clientMessageId, 'user_cleared', 'cancelled_tombstone', persistedSnapshot);
      }
      this._pendingVersion++;
      if (!deferForPendingAskQuestion && !this._pendingThreadRotation && entry.deliveryMode === MEMORY_MCP_SEND_DELIVERY_MODES.APPEND) {
        if (this._activeDispatchId !== null) {
          if (this._activeDispatchProviderAccepted) {
            this.scheduleActiveAppendFlush(this._activeDispatchId);
          }
        } else if (this.providerSnapshotHasAppendableTurn(activity.providerSnapshot)) {
          // A provider-owned query may legitimately outlive the daemon's
          // tracked dispatch (Claude tool/subagent work is the field case).
          // The active-work snapshot is the authority that made send() queue;
          // use the same durable reservation + native admission path as the
          // manual Append button instead of leaving the row waiting for a
          // dispatch id that will never reappear.
          this.scheduleActiveAppendFlush(null);
        }
      } else if (
        (this._pendingThreadRotation || (deferForPendingAskQuestion && !this.hasPendingAskQuestion()))
        && activity.blockingWorkCount === 0
        && this._recoverableRetryTimer === null
        && !this._sending
        && !this._activeTurn
      ) {
        this._drainPending();
      }
      return 'queued';
    }

    // AG may await its durable native-start barrier before any process/input.
    // Transfer a resend lease through the existing queued-dispatch path: a
    // local idle receipt is not native acceptance and must not finalize it.
    if (this.provider.id === AGY_SDK_PROVIDER_ID && entry.queueHandoff) {
      this._pendingMessages.push(entry);
      this._pendingVersion++;
      this._drainPending();
      return 'queued';
    }

    // Busy-only steering MUST never enter the direct idle-turn dispatch path.
    if (entry.busyOnlySteering === true) {
      return 'queued';
    }

    // Direct sends are rendered by command-handler / resend-drain after
    // runtime.send() returns 'sent'. If this provider-side send later fails
    // recoverably and gets retried from the queue, do not render the same
    // logical clientMessageId a second time during retry drain.
    entry.timelineCommitted = true;

    // N-R8 defense-in-depth (audit 0419d1ac-1f4) — wrap direct dispatch so a
    // synchronous prologue throw inside `_dispatchTurn` (e.g. some future
    // listener regression in `setStatus → _onStatusChange`) cannot leave
    // `_sending` true with no in-flight turn. After C1b isolates
    // `setStatus`, this path's sync prologue rarely throws, but the
    // exception path must reset state and rethrow so the caller's error
    // handling (`command-handler.ts` send try/catch) emits the proper
    // error ack instead of silently looking like a successful send.
    try {
      this._dispatchTurn(message, entry.clientMessageId, attachments, [entry]);
    } catch (err) {
      logger.error(
        { err, providerSessionId: this._providerSessionId, clientMessageId: entry.clientMessageId },
        'runtime.send: _dispatchTurn synchronous prologue threw — rethrowing for caller error path',
      );
      // _dispatchTurn may have partially advanced state before throwing.
      // Reset so the runtime is usable for the next send.
      this._sending = false;
      this._activeTurn = null;
      this.settleActiveDispatchHandoffs(this._activeDispatchEntries, {
        providerStarted: this._activeDispatchProviderStarted,
        providerAccepted: this._activeDispatchProviderAccepted,
        sideEffectEvidence: this._activeDispatchHasSideEffectEvidence,
        abandonIfUnaccepted: true,
        reason: 'sync_dispatch_prologue_failure',
      });
      this._activeDispatchEntries = [];
      this.closeOpenTools('errored', 'provider_error');
      this.clearStalePendingCancelFallbackTimer();
      this._activeDispatchProviderStarted = false;
      this._activeDispatchCancelled = false;
      this.clearActiveDispatchOwner();
      this._activeDispatchStaleRecoveryStarted = false;
      throw err;
    }
    return 'sent';
  }

  /**
   * Deliver one node-to-node MCP message without entering IM.codes' ordinary
   * pending FIFO. An idle target starts a normal turn; a busy target uses the
   * provider's native next-boundary/steer primitive. Providers that cannot
   * append return `unsupported`; the dispatch boundary then preserves the
   * message through the ordinary durable FIFO.
   */
  async appendExternalMessageToActiveTurn(
    message: string,
    clientMessageId: string,
    supervisionReference?: QueueSupervisionReference,
    queueHandoff?: TransportQueueHandoffOwnership,
    privateMetadata?: TransportSendMetadata,
  ): Promise<ExternalAppendResult> {
    if (!this._providerSessionId) return 'stale';
    const blockedByPendingAsk = this.hasPendingAskQuestion() && !this.canBypassPendingAskQuestion(privateMetadata);
    if (!this.hasActiveTurnWork() && !blockedByPendingAsk) {
      try {
        return this.send(message, clientMessageId, undefined, undefined, {
          ...(supervisionReference ? { supervisionReference } : {}),
          ...(queueHandoff ? { queueHandoff } : {}),
          ...privateMetadata,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        });
      } catch (error) {
        return error instanceof Error && error.message.includes('temporarily unavailable') ? 'retry' : 'stale';
      }
    }
    if (blockedByPendingAsk) {
      // Never inject external/daemon/inter-session/cron traffic (or unrelated
      // async-card replies on blocking providers) into a turn awaiting an open
      // interactive question, and never return 'unsupported' (which callers treat
      // as a cancel-and-preempt trigger).
      // Enqueue durably in plain FIFO (never APPEND) so it stays queued until the turn ends.
      // For queueHandoff replays, preserve the original row's APPEND identity and
      // timelineCommitted flag so later preservation/retries never see a fake conflict.
      return this.send(message, clientMessageId, undefined, undefined, {
        ...privateMetadata,
        ...(privateMetadata?.askAnswer !== true ? { askDeferredInternal: true as const } : {}),
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
        ...(queueHandoff
          ? { askOriginalDeliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND }
          : {}),
        ...(privateMetadata?.timelineCommitted ? { timelineCommitted: true } : {}),
        ...(supervisionReference ? { supervisionReference } : {}),
        ...(queueHandoff ? { queueHandoff } : {}),
      });
    }
    if (this.provider.capabilities.activeDelegationNotification
        !== AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE
      || !this.provider.notifyActiveDelegation) {
      return 'unsupported';
    }
    // Always stage through the same durable queue used by the human Append
    // mode.  This preserves A -> B -> C order across both context assembly and
    // provider-specific bootstrap.  The provider is touched only after its
    // send-start Promise proves A was accepted; an unsupported provider was
    // rejected above and therefore never gets a misleading append receipt.
    const staged = this.send(message, clientMessageId, undefined, undefined, {
      ...privateMetadata,
      ...(privateMetadata?.timelineCommitted ? { timelineCommitted: true } : {}),
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      activeTurnDeliveryKind: privateMetadata?.activeTurnDeliveryKind
        ?? PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.MCP_MESSAGE,
      ...(supervisionReference ? { supervisionReference } : {}),
      ...(queueHandoff ? { queueHandoff } : {}),
    });
    // This is durable daemon admission, not proof that the provider accepted
    // the append. The delivery fact settles that separate irreversible edge.
    return staged;
  }

  /**
   * Strictly busy-only native active-turn steering (e.g. live Quick-Collab
   * outbound updates). NEVER starts a new turn on an idle session, skips when
   * blocked by an interactive ask_question, and discards cleanly if the active
   * turn finishes before provider append admission.
   */
  steerActiveTurnIfBusy(
    message: string,
    clientMessageId: string,
    privateMetadata?: TransportSendMetadata,
  ): 'staged' | 'idle' | 'blocked_by_ask' | 'unsupported' {
    if (!this._providerSessionId || !this.hasActiveTurnWork()) return 'idle';
    if (this.hasPendingAskQuestion()) return 'blocked_by_ask';
    if (this.provider.capabilities.activeDelegationNotification
        !== AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE
      || !this.provider.notifyActiveDelegation) {
      return 'unsupported';
    }
    this.send(message, clientMessageId, undefined, undefined, {
      ...privateMetadata,
      timelineCommitted: true,
      historyCommitted: true,
      busyOnlySteering: true,
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      activeTurnDeliveryKind: privateMetadata?.activeTurnDeliveryKind
        ?? PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.MCP_MESSAGE,
    });
    return 'staged';
  }

  private persistAskQuestionDeferral(entry: PendingTransportMessage): void {
    try {
      getTransportQueueStore().markAskQuestionDeferred(
        this.sessionKey,
        entry.clientMessageId,
        this.queueRecipient ?? null,
        entry.restoreAppendAfterAsk || entry.askDeferredInternal
          ? {
              ...(entry.restoreAppendAfterAsk ? { restoreAppendAfterAsk: true } : {}),
              ...(entry.askDeferredInternal ? { askDeferredInternal: true } : {}),
            }
          : undefined,
      );
    } catch (err) {
      logger.warn(
        { err, sessionKey: this.sessionKey, clientMessageId: entry.clientMessageId },
        'transport queue sqlite ask-question deferral update failed; preserving runtime-local FIFO demotion',
      );
    }
  }

  private demoteAskQuestionBlockedEntriesToFifo(entries: readonly PendingTransportMessage[]): void {
    let mutated = false;
    for (const entry of entries) {
      if (this.canBypassPendingAskQuestion(entry)) continue;
      const isHumanDeferrable = this.isManualHumanAskDeferrableEntry(entry.text, entry.clientMessageId, entry);
      const shouldRestoreAppend = isHumanDeferrable
        && this.canSupportNativeAppend(entry.text, entry.attachments)
        && (entry.deliveryMode === MEMORY_MCP_SEND_DELIVERY_MODES.APPEND || entry.restoreAppendAfterAsk === true);
      const shouldMarkInternal = entry.askDeferredInternal === true
        || (entry.activeTurnDeliveryKind !== undefined && entry.askAnswer !== true);
      const needsOriginalSnapshot = !Object.prototype.hasOwnProperty.call(entry, 'askOriginalDeliveryMode');
      const capturedOriginalMode = needsOriginalSnapshot ? (entry.deliveryMode ?? null) : entry.askOriginalDeliveryMode;
      const capturedOriginalKind = needsOriginalSnapshot
        ? (entry.activeTurnDeliveryKind ?? null)
        : entry.askOriginalActiveTurnDeliveryKind;
      const needsUpdate = entry.deliveryMode === MEMORY_MCP_SEND_DELIVERY_MODES.APPEND
        || entry.activeTurnDeliveryKind !== undefined
        || entry.askQuestionBlocked !== true
        || needsOriginalSnapshot
        || (shouldRestoreAppend && entry.restoreAppendAfterAsk !== true)
        || (shouldMarkInternal && entry.askDeferredInternal !== true);
      delete entry.deliveryMode;
      delete entry.activeTurnDeliveryKind;
      entry.askQuestionBlocked = true;
      if (needsOriginalSnapshot) {
        entry.askOriginalDeliveryMode = capturedOriginalMode ?? null;
        entry.askOriginalActiveTurnDeliveryKind = capturedOriginalKind ?? null;
      }
      if (shouldRestoreAppend) {
        entry.restoreAppendAfterAsk = true;
      }
      if (shouldMarkInternal) {
        entry.askDeferredInternal = true;
      }
      const live = this._pendingMessages.find((item) => item.clientMessageId === entry.clientMessageId);
      if (live && live !== entry) {
        delete live.deliveryMode;
        delete live.activeTurnDeliveryKind;
        live.askQuestionBlocked = true;
        if (needsOriginalSnapshot) {
          live.askOriginalDeliveryMode = capturedOriginalMode ?? null;
          live.askOriginalActiveTurnDeliveryKind = capturedOriginalKind ?? null;
        }
        if (shouldRestoreAppend) {
          live.restoreAppendAfterAsk = true;
        }
        if (shouldMarkInternal) {
          live.askDeferredInternal = true;
        }
      }
      if (needsUpdate) {
        mutated = true;
        this.persistAskQuestionDeferral(entry);
      }
    }
    if (mutated) {
      this._pendingVersion++;
    }
    if (
      !this.hasPendingAskQuestion()
      && !this.hasActiveTurnWork()
      && this._recoverableRetryTimer === null
      && !this._sending
      && !this._activeTurn
      && this._pendingMessages.length > 0
    ) {
      if (!this.releaseAskQuestionBlockedHumanEntries({ drainReason: 'ask-question-demoted-idle' })) {
        this.drainPendingIfNoActiveTurn('ask-question-demoted-idle');
      }
    }
  }

  private enqueueDelegationNotificationForPendingAskQuestion(
    notification: ProviderDelegationNotification,
  ): AgentDelegationNotificationResult {
    try {
      const disposition = this.send(
        notification.text,
        notification.notificationId,
        undefined,
        undefined,
        {
          timelineCommitted: true,
          historyCommitted: true,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
          askQuestionBlocked: true,
          delegationReply: { delegationId: notification.delegationId },
        },
      );
      if (disposition === 'sent') return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
      if (disposition === 'queued') return AGENT_DELEGATION_NOTIFICATION_RESULTS.QUEUED;
    } catch (error) {
      logger.warn(
        { error, sessionKey: this.sessionKey, delegationId: notification.delegationId, notificationId: notification.notificationId },
        'delegation notification durable FIFO admission failed during pending ask_question',
      );
    }
    return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
  }

  /**
   * Deliver a completed delegation without cancelling or joining the ordinary
   * FIFO. Busy sessions use the provider's active-turn notification primitive;
   * idle sessions start one private continuation turn. A busy race is returned
   * as stale so the durable delegation outbox can retry against fresh state.
   */
  async deliverDelegationNotification(
    notification: ProviderDelegationNotification,
  ): Promise<AgentDelegationNotificationResult> {
    if (!this._providerSessionId || this._pendingThreadRotation) return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;

    const existingAdmission = this._activeDelegationNotificationAdmissions.get(notification.notificationId);
    if (existingAdmission) {
      if (!sameDelegationNotification(existingAdmission.notification, notification)) {
        logger.warn({
          sessionKey: this.sessionKey,
          notificationId: notification.notificationId,
        }, 'active delegation notification id was reused with different immutable content');
        return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
      }
      const existingOutcome = await withTimeoutOutcome(
        existingAdmission.promise,
        DEFAULT_ACTIVE_DELEGATION_NOTIFICATION_TIMEOUT_MS,
      );
      if (existingOutcome.timedOut) return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
      if (existingOutcome.value === AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED
        || existingOutcome.value === AGENT_DELEGATION_NOTIFICATION_RESULTS.QUEUED) {
        return existingOutcome.value;
      }
      if (this._activeDelegationNotificationAdmissions.get(notification.notificationId) === existingAdmission) {
        this._activeDelegationNotificationAdmissions.delete(notification.notificationId);
      }
      // The previous admission reached a terminal non-delivery result. It is
      // now safe for this same invocation to retry against current runtime
      // state, including the ordinary idle continuation path below.
    }

    if (this.hasPendingAskQuestion()) {
      return this.enqueueDelegationNotificationForPendingAskQuestion(notification);
    }

    if (this.hasActiveTurnWork()) {
      if (this.provider.capabilities.activeDelegationNotification
          !== AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE
        || !this.provider.notifyActiveDelegation) {
        return AGENT_DELEGATION_NOTIFICATION_RESULTS.UNSUPPORTED;
      }
      // Runtime ownership starts before the provider has admitted the original
      // prompt. Never launch a non-cancellable notify Promise in that window:
      // timing it out locally while it later succeeds is a duplicate-delivery
      // bug. The durable delegation outbox will retry once send-start resolves.
      if (this._activeDispatchId !== null && !this._activeDispatchProviderAccepted) {
        return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
      }
      this.pruneActiveDelegationNotificationAdmissions(
        MAX_ACTIVE_DELEGATION_NOTIFICATION_ADMISSIONS - 1,
      );
      if (this._activeDelegationNotificationAdmissions.size
          >= MAX_ACTIVE_DELEGATION_NOTIFICATION_ADMISSIONS) {
        logger.warn({
          sessionKey: this.sessionKey,
          notificationId: notification.notificationId,
          pendingAdmissions: this._activeDelegationNotificationAdmissions.size,
        }, 'active delegation notification admission limit reached; retaining durable retry');
        return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
      }
      const providerNotification: ProviderDelegationNotification = {
          ...notification,
          deliveryKind: PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.DELEGATION_REPLY,
      };
      const preAdmissionAskSeq = this._askQuestionOpenedSeq;
      const admission = Promise.resolve().then(() => {
        if (this.hasPendingAskQuestion() || this._askQuestionOpenedSeq !== preAdmissionAskSeq) {
          return this.enqueueDelegationNotificationForPendingAskQuestion(notification);
        }
        if (!this._providerSessionId
          || this._pendingThreadRotation
          || !this.hasActiveTurnWork()) {
          return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
        }
        return this.provider.notifyActiveDelegation!(
          this._providerSessionId,
          providerNotification,
        );
      });
      const trackedAdmission: ActiveDelegationNotificationAdmission = {
        notification: { ...notification },
        promise: admission,
        status: 'pending',
      };
      this._activeDelegationNotificationAdmissions.set(notification.notificationId, trackedAdmission);
      void admission.then((result) => {
        if (this._activeDelegationNotificationAdmissions.get(notification.notificationId) !== trackedAdmission) return;
        if (result === AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED) {
          trackedAdmission.status = 'delivered';
          this.pruneActiveDelegationNotificationAdmissions();
        } else {
          this._activeDelegationNotificationAdmissions.delete(notification.notificationId);
        }
      }, () => {
        if (this._activeDelegationNotificationAdmissions.get(notification.notificationId) === trackedAdmission) {
          this._activeDelegationNotificationAdmissions.delete(notification.notificationId);
        }
      });
      const outcome = await withTimeoutOutcome(
        admission,
        DEFAULT_ACTIVE_DELEGATION_NOTIFICATION_TIMEOUT_MS,
      );
      // Admission must be a short control-plane operation. A provider adapter
      // that never settles used to pin the delegation_reply MCP call forever;
      // report stale so the durable delegation outbox retries the SAME
      // notification id instead of requiring the user to Stop the session.
      if (outcome.timedOut) {
        logger.warn({
          providerSessionId: this._providerSessionId,
          notificationId: notification.notificationId,
          timeoutMs: DEFAULT_ACTIVE_DELEGATION_NOTIFICATION_TIMEOUT_MS,
        }, 'active delegation notification admission timed out; scheduling durable retry');
        return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
      }
      const result = outcome.value;
      if (result === AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE
        && (this.hasPendingAskQuestion() || this._askQuestionOpenedSeq !== preAdmissionAskSeq)) {
        return this.enqueueDelegationNotificationForPendingAskQuestion(notification);
      }
      if (result !== AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE || this.hasActiveTurnWork()) {
        return result;
      }
    }

    const disposition = this.send(
      notification.text,
      notification.notificationId,
      undefined,
      undefined,
      {
        timelineCommitted: true,
        historyCommitted: true,
        delegationReply: { delegationId: notification.delegationId },
      },
    );
    if (disposition === 'sent') return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
    if (disposition === 'queued' && (
      this.hasPendingAskQuestion()
      || this._pendingMessages.some((entry) => entry.clientMessageId === notification.notificationId && entry.askQuestionBlocked === true)
    )) {
      return AGENT_DELEGATION_NOTIFICATION_RESULTS.QUEUED;
    }

    // A provider callback may have made the runtime busy between the awaited
    // native attempt and the idle fallback. Never leave this private reply in
    // the ordinary user FIFO.
    this.removePendingMessage(notification.notificationId);
    return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
  }

  private pruneActiveDelegationNotificationAdmissions(
    limit = MAX_ACTIVE_DELEGATION_NOTIFICATION_ADMISSIONS,
  ): void {
    if (this._activeDelegationNotificationAdmissions.size <= limit) return;
    for (const [notificationId, admission] of this._activeDelegationNotificationAdmissions) {
      if (this._activeDelegationNotificationAdmissions.size <= limit) break;
      // Pending admissions are irreversible-capable writes. Never evict one
      // merely to satisfy a bound; reject new work until it reaches terminal.
      if (admission.status === 'delivered') {
        this._activeDelegationNotificationAdmissions.delete(notificationId);
      }
    }
  }

  /**
   * Insert selected ordinary queued messages at the provider's next safe
   * in-turn boundary. Providers receive an explicit queued-message delivery
   * kind so they never mistake this user action for a preemptive delegation
   * reply. Queue ids and tombstones remain retained for exactly-once UI
   * reconciliation. Unsupported providers fail closed and keep the FIFO.
   */
  async appendPendingMessagesToActiveTurn(
    clientMessageIds: string[],
    notificationId: string,
    deliveryKind: ProviderActiveTurnDeliveryKind = PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.QUEUED_MESSAGE,
    options: { allowDispatchAsNewTurn?: boolean } = {},
  ): Promise<AppendQueuedMessagesResult> {
    const ids = [...new Set(clientMessageIds.map((id) => id.trim()).filter(Boolean))];
    if (ids.length === 0) return { status: 'not_found' };
    if (!this._providerSessionId && !this._pendingThreadRotation) return { status: 'stale' };
    if (!this.hasActiveTurnWork()) {
      // No turn is actually running — it already settled (completion, error,
      // send-start timeout, stop, provider crash/restart) by the time this
      // append reached the runtime. `allowDispatchAsNewTurn` is opt-in and set
      // only by the EXTERNAL command-handler entry point: per the
      // session-level queue contract, an explicit user append/append-all must
      // never error out and leave the queue stuck, so dispatch the pending
      // queue as a fresh turn instead of reporting a stale "already finished"
      // failure. The INTERNAL scheduled active-append-flush loop
      // (flushAcceptedProviderActiveAppends) calls this same method with its
      // own careful authority/ownership checks and must keep its existing
      // "stale means defer to the normal idle-drain path" behavior unchanged
      // — it must not force an immediate out-of-turn dispatch.
      if (options.allowDispatchAsNewTurn) {
        if (this._drainPending()) {
          return { status: 'dispatched_as_new_turn' };
        }
        return { status: 'deferred' };
      }
      return { status: this._pendingThreadRotation ? 'deferred' : 'stale' };
    }
    if (this._pendingThreadRotation) {
      return { status: 'deferred' };
    }
    if (this.provider.capabilities.activeDelegationNotification
        !== AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE
      || !this.provider.notifyActiveDelegation) {
      return { status: 'unsupported' };
    }

    const idSet = new Set(ids);
    const capturedTurnSnapshot = {
      providerSessionId: this._providerSessionId,
      activeDispatchId: this._activeDispatchId,
      activeTurn: this._activeTurn,
      activityGeneration: this._activityGeneration,
    };
    let originalQueue = [...this._pendingMessages];
    let selected = originalQueue.filter((entry) => idSet.has(entry.clientMessageId));
    if (selected.length !== ids.length) return { status: 'not_found' };

    const revalActors = this.collectCloudDocsActorsNeedingAppendRevalidation(selected);
    if (revalActors.size > 0) {
      const revalOutcome = await this.revalidateCloudDocsActorsForAppend(revalActors, capturedTurnSnapshot);
      if (revalOutcome) return revalOutcome;
      if (this._pendingThreadRotation) return { status: 'deferred' };
      if (!this.matchesActiveTurnSnapshot(capturedTurnSnapshot)) {
        return { status: this._pendingThreadRotation ? 'deferred' : 'stale' };
      }

      // Re-read the pending queue after async re-verification so withdrawals, edits,
      // or queue resets that arrived during network I/O are never overwritten.
      originalQueue = [...this._pendingMessages];
      selected = originalQueue.filter((entry) => idSet.has(entry.clientMessageId));
      if (selected.length !== ids.length) return { status: 'not_found' };
    }
    // Preserve verbatim command boundaries without turning one command into
    // head-of-line blocking for every selected row. Each sub-batch uses this
    // same reservation/admission primitive and re-reads current authority and
    // content. Publish a confirmed side effect immediately: later rejection,
    // withdrawal, timeout or Stop must never replay already-admitted ids.
    const needsOwnAdmission = (entry: PendingTransportMessage): boolean => entry.commandMode === true
      || Boolean(entry.cronRun)
      || isDelegationUnsupportedControlText(entry.text)
      || this.hasUnsupportedAppendAttachments(entry.attachments)
      || !this.canAppendEntriesToCurrentThread([entry]);
    const appendActivitySplit = this.hostCollabActivitySplitFn(selected);
    if (selected.length > 1 && (selected.some(needsOwnAdmission) || appendActivitySplit !== undefined)) {
      let remaining = selected;
      const delivered: PendingTransportMessage[] = [];
      const deliveryFacts: QueueDeliveryFact[] = [];
      let failure: Exclude<AppendQueuedMessagesResult, { status: 'delivered' }> | undefined;
      while (remaining.length > 0) {
        if (!this.matchesActiveTurnSnapshot(capturedTurnSnapshot)) {
          return { status: this._pendingThreadRotation ? 'deferred' : 'stale' };
        }
        const batch = takeDrainBatch(remaining, needsOwnAdmission, appendActivitySplit);
        remaining = remaining.slice(batch.length);
        const result = await this.appendPendingMessagesToActiveTurn(
          batch.map((entry) => entry.clientMessageId),
          `${notificationId}:${batch[0]!.clientMessageId}`, deliveryKind, options,
        );
        if (result.status === 'delivered') {
          this.publishAcceptedAppend(result);
          delivered.push(...result.entries);
          deliveryFacts.push(...result.deliveryFacts);
        } else {
          failure ??= result;
          this.recordActiveAppendFallback(batch, result.status);
        }
      }
      // A partial admission is NOT success for the entire selection. Accepted
      // rows already have facts; the rejection and snapshot keep only the
      // remaining rows visible and retryable.
      if (failure) return failure;
      return { status: 'delivered', projectionCommitted: true, entries: delivered, deliveryFacts,
        queueSnapshot: getTransportQueueStore().readSnapshotForRecipient(this.sessionKey, this.queueRecipient ?? null) };
    }
    // Authority can change while an APPEND waits behind an active provider
    // turn. Revalidate before handoff reservation/provider admission and drop
    // only the stale control rows. A distinct status lets the automatic flush
    // continue to the next valid FIFO entry instead of parking it behind a
    // removed head.
    const decisions = this._pendingDrainAdmission
      ? selected.map((entry) => ({
          entry,
          admission: normalizeQueueAdmissionDecision(this._pendingDrainAdmission!(entry)),
        }))
      : selected.map((entry) => ({ entry, admission: 'authorized' as const }));
    for (const { entry, admission } of decisions) {
      if (admission !== 'retry') this._pendingAuthorityRetryAttempts.delete(entry.clientMessageId);
    }
    const retryEntries = decisions.filter(({ admission }) => admission === 'retry').map(({ entry }) => entry);
    if (retryEntries.length > 0) {
      // Authority storage/runtime visibility may converge on a later tick. Keep
      // the durable rows byte-for-byte, schedule bounded backoff, and let the
      // append flush examine later rows instead of creating head-of-line lock.
      this.schedulePendingAuthorityRetry(retryEntries);
      return { status: 'retry' };
    }
    const rejected = decisions.filter(({ admission }) => admission === 'stale');
    if (rejected.length > 0) {
      for (const { entry } of rejected) this.removePendingMessage(entry.clientMessageId);
      return { status: 'rejected' };
    }
    if (selected.some((entry) => this.hasUnsupportedAppendAttachments(entry.attachments))) {
      return { status: 'attachments_unsupported' };
    }
    if (selected.some((entry) => isDelegationUnsupportedControlText(entry.text))) {
      return { status: 'control_unsupported' };
    }
    if (!this.canAppendEntriesToCurrentThread(selected)) {
      if (this.hasPendingAskQuestion() && !selected.every((entry) => this.canBypassPendingAskQuestion(entry))) {
        this.demoteAskQuestionBlockedEntriesToFifo(selected);
      }
      return { status: 'deferred' };
    }
    if (!this.matchesActiveTurnSnapshot(capturedTurnSnapshot)) {
      return { status: this._pendingThreadRotation ? 'deferred' : 'stale' };
    }
    const providerSessionId = this._providerSessionId;
    if (!providerSessionId) {
      return { status: this._pendingThreadRotation ? 'deferred' : 'stale' };
    }

    const store = getTransportQueueStore();
    // Some rows arrive from drainResend with an already-committed lease.  Adopt
    // those exact capabilities and reserve only ordinary runtime-created rows.
    // A mixed append may therefore own several handoff ids; release/finalize is
    // always grouped by the id that actually owns each clientMessageId.
    const reservationGroups = new Map<string, string[]>();
    const addReservation = (handoffId: string, clientMessageId: string): void => {
      reservationGroups.set(handoffId, [
        ...(reservationGroups.get(handoffId) ?? []),
        clientMessageId,
      ]);
    };
    for (const entry of selected) {
      if (entry.queueHandoff) addReservation(entry.queueHandoff.handoffId, entry.clientMessageId);
    }
    const unreserved = selected.filter((entry) => !entry.queueHandoff);
    if (unreserved.length > 0) {
      const handoffs = store.markHandoffInFlight(
        this.sessionKey, unreserved.map((entry) => entry.clientMessageId), undefined, undefined,
        this.queueRecipient ?? null,
      );
      if (handoffs.length !== unreserved.length) {
        const acquiredHandoffId = handoffs[0]?.handoffId;
        if (acquiredHandoffId) {
          store.releaseHandoff(
            this.sessionKey,
            acquiredHandoffId,
            handoffs.map((entry) => entry.entry.clientMessageId),
          );
        }
        return { status: 'not_found' };
      }
      for (const handoff of handoffs) {
        addReservation(handoff.handoffId, handoff.entry.clientMessageId);
      }
    }
    const reservedVersion = this._pendingVersion + 1;
    this._pendingMessages = originalQueue.filter((entry) => !idSet.has(entry.clientMessageId));
    this._pendingVersion = reservedVersion;

    const restoreReservation = (): void => {
      if (this._pendingVersion === reservedVersion) {
        this._pendingMessages = originalQueue;
      } else {
        const originalIds = new Set(originalQueue.map((entry) => entry.clientMessageId));
        const entriesAddedWhileAwaitingAdmission = this._pendingMessages.filter(
          (entry) => !originalIds.has(entry.clientMessageId),
        );
        // Restore reserved rows in their original positions, while preserving
        // edits/withdrawals of unreserved rows and later arrivals. Restoring
        // the whole original array resurrected a user withdrawal.
        const currentById = new Map(this._pendingMessages.map((entry) => [entry.clientMessageId, entry]));
        this._pendingMessages = [
          ...originalQueue.flatMap((entry) => idSet.has(entry.clientMessageId)
            ? [entry] : (currentById.has(entry.clientMessageId) ? [currentById.get(entry.clientMessageId)!] : [])),
          ...entriesAddedWhileAwaitingAdmission,
        ];
      }
      for (const [handoffId, clientMessageIds] of reservationGroups) {
        try {
          const snapshot = store.releaseHandoff(this.sessionKey, handoffId, clientMessageIds);
          this._pendingVersion = Math.max(this._pendingVersion + 1, snapshot.pendingMessageVersion);
          for (const entry of selected) {
            if (entry.queueHandoff?.handoffId === handoffId) delete entry.queueHandoff;
          }
        } catch (error) {
          this._pendingVersion++;
          logger.warn(
            { error, sessionKey: this.sessionKey, handoffId, clientMessageIds },
            'active-turn queue append handoff release failed',
          );
        }
      }
    };

    const appendTimestamp = Date.now();
    const preAdmissionOutputSeq = this._providerOutputSeq;
    const preAdmissionProviderSessionId = this._providerSessionId;
    const preAdmissionDispatchId = this._activeDispatchId;
    const preAppendScrubGen = this._turnAuthorityScrubGeneration;
    const preAppendFence = captureTurnAuthorityFence();
    if (!this.canAppendEntriesToCurrentThread(selected)) {
      restoreReservation();
      if (this.hasPendingAskQuestion() && !selected.every((entry) => this.canBypassPendingAskQuestion(entry))) {
        this.demoteAskQuestionBlockedEntriesToFifo(selected);
      }
      return { status: 'deferred' };
    }
    const preAdmissionAskSeq = this._askQuestionOpenedSeq;
    const inFlightAppendId = ++this._nextInFlightActiveAppendId;
    this._inFlightActiveAppends.set(inFlightAppendId, selected);
    const appendTargetPreamble = selected
      .map((entry) => extractTargetMachinePreamble(entry.messagePreamble)
        ?? (entry.targetMachineNodeId ? buildTargetMachinePreamble({ nodeId: entry.targetMachineNodeId }) : undefined))
      .find(Boolean);
    const appendWakeupCoverage = this.mergeWakeupCoverages(selected);
    const appendHostActivity = this.shouldInjectHostCollabActivity(selected)
      ? prepareQuickCollabHostActivityPreamble(
          this.sessionKey,
          appendWakeupCoverage
            ? {
                excludeMessageIds: appendWakeupCoverage.messageIds,
                excludeCorrelationIds: appendWakeupCoverage.correlationIds,
              }
            : undefined,
        )
      : undefined;
    const appendBodyText = selected.map((entry) => entry.providerText ?? entry.text).join('\n\n');
    const appendText = [appendTargetPreamble, appendHostActivity?.text, appendBodyText]
      .filter(Boolean)
      .join('\n\n');
    let admission: AgentDelegationNotificationResult;
    try {
      admission = await this.provider.notifyActiveDelegation(providerSessionId, {
        notificationId,
        delegationId: deliveryKind === PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.MCP_MESSAGE
          ? `mcp-append:${notificationId}`
          : `queue-append:${notificationId}`,
        sourceSessionName: this.sessionKey,
        text: appendText,
        deliveryKind,
      });
    } catch (error) {
      this._inFlightActiveAppends.delete(inFlightAppendId);
      if (this.didTurnAuthorityScrubAcross(preAppendScrubGen, preAppendFence)) {
        for (const entry of selected) this.scrubEntryTurnAuthorities(entry);
      }
      restoreReservation();
      throw error;
    }
    this._inFlightActiveAppends.delete(inFlightAppendId);
    if (this.didTurnAuthorityScrubAcross(preAppendScrubGen, preAppendFence)) {
      for (const entry of selected) this.scrubEntryTurnAuthorities(entry);
    }
    if (admission !== AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED) {
      restoreReservation();
      if ((this.hasPendingAskQuestion() || this._askQuestionOpenedSeq !== preAdmissionAskSeq)
        && !selected.every((entry) => this.canBypassPendingAskQuestion(entry))) {
        this.demoteAskQuestionBlockedEntriesToFifo(selected);
        return { status: 'deferred' };
      }
      if (admission === AGENT_DELEGATION_NOTIFICATION_RESULTS.UNSUPPORTED) return { status: 'unsupported' };
      // The provider says there is no turn to append to. The session-level
      // queue is not tied to any one turn: for the external (user-initiated)
      // entry point, send it as a fresh turn instead of failing. Tool-call
      // entries cannot outlive their turn (see recordToolActivity), so if this
      // runtime holds no dispatch of its own the drain is not blocked. The
      // internal scheduled flush does not opt in and keeps its "stale means
      // defer to the idle drain" behavior.
      if (options.allowDispatchAsNewTurn) {
        if (this._drainPending()) return { status: 'dispatched_as_new_turn' };
        // Still blocked: this runtime owns a dispatch that has not settled. Its
        // terminal callback drains the untouched FIFO, so report a hand-off to
        // the queue rather than an error.
        if (this.hasLocalDispatchInFlight()) return { status: 'deferred' };
      }
      return { status: 'stale' };
    }

    // The provider took these messages INTO the running turn: record who spoke, so the turn's origin includes them from now on.
    if (!selected.every(isEligibleInteractiveAskGuardEntry)) {
      this._activeTurnSawIneligibleAppend = true;
    }
    {
      const appended = this._appendedTurnOrigins;
      const sameTurn = appended !== null && (
        appended.dispatchId !== null
          ? appended.dispatchId === this._activeDispatchId
          : appended.turn !== null && appended.turn === this._activeTurn
      );
      const kept = sameTurn ? appended.entries : [];
      this._appendedTurnOrigins = {
        dispatchId: this._activeDispatchId,
        turn: this._activeTurn,
        entries: [
          ...kept,
          ...selected.map((entry) => ({
            ...(entry.sharedActor ? { sharedActor: entry.sharedActor } : {}),
            ...(entry.sharedMachineAuthority ? { sharedMachineAuthority: entry.sharedMachineAuthority } : {}),
            ...(entry.ownerMachineAuthority ? { ownerMachineAuthority: entry.ownerMachineAuthority } : {}),
            ...(typeof entry.authorityIssueSeq === 'number' ? { authorityIssueSeq: entry.authorityIssueSeq } : {}),
            ...(entry.clientMessageId ? { clientMessageId: entry.clientMessageId } : {}),
            ...(typeof entry.text === 'string' ? { text: entry.text } : {}),
            ...(entry.messageOrigin ? { messageOrigin: entry.messageOrigin } : {}),
            ...(entry.originSource ? { originSource: entry.originSource } : {}),
            ...(entry.peerAudit ? { peerAudit: entry.peerAudit } : {}),
            ...(entry.delegationReply ? { delegationReply: entry.delegationReply } : {}),
            ...(entry.supervisionReference ? { supervisionReference: entry.supervisionReference } : {}),
            ...(entry.commandMode ? { commandMode: entry.commandMode } : {}),
            ...(entry.askQuestionAutoNudge ? { askQuestionAutoNudge: entry.askQuestionAutoNudge } : {}),
            ...(entry.askAnswer ? { askAnswer: entry.askAnswer } : {}),
            ...(entry.askAsyncAnswer ? { askAsyncAnswer: entry.askAsyncAnswer } : {}),
            ...(entry.askDeferredInternal ? { askDeferredInternal: entry.askDeferredInternal } : {}),
          })),
        ],
      };
      this.notifyTurnAdmitted();
      if (selected.some((entry) => entry.originSource !== ADVISORY_COUNCIL_L1_SOURCE)) {
        this._activeDispatchOriginSource = undefined;
        deactivateSilentDriftAdvisorTurn(this.sessionKey);
      }
      if (selected.some(isUserTriggeredTurnEntry)) {
        this._lastTurnUserTriggered = true;
      }
      appendHostActivity?.commit();
      this.commitWakeupCoverages(selected);
    }

    if (
      this._providerOutputSeq === preAdmissionOutputSeq
      && this._providerSessionId === preAdmissionProviderSessionId
      && (preAdmissionDispatchId === null || this._activeDispatchId === preAdmissionDispatchId)
    ) {
      const trackedIds = new Set(this._unacknowledgedActiveAppends.map((item) => item.entry.clientMessageId));
      for (const entry of selected) {
        if (trackedIds.has(entry.clientMessageId)) continue;
        const clone: PendingTransportMessage = {
          ...entry,
          timelineCommitted: true,
          historyCommitted: true,
        };
        delete clone.deliveryMode;
        delete clone.activeTurnDeliveryKind;
        delete clone.queueHandoff;
        delete clone.appendFallbackReason;
        this._unacknowledgedActiveAppends.push({ entry: clone, appendedAt: appendTimestamp });
        trackedIds.add(entry.clientMessageId);
      }
    }

    // Provider acceptance is irreversible, but queue finalization/history
    // persistence can still fail or the daemon can crash before either runs.
    // Record the acceptance while the exact handoff ids are still known. On a
    // restart, rehydrate skips the tombstoned ids and reconciliation removes
    // the old handoff rows instead of replaying an already-sent message.
    for (const clientMessageId of selected.map((entry) => entry.clientMessageId)) {
      try {
        store.recordDeliveryTombstone(
          this.sessionKey,
          clientMessageId,
          notificationId,
          undefined,
          this.queueRecipient ?? null,
        );
      } catch (error) {
        // Keep the accepted provider turn successful; finalize/reconcile below
        // remains the normal path and this warning makes the crash window
        // observable when SQLite is unavailable.
        logger.warn(
          { error, sessionKey: this.sessionKey, clientMessageId, notificationId },
          'transport queue acceptance tombstone failed after active-turn append',
        );
      }
    }

    const historyEntries = selected.filter((entry) => !entry.historyCommitted);
    if (historyEntries.length > 0) {
      const historyBody = historyEntries.map((entry) => entry.providerText ?? entry.text).join('\n\n');
      const historyTargetPreamble = historyEntries
        .map((entry) => extractTargetMachinePreamble(entry.messagePreamble)
          ?? (entry.targetMachineNodeId ? buildTargetMachinePreamble({ nodeId: entry.targetMachineNodeId }) : undefined))
        .find(Boolean);
      this._history.push({
        id: randomUUID(),
        sessionId: providerSessionId,
        kind: 'text',
        role: 'user',
        content: historyTargetPreamble ? `${historyTargetPreamble}\n\n${historyBody}` : historyBody,
        timestamp: Date.now(),
        status: 'complete',
      });
      for (const entry of historyEntries) entry.historyCommitted = true;
    }

    const selectedIds = selected.map((entry) => entry.clientMessageId);
    let finalized: { snapshot: QueueSnapshot; deliveryFacts: QueueDeliveryFact[] };
    try {
      finalized = store.finalizeSentBatch(this.sessionKey, selectedIds, notificationId, undefined, this.queueRecipient ?? null);
    } catch (firstError) {
      try {
        // The transaction is idempotent (replace tombstone + delete by id), so
        // one bounded retry safely repairs transient SQLite failures and the
        // ambiguous "commit succeeded, snapshot read failed" case.
        finalized = store.finalizeSentBatch(this.sessionKey, selectedIds, notificationId, undefined, this.queueRecipient ?? null);
      } catch (error) {
        // Provider admission is irreversible. Once the provider accepts the
        // text, a bookkeeping failure must not be reported as delivery
        // failure: doing so makes the browser restore and resend work the model
        // already received. Reconcile the public queue from runtime truth and
        // emit delivery facts so every viewer settles the selected ids. The
        // handoff rows deliberately remain non-replayable in SQLite; a later
        // repair can finalize them without risking duplicate provider execution.
        logger.warn(
          { error, firstError, sessionKey: this.sessionKey, clientMessageIds: selectedIds, notificationId },
          'transport queue sqlite finalizeSentBatch failed after active-turn append was accepted',
        );
        // The provider already accepted these messages. Persist an independent
        // delivery tombstone as a repair path so a restart/reconnect cannot
        // rehydrate the same rows and show them as old queued messages again.
        // This is deliberately best-effort: the degraded projection below
        // still converges the current browser, while a later queue sweep can
        // retry the tombstone/reconciliation when SQLite recovers.
        for (const clientMessageId of selectedIds) {
          try {
            store.recordDirectDelivery(this.sessionKey, clientMessageId, notificationId, undefined, this.queueRecipient ?? null);
          } catch (repairError) {
            logger.warn(
              { error: repairError, sessionKey: this.sessionKey, clientMessageId, notificationId },
              'transport queue delivery tombstone repair failed after active-turn append',
            );
          }
        }
        const selectedIdSet = new Set(selectedIds);
        const persisted = store.readSnapshotSafely(this.sessionKey, 'active_turn_append_finalize_failed');
        const pendingMessageVersion = Math.max(this._pendingVersion + 1, persisted.pendingMessageVersion);
        const snapshot: QueueSnapshot = {
          ...persisted,
          pendingMessageVersion,
          pendingMessageEntries: persisted.pendingMessageEntries.filter(
            (entry) => !selectedIdSet.has(entry.clientMessageId),
          ),
          failedMessageEntries: persisted.failedMessageEntries.filter(
            (entry) => !selectedIdSet.has(entry.clientMessageId),
          ),
          source: 'active_turn_append_finalize_failed',
          degraded: true,
          degradedReason: 'sqlite_finalize_failed_after_provider_delivery',
        };
        finalized = {
          snapshot,
          deliveryFacts: selectedIds.map((clientMessageId): QueueDeliveryFact => ({
            type: 'transport.queue.delivery',
            sessionName: this.sessionKey,
            clientMessageId,
            queueEpoch: snapshot.queueEpoch,
            queueAuthorityId: snapshot.queueAuthorityId,
            pendingMessageVersion,
            deliveryFrameId: notificationId,
            deliveryFrameVersion: pendingMessageVersion,
          })),
        };
      }
    }
    this._pendingVersion = Math.max(this._pendingVersion + 1, finalized.snapshot.pendingMessageVersion);
    return {
      status: 'delivered',
      entries: selected.map((entry) => ({ ...entry })),
      queueSnapshot: finalized.snapshot,
      deliveryFacts: finalized.deliveryFacts,
    };
  }

  /**
   * Replace a queued message's text.
   *
   * `expansion` carries the re-resolved alias material for the NEW text. It is
   * required for correctness, not an optimisation: the edited text may contain
   * `;;(name)` markers, and without a fresh expansion the provider would receive
   * the literal marker while the old (now wrong) expansion is discarded.
   * Omitting it keeps the previous behaviour — drop everything and deliver
   * verbatim — which is right for an edit that references no alias.
   */
  editPendingMessage(
    clientMessageId: string,
    text: string,
    expansion?: { providerText?: string; aliasAudit?: AliasSendAudit },
  ): boolean {
    const nextText = text;
    if (!clientMessageId || nextText.length === 0) return false;
    const entry = this._pendingMessages.find((item) => item.clientMessageId === clientMessageId);
    if (!entry) return false;
    const preservedTargetMachineNodeId = entry.targetMachineNodeId
      ?? extractTargetMachineNodeIdFromPreamble(entry.messagePreamble);
    const preservedTargetPreamble = extractTargetMachinePreamble(entry.messagePreamble)
      ?? (preservedTargetMachineNodeId ? buildTargetMachinePreamble({ nodeId: preservedTargetMachineNodeId }) : undefined);
    entry.text = nextText;
    // Any expansion from the PREVIOUS text is stale; only a freshly computed one
    // may survive this edit. Keep ONLY the row's initial target-machine binding
    // across text edits (and drop any old alias/memory preamble).
    entry.providerText = expansion?.providerText != null && expansion.providerText !== nextText
      ? expansion.providerText
      : undefined;
    entry.aliasAudit = expansion?.aliasAudit;
    entry.messagePreamble = preservedTargetPreamble;
    entry.targetMachineNodeId = preservedTargetMachineNodeId;
    delete entry.quickCollabWakeupCoverage;
    try {
      getTransportQueueStore().edit(this.sessionKey, clientMessageId, nextText, undefined, {
        ...(entry.providerText != null ? { providerText: entry.providerText } : {}),
        ...(entry.aliasAudit ? { aliasAudit: entry.aliasAudit } : {}),
        ...(entry.targetMachineNodeId ? { targetMachineNodeId: entry.targetMachineNodeId } : {}),
        ...(entry.messagePreamble ? { messagePreamble: entry.messagePreamble } : {}),
      });
    } catch (err) {
      logger.warn({ err, sessionKey: this.sessionKey, clientMessageId }, 'transport queue sqlite edit failed; preserving runtime-local edit');
    }
    this._pendingVersion++;
    return true;
  }

  removePendingMessage(clientMessageId: string): PendingTransportMessage | null {
    if (!clientMessageId) return null;
    const index = this._pendingMessages.findIndex((item) => item.clientMessageId === clientMessageId);
    if (index < 0) return null;
    const [removed] = this._pendingMessages.splice(index, 1);
    this._pendingAuthorityRetryAttempts.delete(clientMessageId);
    try {
      getTransportQueueStore().drop(this.sessionKey, clientMessageId, 'user_cleared', undefined, this.queueRecipient ?? null);
    } catch (err) {
      logger.warn({ err, sessionKey: this.sessionKey, clientMessageId }, 'transport queue sqlite drop failed; preserving runtime-local removal');
    }
    this._pendingVersion++;
    const removedCollabId = removed?.collabMessageId ?? extractCollabMessageIdFromSharedActor(removed?.sharedActor);
    if (removedCollabId) {
      notifyCollabResendCancelled(removedCollabId, this.sessionKey, 'removed');
      notifyRootTreeBusyReleased(this.sessionKey);
    }
    this.emitQueueFailureEvent(clientMessageId, 'user_cleared', 'removed');
    return removed ?? null;
  }

  removePendingMessagesByCommandIdPrefix(prefix: string): PendingTransportMessage[] {
    if (!prefix || this._pendingMessages.length === 0) return [];
    const removed: PendingTransportMessage[] = [];
    const kept: PendingTransportMessage[] = [];
    for (const entry of this._pendingMessages) {
      if (entry.clientMessageId.startsWith(prefix)) {
        removed.push(entry);
      } else {
        kept.push(entry);
      }
    }
    if (removed.length > 0) {
      this._pendingMessages = kept;
      for (const entry of removed) {
        this._pendingAuthorityRetryAttempts.delete(entry.clientMessageId);
        const collabMsgId = entry.collabMessageId ?? extractCollabMessageIdFromSharedActor(entry.sharedActor);
        if (collabMsgId) {
          notifyCollabResendCancelled(collabMsgId, this.sessionKey, 'removed');
        }
      }
      this._pendingVersion++;
      notifyRootTreeBusyReleased(this.sessionKey);
    }
    return removed;
  }

  private supportsBlockingQuestionProvider(): boolean {
    const answerer = this.provider as Partial<InteractiveQuestionAnswerer>;
    return typeof answerer.resolvePendingQuestion === 'function'
      || typeof answerer.resolvePendingQuestionAsync === 'function';
  }

  private canBypassPendingAskQuestion(entry?: {
    askAnswer?: boolean;
    askAsyncAnswer?: boolean;
    askToolUseId?: string;
  }): boolean {
    if (entry?.askAnswer !== true) return false;
    if (!this.hasPendingAskQuestion()) return true;
    if (!this.supportsBlockingQuestionProvider()) return true;
    if (entry.askAsyncAnswer === true) return false;
    const trimmedToolUseId = typeof entry.askToolUseId === 'string' && entry.askToolUseId.trim()
      ? entry.askToolUseId.trim()
      : undefined;
    if (trimmedToolUseId && this._providerSessionId && typeof this.provider.hasPendingQuestion === 'function') {
      return this.provider.hasPendingQuestion(this._providerSessionId, trimmedToolUseId);
    }
    if (trimmedToolUseId && this._openTools.has(trimmedToolUseId)) {
      const openEntry = this._openTools.get(trimmedToolUseId)!;
      return openEntry.askAnswered !== true
        && (openEntry.isAskQuestion === true || isAskQuestionToolName(openEntry.name));
    }
    return !trimmedToolUseId;
  }

  private canSupportNativeAppend(message: string, attachments?: readonly TransportAttachment[]): boolean {
    return this.provider.capabilities.activeDelegationNotification === AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE
      && !!this.provider.notifyActiveDelegation
      && !this.hasUnsupportedAppendAttachments(attachments)
      && !isDelegationUnsupportedControlText(message);
  }

  private isManualHumanAskDeferrableEntry(
    text: string,
    clientMessageId: string,
    fields?: Pick<
      TransportSendMetadata & PendingTransportMessage,
      | 'askAnswer'
      | 'askAsyncAnswer'
      | 'askQuestionAutoNudge'
      | 'askDeferredInternal'
      | 'activeTurnDeliveryKind'
      | 'messageOrigin'
      | 'peerAudit'
      | 'delegationReply'
      | 'supervisionReference'
      | 'commandMode'
      | 'sharedActor'
    >,
  ): boolean {
    if (fields?.askAnswer === true) return false;
    if (fields?.askAsyncAnswer === true) return false;
    if (fields?.askQuestionAutoNudge === true) return false;
    if (fields?.askDeferredInternal === true) return false;
    if (fields?.activeTurnDeliveryKind !== undefined) return false;
    if (fields?.peerAudit || fields?.delegationReply || fields?.supervisionReference) return false;
    if (fields?.commandMode) return false;
    if (fields?.sharedActor) return false;
    if (clientMessageId.startsWith(`${SDK_SUBAGENT_WAKE_CLIENT_MESSAGE_PREFIX}:`)) return false;
    const origin = classifyUserMessageOrigin({
      text,
      ...(fields?.messageOrigin ? { [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: fields.messageOrigin } : {}),
    });
    return origin === CHAT_MESSAGE_ORIGINS.USER;
  }

  private isManualHumanNonBlockingPreemptCandidate(
    text: string,
    clientMessageId: string,
    fields?: Pick<
      TransportSendMetadata & PendingTransportMessage,
      | 'askAnswer'
      | 'askAsyncAnswer'
      | 'askQuestionBlocked'
      | 'askQuestionAutoNudge'
      | 'askDeferredInternal'
      | 'activeTurnDeliveryKind'
      | 'deliveryMode'
      | 'messageOrigin'
      | 'peerAudit'
      | 'delegationReply'
      | 'supervisionReference'
      | 'commandMode'
      | 'sharedActor'
    >,
  ): boolean {
    if (this.supportsBlockingQuestionProvider()) return false;
    if (fields?.askQuestionBlocked === true) return false;
    if (fields?.deliveryMode === MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE) return false;
    return this.isManualHumanAskDeferrableEntry(text, clientMessageId, fields);
  }

  /** True when the active session/turn is awaiting an unanswered interactive question. */
  hasPendingAskQuestion(): boolean {
    if (this._providerSessionId && this.provider.hasPendingQuestion?.(this._providerSessionId)) {
      return true;
    }
    for (const tool of this._openTools.values()) {
      if (
        tool.generation === this._activityGeneration
        && tool.askAnswered !== true
        && (tool.isAskQuestion === true || isAskQuestionToolName(tool.name))
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Release `askQuestionBlocked` on manual human queued entries once no
   * interactive question remains pending, restoring original `append` intent
   * when still eligible. Automation and blocking `askAsyncAnswer` entries
   * intentionally remain deferred until turn completion.
   */
  private releaseAskQuestionBlockedHumanEntries(options?: {
    drainReason?: string;
    skipAutoFlush?: boolean;
  }): boolean {
    if (this.hasPendingAskQuestion()) return false;
    if (this._pendingMessages.length === 0) return false;
    const store = getTransportQueueStore();
    let mutated = false;
    let restoredAnyAppend = false;
    for (const entry of this._pendingMessages) {
      if (entry.askQuestionBlocked !== true) continue;
      if (!this.isManualHumanAskDeferrableEntry(entry.text, entry.clientMessageId, entry)) continue;
      const shouldRestoreAppend = entry.restoreAppendAfterAsk === true
        && this.canSupportNativeAppend(entry.text, entry.attachments);
      const originalDeliveryMode = entry.askOriginalDeliveryMode;
      delete entry.askQuestionBlocked;
      delete entry.restoreAppendAfterAsk;
      if (shouldRestoreAppend) {
        entry.deliveryMode = MEMORY_MCP_SEND_DELIVERY_MODES.APPEND;
        restoredAnyAppend = true;
      } else if (originalDeliveryMode === MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE) {
        entry.deliveryMode = MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE;
      }
      mutated = true;
      try {
        store.clearAskQuestionDeferred(
          this.sessionKey,
          entry.clientMessageId,
          shouldRestoreAppend ? { restoreAppendMode: true } : undefined,
          this.queueRecipient ?? null,
        );
      } catch (err) {
        logger.warn(
          { err, sessionKey: this.sessionKey, clientMessageId: entry.clientMessageId },
          'transport queue sqlite ask-question clear update failed; preserving runtime-local unblock',
        );
      }
    }
    if (mutated) {
      this._pendingVersion++;
    }
    if (options?.skipAutoFlush) return false;
    if (!mutated) return false;
    if (
      !this.hasActiveTurnWork()
      && this._recoverableRetryTimer === null
      && !this._sending
      && !this._activeTurn
      && !this._pendingThreadRotation
    ) {
      return this.drainPendingIfNoActiveTurn(options?.drainReason ?? 'ask-question-resolved');
    }
    if (restoredAnyAppend && !this._pendingThreadRotation) {
      if (this._activeDispatchId !== null) {
        if (this._activeDispatchProviderAccepted) {
          this.scheduleActiveAppendFlush(this._activeDispatchId);
        }
      } else if (this.providerSnapshotHasAppendableTurn(this.getProviderActiveWorkSnapshot())) {
        this.scheduleActiveAppendFlush(null);
      }
    }
    return false;
  }

  /**
   * True when the runtime is genuinely idle with no unconfirmed stop, active
   * turn, or pending question, so cancelling a settled async question can mark
   * it cancelled in the ledger without interrupting any newer work.
   */
  isIdleForAskCancel(): boolean {
    return !this._unconfirmedProviderStop
      && !this._cancellingAskQuestion
      && !this._sending
      && !this._activeTurn
      && !this.hasActiveTurnWork()
      && !this.hasPendingAskQuestion();
  }

  /**
   * Release deferred human queue entries after an ask.answer succeeds (in-place
   * or dispatched). Passing `answeredToolUseId` marks that open ask tool as
   * answered without emitting a synthetic tool.result so remaining unanswered
   * tools or provider-reported pending questions stay authoritative.
   */
  resumeDeferredAppendsAfterAskAnswer(answeredToolUseId?: string): void {
    const trimmedToolUseId = typeof answeredToolUseId === 'string' && answeredToolUseId.trim()
      ? answeredToolUseId.trim()
      : undefined;
    if (trimmedToolUseId) {
      const openEntry = this._openTools.get(trimmedToolUseId);
      if (
        openEntry
        && openEntry.generation === this._activityGeneration
        && (openEntry.isAskQuestion === true || isAskQuestionToolName(openEntry.name))
      ) {
        openEntry.askAnswered = true;
      }
    } else {
      const unansweredOpenAskTools = [...this._openTools.values()].filter((tool) => (
        tool.generation === this._activityGeneration
        && tool.askAnswered !== true
        && (tool.isAskQuestion === true || isAskQuestionToolName(tool.name))
      ));
      if (unansweredOpenAskTools.length === 1) {
        unansweredOpenAskTools[0]!.askAnswered = true;
      }
    }
    if (this.hasPendingAskQuestion()) return;
    if (this.releaseAskQuestionBlockedHumanEntries({ drainReason: 'ask-question-resolved' })) {
      return;
    }
    if (this.hasActiveTurnWork()) return;
    if (this._pendingMessages.length > 0 && !this._sending && !this._activeTurn) {
      this.drainPendingIfNoActiveTurn('ask-question-resolved');
    }
  }

  /**
   * Cancel the active pending interactive AskUserQuestion only when `target`
   * matches the current question identity, freeing the turn and draining
   * queued messages without risking interrupting a newer turn or question.
   */
  async cancelPendingAskQuestion(target: {
    toolUseId?: string;
    eventId?: string;
    latestQuestion?: { key: string; toolUseId?: string; eventId?: string };
    onClaimed?: (claimedKey: string) => void;
  }): Promise<AskCancelOutcome> {
    if (this._unconfirmedProviderStop || this._cancellingAskQuestion) {
      return ASK_CANCEL_OUTCOMES.NO_PENDING;
    }
    const hasActiveTurnAsk = this._turnSawAskQuestionTool
      && this._turnAskQuestionGeneration === this._activityGeneration
      && this._turnAskQuestionIds.size > 0
      && (Boolean(this._activeTurn) || this._sending || this.hasActiveTurnWork());
    if (!this.hasPendingAskQuestion() && !hasActiveTurnAsk) {
      return ASK_CANCEL_OUTCOMES.NO_PENDING;
    }

    const trimmedToolUseId = typeof target.toolUseId === 'string' && target.toolUseId.trim()
      ? target.toolUseId.trim()
      : undefined;
    const trimmedEventId = typeof target.eventId === 'string' && target.eventId.trim()
      ? target.eventId.trim()
      : undefined;
    const latest = target.latestQuestion;

    if (!trimmedToolUseId && !trimmedEventId) {
      return ASK_CANCEL_OUTCOMES.MISMATCH;
    }

    // Reject conflicting or stale IDs against the latest recorded question binding.
    if (latest) {
      if (trimmedToolUseId && latest.toolUseId && trimmedToolUseId !== latest.toolUseId) {
        return ASK_CANCEL_OUTCOMES.MISMATCH;
      }
      if (trimmedEventId && latest.eventId && trimmedEventId !== latest.eventId) {
        return ASK_CANCEL_OUTCOMES.MISMATCH;
      }
      if (trimmedToolUseId && !latest.toolUseId && latest.eventId && latest.key !== trimmedToolUseId) {
        return ASK_CANCEL_OUTCOMES.MISMATCH;
      }
      if (!trimmedToolUseId && trimmedEventId && latest.toolUseId && latest.eventId !== trimmedEventId) {
        return ASK_CANCEL_OUTCOMES.MISMATCH;
      }
    }

    const openAskToolIds: string[] = [];
    for (const [toolId, tool] of this._openTools) {
      if (
        tool.generation === this._activityGeneration
        && tool.askAnswered !== true
        && (tool.isAskQuestion === true || isAskQuestionToolName(tool.name))
      ) {
        openAskToolIds.push(toolId);
      }
    }

    const providerSupportsScopedCheck = Boolean(
      this._providerSessionId && typeof this.provider.hasPendingQuestion === 'function',
    );
    const providerHasAny = providerSupportsScopedCheck
      ? Boolean(this.provider.hasPendingQuestion!(this._providerSessionId!))
      : false;
    const isBlockingProviderActive = this.supportsBlockingQuestionProvider() && providerHasAny;

    // Resolve any eventId-only request to the active toolUseId when linked by the ledger or open tools.
    let candidateToolUseId = trimmedToolUseId;
    if (!candidateToolUseId && trimmedEventId) {
      if (latest && latest.eventId === trimmedEventId && latest.toolUseId) {
        candidateToolUseId = latest.toolUseId;
      } else if (openAskToolIds.includes(trimmedEventId)) {
        candidateToolUseId = trimmedEventId;
      }
    }

    let claimedKey: string | undefined;
    if (isBlockingProviderActive) {
      if (!candidateToolUseId) {
        return ASK_CANCEL_OUTCOMES.MISMATCH;
      }
      if (!this.provider.hasPendingQuestion!(this._providerSessionId!, candidateToolUseId)) {
        return ASK_CANCEL_OUTCOMES.MISMATCH;
      }
      if (openAskToolIds.length > 0 && !openAskToolIds.includes(candidateToolUseId)) {
        return ASK_CANCEL_OUTCOMES.MISMATCH;
      }
      claimedKey = candidateToolUseId;
    } else if (candidateToolUseId) {
      if (openAskToolIds.length > 0) {
        if (!openAskToolIds.includes(candidateToolUseId)) {
          return ASK_CANCEL_OUTCOMES.MISMATCH;
        }
        claimedKey = candidateToolUseId;
      } else if (
        this._turnAskQuestionGeneration === this._activityGeneration
        && this._turnAskQuestionIds.has(candidateToolUseId)
      ) {
        claimedKey = latest && (latest.toolUseId === candidateToolUseId || latest.key === candidateToolUseId)
          ? latest.key
          : candidateToolUseId;
      } else if (
        providerHasAny
        && latest
        && (latest.toolUseId === candidateToolUseId || latest.key === candidateToolUseId)
      ) {
        claimedKey = latest.key;
      } else {
        return ASK_CANCEL_OUTCOMES.MISMATCH;
      }
    } else if (trimmedEventId) {
      const eventKey = resolveAskQuestionKey(undefined, trimmedEventId);
      const turnSurfacedCurrent = this._turnAskQuestionGeneration === this._activityGeneration
        && this._turnAskQuestionIds.size > 0;
      // Event-only binding may cancel ONLY when no differently-identified open ask tool is active
      // AND either the provider reports a native pending question or the current turn surfaced it.
      if (
        latest
        && !latest.toolUseId
        && latest.eventId === trimmedEventId
        && eventKey
        && latest.key === eventKey
        && openAskToolIds.length === 0
        && (providerHasAny || turnSurfacedCurrent)
      ) {
        claimedKey = eventKey;
      } else {
        return ASK_CANCEL_OUTCOMES.MISMATCH;
      }
    } else {
      return ASK_CANCEL_OUTCOMES.MISMATCH;
    }

    this._cancellingAskQuestion = true;
    target.onClaimed?.(claimedKey);
    const shouldWaitForProvider = Boolean(
      this.provider.cancelAndWait
      && (this._activeDispatchProviderStarted || Boolean(this._activeTurn)),
    );
    try {
      if (shouldWaitForProvider) {
        await this.cancel({ waitForProvider: true, origin: PROVIDER_CANCEL_ORIGINS.USER });
      } else {
        await this.cancel({ origin: PROVIDER_CANCEL_ORIGINS.USER });
      }
    } finally {
      this._cancellingAskQuestion = false;
    }
    if (!this.hasPendingAskQuestion()) {
      this.releaseAskQuestionBlockedHumanEntries({ drainReason: 'ask-question-resolved' });
    }
    return ASK_CANCEL_OUTCOMES.CANCELLED;
  }

  /**
   * Clear all queued pending messages locally and from the SQLite queue store.
   * Used when force-stopping / emergency-steering a session to prevent old queued work
   * from auto-draining ahead of an emergency message.
   */
  clearPendingMessages(reason: QueueDropReason = 'user_cleared'): PendingTransportMessage[] {
    if (this._pendingMessages.length === 0) return [];
    const removed = [...this._pendingMessages];
    this._pendingMessages = [];
    this._pendingAuthorityRetryAttempts.clear();
    try {
      getTransportQueueStore().dropAll(this.sessionKey, reason);
    } catch (err) {
      logger.warn({ err, sessionKey: this.sessionKey, reason }, 'transport queue sqlite dropAll failed; preserving runtime-local clear');
    }
    this._pendingVersion++;
    for (const entry of removed) {
      const collabMsgId = entry.collabMessageId ?? extractCollabMessageIdFromSharedActor(entry.sharedActor);
      if (collabMsgId) {
        notifyCollabResendCancelled(collabMsgId, this.sessionKey, String(reason));
      }
      this.emitQueueFailureEvent(entry.clientMessageId, reason, reason);
    }
    notifyRootTreeBusyReleased(this.sessionKey);
    return removed;
  }

  private _stopQueueOperation: Promise<AppendQueuedMessagesResult | { status: typeof TRANSPORT_STOP_QUEUE_OUTCOMES.STOPPED_AND_DISPATCHED | typeof TRANSPORT_STOP_QUEUE_OUTCOMES.ALREADY_DELIVERED }> | null = null;
  private _stopQueueBarrier = false;
  // A failed/expired strong Stop is not a local settlement. In particular,
  // health watchdogs must not turn that unknown physical state into a new turn.
  private _unconfirmedProviderStop = false;
  private readonly _lateStopConfirmationDisposers = new Set<() => void>();

  private clearLateStopConfirmations(): void {
    for (const dispose of this._lateStopConfirmationDisposers) dispose();
    this._lateStopConfirmationDisposers.clear();
  }
  private _stopQueueIds = new Set<string>();
  private _lastStopQueueDispatchedAt = 0;

  get isStoppingForQueue(): boolean {
    return this._stopQueueOperation !== null || (Date.now() - this._lastStopQueueDispatchedAt < 3000);
  }

  /** User Stop only: native admission, or confirmed priority cancel + same ids. */
  stopAndSendPendingMessages(ids: string[], notificationId: string): NonNullable<TransportSessionRuntime['_stopQueueOperation']> {
    if (this._stopQueueOperation) {
      return ids.length === this._stopQueueIds.size && ids.every((id) => this._stopQueueIds.has(id))
        ? this._stopQueueOperation : Promise.resolve({ status: 'retry' });
    }
    this._stopQueueIds = new Set(ids);
    const operation = this.runStopAndSendPendingMessages(new Set(ids), notificationId);
    this._stopQueueOperation = operation;
    void operation.finally(() => {
      if (this._stopQueueOperation === operation) this._stopQueueOperation = null;
    }).catch(() => {});
    return operation;
  }

  private async runStopAndSendPendingMessages(ids: Set<string>, notificationId: string): NonNullable<TransportSessionRuntime['_stopQueueOperation']> {
    if (this._activeAppendFlush && [...ids].some((id) => !this._pendingMessages.some((entry) => entry.clientMessageId === id))) {
      const pending = await withTimeoutOutcome(this._activeAppendFlush, TRANSPORT_STOP_QUEUE_TIMEOUT_MS);
      if (pending.timedOut) throw new Error('Native append admission unconfirmed; queued work retained');
    }
    const selected = this._pendingMessages.filter((entry) => ids.has(entry.clientMessageId));
    if (selected.length === 0) {
      const store = getTransportQueueStore();
      if ([...ids].every((id) => store.hasDeliveryTombstone(this.sessionKey, id))) {
        return { status: TRANSPORT_STOP_QUEUE_OUTCOMES.ALREADY_DELIVERED };
      }
      return { status: 'not_found' };
    }
    const hadActiveWork = this.hasActiveTurnWork();
    let resumeAppends = false;
    this._stopQueueBarrier = true;
    try {
      if (hadActiveWork && (this._activeDispatchId === null || this._activeDispatchProviderAccepted)) {
        const admission = this.appendPendingMessagesToActiveTurn(selected.map((entry) => entry.clientMessageId), notificationId);
        const outcome = await withTimeoutOutcome(admission, TRANSPORT_STOP_QUEUE_TIMEOUT_MS);
        // An unconfirmed native request may still take effect. Do not duplicate
        // it into a fresh turn merely because our bounded wait timed out.
        if (outcome.timedOut) {
          void admission.then((late) => {
            if (late.status === 'delivered') this.publishAcceptedAppend(late);
          }).catch(() => {});
          throw new Error('Native append admission timed out; queued work retained');
        }
        const result = outcome.value;
        if (result.status === 'delivered') {
          resumeAppends = true;
          return result;
        }
        // 'deferred' means active-turn append was blocked (e.g. pending thread
        // rotation or current-thread history isolation). Stop & Send explicitly
        // chose to interrupt and start a fresh turn, so fall through to cancel
        // + drain; terminal/retry statuses ('not_found', 'rejected', 'retry')
        // must still return early without cancelling the active turn.
        if (result.status !== 'unsupported' && result.status !== 'attachments_unsupported'
          && result.status !== 'control_unsupported' && result.status !== 'stale'
          && result.status !== 'deferred') return result;
      }
      // No ordinary-send mutex. Preserve pending rows and leases until the
      // provider confirms cancellation; callbacks cannot drain through barrier.
      await this.cancel({ waitForProvider: true });
      this._stopQueueBarrier = false;
      if (!this._drainPending(ids)) {
        return { status: this._pendingMessages.some((entry) => ids.has(entry.clientMessageId)) ? 'retry' : 'not_found' };
      }
      this._lastStopQueueDispatchedAt = Date.now();
      return { status: TRANSPORT_STOP_QUEUE_OUTCOMES.STOPPED_AND_DISPATCHED };
    } finally {
      this._stopQueueBarrier = false;
      if (resumeAppends) this.scheduleActiveAppendFlush(this._activeDispatchId);
    }
  }

  async cancel(options?: { waitForProvider?: true; origin?: ProviderCancelOrigin }): Promise<void> {
    // Ordinary priority Stop still sends an interrupt immediately, but its
    // receipt cannot supersede an earlier unconfirmed physical cancellation.
    // Keep captured proof observers across retries until proof or teardown.
    if (!this._providerSessionId && !this._pendingThreadRotation) {
      throw new Error('TransportSessionRuntime not initialized — call initialize() first');
    }
    if (options?.waitForProvider && !this._activeTurn && !this._sending) {
      // The explicit Stop selection owns these rows. Unlike ordinary Stop,
      // do not discard a selected retry while settling its backoff.
      this.cancelCapacityRetry();
      this.clearRecoverableRetryTimer();
      this._recoverableRetryEntryIds = [];
      this._recoverableDispatchRetries = 0;
    }
    if ((this._capacityRetryTimer || this._capacityRetryEntryIds.length > 0)
      && !this._activeTurn && !this._sending) {
      this.cancelCapacityRetry();
      this.markCurrentActivityGenerationLocallyCancelled();
      this.closeOpenTools('cancelled', 'user_cancelled');
      if (!this.hasPendingAskQuestion()) {
        this.releaseAskQuestionBlockedHumanEntries({ skipAutoFlush: true });
      }
      if (!this._drainPending()) this.setStatus('idle');
      return;
    }
    // A recoverable auto-retry is mid-flight (re-queued message waiting on
    // backoff, no active provider turn). STOP must halt it deterministically:
    // clear the backoff, drop the queued work, and settle idle so the UI does
    // not keep "working" with nothing scheduled.
    if (this._recoverableRetryTimer && !this._activeTurn && !this._sending) {
      // STOP during an auto-retry interrupts ONLY the turn being retried (the
      // entries identified below). Messages the user queued AFTER it stay
      // intact and drain, matching normal STOP semantics ("keep queued
      // messages; interrupt the active turn"). Do NOT clear the whole queue.
      const retriedEntryIds = new Set(this._recoverableRetryEntryIds);
      this.clearRecoverableRetryTimer();
      this._recoverableDispatchRetries = 0;
      this._recoverableRetryEntryIds = [];
      if (retriedEntryIds.size > 0) {
        const droppedRetries = this._pendingMessages.filter((entry) => retriedEntryIds.has(entry.clientMessageId));
        this._pendingMessages = this._pendingMessages.filter(
          (entry) => !retriedEntryIds.has(entry.clientMessageId),
        );
        this.cancelDroppedCollabEntries(droppedRetries, 'stop_during_retry');
        this._pendingVersion++;
      }
      this.markCurrentActivityGenerationLocallyCancelled();
      this.closeOpenTools('cancelled', 'user_cancelled');
      if (!this.hasPendingAskQuestion()) {
        this.releaseAskQuestionBlockedHumanEntries({ skipAutoFlush: true });
      }
      // Remaining queued messages drain (deliver) after the cancelled turn;
      // settle idle when nothing is left.
      if (!this._drainPending()) this.setStatus('idle');
      return;
    }
    // STOP/CANCEL is a cut-in-line operation, not a queued transport turn.
    // It must be effective while the active turn is still in the async
    // pre-provider phase (context bootstrap, memory recall, authored context
    // assembly) as well as after provider.send() has started. If provider.send()
    // has not started yet, cancel locally and skip that send entirely; if it
    // has started, delegate to the provider-specific interrupt/abort path.
    // Keep queued user messages intact so they may drain after the cancelled
    // turn settles; only the currently active turn is being interrupted.
    const dispatchId = this._activeDispatchId;
    if (options?.waitForProvider && dispatchId !== null) this._confirmingStopDispatchIds.add(dispatchId);
    if (dispatchId !== null) {
      this._locallyCancelledDispatchIds.add(dispatchId);
      this._activeDispatchCancelled = true;
      this.clearInferredCompactionObservation();
    }
    if (
      !this._activeTurn
      && !this._sending
      && this._activeDispatchEntries.length === 0
      && !this.hasActiveTurnWork()
    ) {
      if (this._providerSessionId && this.hasPendingAskQuestion() && this.provider.cancel) {
        await Promise.resolve(
          options?.origin
            ? this.provider.cancel(this._providerSessionId, { origin: options.origin })
            : this.provider.cancel(this._providerSessionId),
        ).catch((err) => {
          logger.warn({ err, sessionKey: this.sessionKey }, 'Provider cancel failed while clearing idle pending question');
        });
      }
      this.markCurrentActivityGenerationLocallyCancelled();
      this.closeOpenTools('cancelled', 'user_cancelled');
      if (!this.hasPendingAskQuestion()) {
        this.releaseAskQuestionBlockedHumanEntries({ skipAutoFlush: true });
      }
      if (!this._drainPending()) this.setStatus('idle');
      return;
    }
    if (this._activeTurn && !this._activeDispatchProviderStarted) {
      this.cancelActiveDispatchLocally(dispatchId);
      return;
    }
    if (!this.provider.cancel) {
      if (options?.waitForProvider && (this._activeDispatchProviderStarted || this.providerSnapshotHasAppendableTurn(this.getProviderActiveWorkSnapshot()))) throw new Error('Provider cannot confirm stop; queued work retained');
      this.cancelActiveDispatchLocally(dispatchId);
      return;
    }
    // STOP is a local control-plane decision. The provider's interrupt/stopTask
    // is still sent, but the runtime must not wait for that Promise before it
    // releases the active turn: SDK task-notification listeners can stay open,
    // and STOP must cut in front of queued user sends. If the provider later
    // emits a CANCELLED callback for the old dispatch, ignore that cancellation
    // so it cannot cancel the next drained queued turn. Do not ignore arbitrary
    // completions; a silent provider cancel must not swallow the next turn's
    // legitimate completion.
    const providerSessionId = this._providerSessionId;
    if (!providerSessionId) {
      this.cancelActiveDispatchLocally(dispatchId);
      return;
    }
    this._cancelledProviderErrorsToIgnore += 1;
    if (options?.waitForProvider) this._unconfirmedProviderStop = true;
    try {
      if (options?.waitForProvider && !this.provider.cancelAndWait) {
        // Older adapters only promise that an interrupt was requested. Send
        // the user's priority Stop, but never infer physical termination from
        // that receipt or start competing queued work on the same provider.
        void Promise.resolve(
          options?.origin
            ? this.provider.cancel(providerSessionId, { origin: options.origin })
            : this.provider.cancel(providerSessionId),
        ).catch((err) => {
          logger.warn({ err, sessionKey: this.sessionKey }, 'Provider Stop request failed without terminal confirmation');
        });
        throw new Error('Provider cannot confirm stop; queued work retained');
      }
      if (dispatchId !== null && !options?.waitForProvider) this.markExternalCancelIssued(dispatchId);
      const cancelResult = options?.waitForProvider
        ? this.provider.cancelAndWait!(providerSessionId)
        : (options?.origin
            ? this.provider.cancel(providerSessionId, { origin: options.origin })
            : this.provider.cancel(providerSessionId));
      if (options?.waitForProvider) {
        try {
          const outcome = await withTimeoutOutcome(Promise.resolve(cancelResult), TRANSPORT_STOP_QUEUE_TIMEOUT_MS);
          if (outcome.timedOut) throw new Error('Provider stop timed out; queued work retained');
          this._unconfirmedProviderStop = false;
          this.clearLateStopConfirmations();
        } catch (error) {
          // Outward failure stays honest. Only a later proof for the captured
          // instance/dispatch may release its queue; unrelated idle/watchdog
          // callbacks and a new instance can never do so.
          const dispose = onConfirmedProviderStop(Promise.resolve(cancelResult), () => {
            const release = () => {
              if (this._providerSessionId !== providerSessionId || this._activeDispatchId !== dispatchId || !this._unconfirmedProviderStop) return;
              this._unconfirmedProviderStop = false;
              this.clearLateStopConfirmations();
              this.cancelActiveDispatchLocally(dispatchId);
            };
            // Proof can precede request rejection. Wait for the failed Stop's
            // barrier to settle before draining, without changing its outcome.
            const operation = this._stopQueueOperation;
            if (operation) void operation.then(release, release);
            else release();
          });
          this._lateStopConfirmationDisposers.add(dispose);
          throw error;
        }
      }
      void Promise.resolve(cancelResult)
        .catch((err) => {
          logger.warn(
            { err, sessionKey: this.sessionKey, providerSessionId },
            'transport runtime provider cancel failed after local STOP settlement',
          );
        })
        .finally(() => {
          this.reconcileIdleOrDrainAfterExternalSettlement(providerSessionId);
        });
    } catch (err) {
      if (dispatchId !== null && !options?.waitForProvider) this._externalCancelIssuedDispatchIds.delete(dispatchId);
      if (options?.waitForProvider) throw err;
      logger.warn(
        { err, sessionKey: this.sessionKey, providerSessionId },
        'transport runtime provider cancel threw after local STOP settlement',
      );
    }
    this.cancelActiveDispatchLocally(dispatchId);
    // Give providers that rotate/attach a fresh underlying SDK session during
    // cancel (for example Copilot poisoned-session recovery) one event-loop
    // turn to publish that routing update before callers immediately enqueue
    // the next message. This does not wait for provider.cancel to settle: the
    // active turn is already locally released above, so queued work is not
    // pinned behind a provider promise that may never resolve.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }

  getStatus(): AgentStatus { return this._status; }

  /** Provider-reported work that may outlive a settled turn. It does not gate
   *  user input, but lifecycle operations such as daemon auto-upgrade must not
   *  tear it down before the provider sends a terminal update. */
  get backgroundWorkCount(): number { return this.getActivitySnapshot().backgroundWorkCount; }

  /** Epoch ms of the last provider event or turn dispatch. The daemon-upgrade
   *  gate uses `Date.now() - lastActivityAt` to detect a phantom in-progress
   *  turn (wedged provider) and avoid blocking upgrades forever. */
  get lastActivityAt(): number { return this._lastActivityAt; }

  async kill(options: {
    preserveTransportQueue?: boolean;
    detachProviderSession?: boolean;
    cancelOrigin?: ProviderCancelOrigin;
  } = {}): Promise<void> {
    this.stopCodexRolloutBackstop();
    if (this._backgroundSubagentWakeTimer) clearTimeout(this._backgroundSubagentWakeTimer);
    this._backgroundSubagentWakeTimer = null;
    this._activeBackgroundSubagents.clear();
    this._pendingBackgroundSubagentWake.clear();
    this._activeDelegationNotificationAdmissions.clear();
    for (const unsub of this._unsubscribes) unsub();
    this._unsubscribes = [];

    this._pendingThreadRotation = false;
    this._skipIdleSilenceWaitOnRetry = false;
    const pendingCloseSid = this._pendingCloseOldSessionId;
    this._pendingCloseOldSessionId = null;
    try {
      if (this._providerSessionId || pendingCloseSid) {
        const sidToClose = this._providerSessionId ?? pendingCloseSid!;
        if (options.cancelOrigin && this.provider.cancel) {
          let cancelTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              Promise.resolve(this.provider.cancel(sidToClose, { origin: options.cancelOrigin })).catch(() => {}),
              new Promise<void>((resolve) => {
                cancelTimer = setTimeout(resolve, 2_000);
                cancelTimer.unref?.();
              }),
            ]);
          } finally {
            if (cancelTimer) clearTimeout(cancelTimer);
          }
        }
        if (options.detachProviderSession && this.provider.detachSession) {
          await this.provider.detachSession(sidToClose);
        } else {
          await this.provider.endSession(sidToClose);
        }
      }
    } finally {
      this._providerSessionId = null;
      if (this._activeTurn) {
        this._activeTurn.reject({ code: 'CANCELLED', message: 'Session killed', recoverable: false });
      }
      this.rollbackActiveSummarySyncReservation();
      this._sending = false;
      this._activeTurn = null;
      this.settleActiveDispatchHandoffs(this._activeDispatchEntries, {
        providerStarted: this._activeDispatchProviderStarted,
        providerAccepted: this._activeDispatchProviderAccepted,
        sideEffectEvidence: this._activeDispatchHasSideEffectEvidence,
        reason: 'session_killed',
      });
      this._activeDispatchEntries = [];
      this.closeOpenTools('cancelled', 'user_cancelled');
      this.clearStalePendingCancelFallbackTimer();
      this._activeDispatchCancelled = false;
      this._activeDispatchProviderStarted = false;
      this._activeDispatchProviderAccepted = false;
      this._compactionObservedDispatch = null;
      this._activeDispatchId = null;
      this._activeDispatchStartedAt = 0;
      this._unacknowledgedActiveAppends = [];
      clearPreEvaluatedParticipantToolDecisions(this.sessionKey);
      this._activeDispatchStaleRecoveryStarted = false;
      this._locallyCancelledDispatchIds.clear();
      this._externalCancelIssuedDispatchIds.clear();
      this._confirmingStopDispatchIds.clear();
      this.clearLateStopConfirmations();
      this._unconfirmedProviderStop = false;
      this._locallyCancelledActivityGenerations.clear();
      this._currentActivityGenerationLocallyCancelled = false;
      this.clearInferredCompactionObservation();
      this._externalCompletionSettlementsToIgnore = 0;
      this._externalCompletionGraceCancelsToIgnore = 0;
      this._externalCompletionGraceCancelDispatchId = null;
      this._cancelledProviderErrorsToIgnore = 0;
      this.clearRecoverableRetryTimer();
      this.cancelCapacityRetry(false);
      this.clearPendingAuthorityRetryTimer();
      this._pendingAuthorityRetryAttempts.clear();
      this._recoverableDispatchRetries = 0;
      this._recoverableRetryEntryIds = [];
      if (this._pendingMessages.length > 0) {
        const pendingBeforeClear = [...this._pendingMessages];
        if (options.preserveTransportQueue) {
          const preservedIds = new Set(getResendEntries(this.sessionKey).map((entry) => entry.clientMessageId ?? entry.commandId));
          const unpreservedCollabEntries = pendingBeforeClear.filter((entry) => {
            const collabMsgId = entry.collabMessageId ?? extractCollabMessageIdFromSharedActor(entry.sharedActor);
            return Boolean(collabMsgId) && !preservedIds.has(entry.clientMessageId);
          });
          for (const entry of unpreservedCollabEntries) {
            try {
              getTransportQueueStore().drop(this.sessionKey, entry.clientMessageId, 'user_cleared', undefined, this.queueRecipient ?? null);
            } catch (err) {
              logger.warn({ err, sessionKey: this.sessionKey, clientMessageId: entry.clientMessageId }, 'transport queue sqlite drop failed for unpreserved collab pending entry on kill');
            }
          }
          this.cancelDroppedCollabEntries(unpreservedCollabEntries, 'runtime_killed_unpreserved');
          logger.info(
            { sessionKey: this.sessionKey, pendingCount: this._pendingMessages.length },
            'transport runtime kill cleared local pending messages after preserving queue authority',
          );
        } else {
          this.cancelDroppedCollabEntries(pendingBeforeClear, 'runtime_killed');
          logger.warn(
            { sessionKey: this.sessionKey, pendingCount: this._pendingMessages.length },
            'transport runtime kill cleared pending messages',
          );
          try {
            const resetSnapshot = getTransportQueueStore().reset(this.sessionKey, 'user_clear');
            timelineEmitter.emit(this.sessionKey, 'transport.queue.reset', {
              type: 'transport.queue.reset',
              sessionName: this.sessionKey,
              queueEpoch: resetSnapshot.queueEpoch || 'ephemeral',
              queueAuthorityId: resetSnapshot.queueAuthorityId || 'ephemeral',
              pendingMessageVersion: resetSnapshot.pendingMessageVersion ?? this._pendingVersion,
              resetReason: 'user_clear',
            }, { source: 'daemon', confidence: 'high' });
          } catch (err) {
            logger.warn({ err, sessionKey: this.sessionKey }, 'transport queue sqlite reset failed during runtime kill');
          }
        }
        this._pendingVersion++;
      }
      this._pendingMessages = [];
      this.setStatus('idle');
      // Per-session memory injection history is daemon-scoped to this session;
      // a kill ends that scope. clear() is called on session.clear separately.
      clearRecentInjectionHistory(this.sessionKey);
    }
  }

  getHistory(): AgentMessage[] { return [...this._history]; }

  // ── Internal ────────────────────────────────────────────────────────────────

  private bindActiveSummarySyncReservation(
    dispatchId: number,
    reservation: SummarySyncReservation | undefined,
  ): void {
    if (!reservation) return;
    if (this._activeSummarySyncReservation) {
      logger.warn(
        {
          sessionKey: this.sessionKey,
          previousDispatchId: this._activeSummarySyncReservation.dispatchId,
          dispatchId,
        },
        'transport runtime replaced an unsettled summary-sync reservation',
      );
      rollbackSummarySyncReservation(this._activeSummarySyncReservation.reservation);
    }
    this._activeSummarySyncReservation = { dispatchId, reservation };
  }

  private commitActiveSummarySyncReservation(expectedDispatchId?: number): void {
    const active = this._activeSummarySyncReservation;
    if (!active || (expectedDispatchId !== undefined && active.dispatchId !== expectedDispatchId)) return;
    this._activeSummarySyncReservation = null;
    commitSummarySyncReservation(active.reservation);
  }

  private rollbackActiveSummarySyncReservation(expectedDispatchId?: number): void {
    const active = this._activeSummarySyncReservation;
    if (!active || (expectedDispatchId !== undefined && active.dispatchId !== expectedDispatchId)) return;
    this._activeSummarySyncReservation = null;
    rollbackSummarySyncReservation(active.reservation);
  }

  private setStatus(status: AgentStatus): void {
    if (status === 'idle' && this.drainPendingIfNoActiveTurn('setStatus')) return;
    if (status === 'idle') {
      const activity = this.getActivitySnapshot();
      if (activity.blockingWorkCount > 0 || activity.backgroundKeepsSessionRunning) {
        logger.warn(
          { sessionKey: this.sessionKey, activity },
          'transport runtime clean idle deferred because activity reconciler still reports active work',
        );
        status = 'tool_running';
      }
    }
    if (this._status === status) return;
    this._status = status;
    if (this.isInProgressStatus(status)) {
      this.startCodexRolloutBackstop();
    } else if (!this._sending && !this._activeTurn && this._activeDispatchEntries.length === 0) {
      this.stopCodexRolloutBackstop();
    }
    if (!this._onStatusChange) return;
    // Cx1 §2 / observer-isolation fix (audit 0419d1ac-1f4) — the status
    // observer is an external callback (registered by
    // `wireTransportCallbacks` in session-manager.ts) that synchronously
    // emits timeline events. State-machine progress MUST NOT depend on
    // observer success: a throwing listener used to propagate through
    // `setStatus` and abort `_dispatchTurn`'s sync prologue (N-R7),
    // leaving runtime wedged. Catch + warn; never let observer exceptions
    // tear down the state machine.
    try {
      this._onStatusChange(status);
    } catch (err) {
      logger.warn(
        { err, providerSessionId: this._providerSessionId, status },
        'setStatus: onStatusChange listener threw',
      );
    }
  }

  /**
   * Clear a stale `AUTH_FAILED` error state on an idle/error runtime after
   * login succeeded so the session returns to `idle` without manual restart.
   * Never interrupts active turns or clears non-auth errors.
   */
  clearAuthFailedState(opts?: { providerAuthRefreshed?: boolean }): boolean {
    if (this._sending || this._activeTurn) return false;
    let changed = false;
    if (opts?.providerAuthRefreshed && this._needsAuthRefreshBeforeNextSend) {
      this._needsAuthRefreshBeforeNextSend = false;
      changed = true;
    }
    if (this._lastProviderError?.code !== PROVIDER_ERROR_CODES.AUTH_FAILED) {
      return changed;
    }
    this._lastProviderError = null;
    this._lastProviderErrorAt = 0;
    if (this._status === 'error') {
      this.setStatus('idle');
    }
    return true;
  }

  private recordProviderError(error: ProviderError): void {
    this._lastProviderError = {
      code: error.code,
      message: error.message,
      recoverable: error.recoverable,
    };
    this._lastProviderErrorAt = Date.now();
    if (error.code === PROVIDER_ERROR_CODES.AUTH_FAILED) {
      this._needsAuthRefreshBeforeNextSend = true;
    }
    if (
      error.code === PROVIDER_ERROR_CODES.AUTH_FAILED
      && isAutoLoginCapableAgentType(this.provider.id)
      && getActiveServerLink()
    ) {
      providerAuthManager.maybeStartAutoAuth(this.provider.id, error, this.sessionKey);
    }
  }

  private sdkTurnLostRecoveryKey(metadata: SdkTurnLostRecoveryMetadata): string {
    const generation = this._activeDispatchEntries.length > 0
      ? this.currentActivityGeneration()
      : metadata.activityGeneration;
    return `${this.sessionKey}:${normalizeActivityGeneration(generation) ?? 'unknown'}:${metadata.reason}`;
  }

  private sdkTurnLostRecoveryBudgetUsed(metadata: SdkTurnLostRecoveryMetadata): number {
    const key = this.sdkTurnLostRecoveryKey(metadata);
    return this._sdkTurnLostRecoveryAttempts.get(key) ?? 0;
  }

  private consumeSdkTurnLostRecoveryBudget(metadata: SdkTurnLostRecoveryMetadata): boolean {
    const key = this.sdkTurnLostRecoveryKey(metadata);
    const used = this._sdkTurnLostRecoveryAttempts.get(key) ?? 0;
    if (used >= MAX_SDK_TURN_LOST_RECOVERY_ATTEMPTS) return false;
    this._sdkTurnLostRecoveryAttempts.set(key, used + 1);
    return true;
  }

  private sdkTurnLostRecoveryCorrelationId(metadata: SdkTurnLostRecoveryMetadata): string {
    return metadata.correlationId
      ?? metadata.recoveryAttemptId
      ?? `${this.sessionKey}:${normalizeActivityGeneration(metadata.activityGeneration) ?? 'unknown'}:${metadata.classifier}`;
  }

  private emitSdkTurnLostRecoveryPhase(
    metadata: SdkTurnLostRecoveryMetadata,
    phase: SdkTurnLostRecoveryPhase,
    replayDecision?: SdkTurnLostReplayDecision | string,
  ): void {
    const correlationId = this.sdkTurnLostRecoveryCorrelationId(metadata);
    const dedupKey = `${correlationId}:${phase}`;
    if (this._sdkTurnLostRecoveryPhaseKeys.has(dedupKey)) return;
    this._sdkTurnLostRecoveryPhaseKeys.add(dedupKey);
    const recovery = {
      ...metadata,
      phase,
      correlationId,
      ...(replayDecision ? { replayDecision } : {}),
    };
    const payload = {
      status: SDK_TURN_LOST_RECOVERY_STATUS,
      phase,
      reason: SDK_TURN_LOST_RECOVERY_REASON,
      correlationId,
      recovery,
    };
    timelineEmitter.emit(this.sessionKey, 'agent.status', payload, {
      source: 'daemon',
      confidence: 'high',
      eventId: `transport-runtime-recovery:${this.sessionKey}:${correlationId}:${phase}`,
    });
    void appendTransportEvent(this.sessionKey, {
      type: 'agent.status',
      sessionId: this.sessionKey,
      ...payload,
    });
  }

  private markSdkTurnLostRecoveredOnProviderActivity(): void {
    const attempt = this._sdkTurnLostRecoveryAttempt;
    if (!attempt || attempt.status === 'recovered' || attempt.status === 'failed') return;
    if (attempt.expectedReplacementDispatchId === undefined || attempt.expectedReplacementGeneration === undefined) return;
    if (this._activeDispatchId !== attempt.expectedReplacementDispatchId) return;
    if (!sameActivityGeneration(this.currentActivityGeneration(), attempt.expectedReplacementGeneration)) return;
    if (!this._activeDispatchProviderStarted || !attempt.providerAccepted) return;
    attempt.status = 'recovered';
    this.emitSdkTurnLostRecoveryPhase(attempt.metadata, SDK_TURN_LOST_RECOVERY_PHASES.RECOVERED, 'safe_replay');
    this._sdkTurnLostRecoveryAttempt = null;
  }

  private bindSdkTurnLostReplacementDispatch(dispatchId: number, entries: PendingTransportMessage[]): void {
    const attempt = this._sdkTurnLostRecoveryAttempt;
    if (!attempt || attempt.status !== 'recovering') return;
    const dispatchedIds = new Set(entries.map((entry) => entry.clientMessageId));
    if (!attempt.replayEntryIds.every((id) => dispatchedIds.has(id))) return;
    attempt.expectedReplacementDispatchId = dispatchId;
    attempt.expectedReplacementGeneration = this.currentActivityGeneration();
    attempt.providerAccepted = false;
    attempt.status = 'awaiting_replacement_activity';
  }

  private markSdkTurnLostReplacementProviderAccepted(dispatchId: number): void {
    const attempt = this._sdkTurnLostRecoveryAttempt;
    if (!attempt || attempt.status !== 'awaiting_replacement_activity') return;
    if (attempt.expectedReplacementDispatchId !== dispatchId) return;
    if (!sameActivityGeneration(this.currentActivityGeneration(), attempt.expectedReplacementGeneration)) return;
    attempt.providerAccepted = true;
  }

  private makeSdkTurnLostFailure(metadata: SdkTurnLostRecoveryMetadata, replayDecision: string): ProviderError {
    return {
      code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
      message: 'Codex SDK turn ended before completion. Please continue or resend if appropriate.',
      recoverable: false,
      details: {
        reason: SDK_TURN_LOST_RECOVERY_REASON,
        localSessionKey: this.sessionKey,
        providerId: this.provider.id,
        providerSessionId: this._providerSessionId ?? undefined,
        activityGeneration: this.currentActivityGeneration(),
        classifier: metadata.classifier,
        replayDecision,
        recoveryAttemptId: metadata.recoveryAttemptId,
        correlationId: metadata.correlationId,
      },
    };
  }

  private failSdkTurnLostRecovery(metadata: SdkTurnLostRecoveryMetadata, replayDecision: string): void {
    const existingAttempt = this._sdkTurnLostRecoveryAttempt;
    if (existingAttempt) existingAttempt.status = 'failed';
    this.emitSdkTurnLostRecoveryPhase(metadata, SDK_TURN_LOST_RECOVERY_PHASES.FAILED, replayDecision);
    const failure = this.makeSdkTurnLostFailure(metadata, replayDecision);
    this.recordProviderError(failure);
    logger.warn(
      {
        sessionKey: this.sessionKey,
        provider: this.provider.id,
        reason: SDK_TURN_LOST_RECOVERY_REASON,
        classifier: metadata.classifier,
        replayDecision,
        activeDispatchCount: this._activeDispatchEntries.length,
        pendingCount: this._pendingMessages.length,
      },
      'transport runtime sdk turn lost recovery failed',
    );
    this._sending = false;
    this.clearInferredCompactionObservation();
    this.rollbackActiveSummarySyncReservation(this._activeDispatchId ?? undefined);
    this._activeTurn?.reject(failure);
    this._activeTurn = null;
    this.closeOpenTools('errored', 'provider_error');
    this.clearStalePendingCancelFallbackTimer();
    const activeEntries = this._activeDispatchEntries;
    this.settleActiveDispatchHandoffs(activeEntries, {
      providerStarted: this._activeDispatchProviderStarted,
      providerAccepted: this._activeDispatchProviderAccepted,
      sideEffectEvidence: this._activeDispatchHasSideEffectEvidence,
      reason: replayDecision,
    });
    this._activeDispatchProviderStarted = false;
    this._activeDispatchCancelled = false;
    this._activeDispatchHasSideEffectEvidence = false;
    this._sdkTurnLostRecoveryAttempt = null;
    this.clearActiveDispatchOwner();
    this._activeDispatchStaleRecoveryStarted = false;
    this._activeDispatchEntries = [];
    this.setStatus('error');
  }

  private settleSdkTurnLostWithoutReplay(metadata: SdkTurnLostRecoveryMetadata, replayDecision: string): void {
    const existingAttempt = this._sdkTurnLostRecoveryAttempt;
    if (existingAttempt) existingAttempt.status = 'failed';
    logger.warn(
      {
        sessionKey: this.sessionKey,
        provider: this.provider.id,
        reason: SDK_TURN_LOST_RECOVERY_REASON,
        classifier: metadata.classifier,
        replayDecision,
        activeDispatchCount: this._activeDispatchEntries.length,
        pendingCount: this._pendingMessages.length,
      },
      'transport runtime sdk turn lost after side effects; preserving emitted output and settling without replay',
    );
    this.closeOpenTools('errored', 'provider_error');
    this._sending = false;
    this.clearInferredCompactionObservation();
    this.rollbackActiveSummarySyncReservation(this._activeDispatchId ?? undefined);
    this._activeTurn?.resolve();
    this._activeTurn = null;
    this.clearStalePendingCancelFallbackTimer();
    const activeEntries = this._activeDispatchEntries;
    this.settleActiveDispatchHandoffs(activeEntries, {
      providerStarted: this._activeDispatchProviderStarted,
      providerAccepted: this._activeDispatchProviderAccepted,
      sideEffectEvidence: true,
      forceTerminal: true,
      reason: replayDecision,
    });
    this._activeDispatchProviderStarted = false;
    this._activeDispatchCancelled = false;
    this._activeDispatchHasSideEffectEvidence = false;
    this._sdkTurnLostRecoveryAttempt = null;
    this.clearActiveDispatchOwner();
    this._activeDispatchStaleRecoveryStarted = false;
    this._activeDispatchEntries = [];
    if (!this._drainPending()) this.setStatus('idle');
  }

  private handleSdkTurnLostRecovery(error: ProviderError): boolean {
    const unscopedMetadata = readSdkTurnLostRecoveryMetadata(error);
    if (!unscopedMetadata) return false;
    const metadata = readSdkTurnLostRecoveryMetadata(error, {
      expectedSessionName: this.sessionKey,
      expectedProviderSessionId: this._providerSessionId ?? undefined,
    }) ?? unscopedMetadata;
    const belongsToRuntime = metadata.sessionName === this.sessionKey
      || metadata.localSessionKey === this.sessionKey
      || (!!this._providerSessionId && metadata.providerSessionId === this._providerSessionId);
    if (!belongsToRuntime) return true;
    if (this._currentActivityGenerationLocallyCancelled || this._activeDispatchCancelled) {
      this.failSdkTurnLostRecovery(metadata, 'unsafe_terminal');
      return true;
    }
    if (!sameActivityGeneration(metadata.activityGeneration, this.currentActivityGeneration())) {
      this.failSdkTurnLostRecovery(metadata, 'unsafe_ambiguous');
      return true;
    }
    if (metadata.replayDecision === 'unsafe_side_effect') {
      this.settleSdkTurnLostWithoutReplay(metadata, metadata.replayDecision);
      return true;
    }
    if (metadata.replayDecision !== 'pending' && metadata.replayDecision !== 'safe_replay') {
      this.failSdkTurnLostRecovery(metadata, metadata.replayDecision);
      return true;
    }
    if (this._activeDispatchEntries.length === 0 || !this._activeTurn) {
      this.failSdkTurnLostRecovery(metadata, 'unsafe_ambiguous');
      return true;
    }
    // The SDK turn-lost classifier's explicit `safe_replay` decision is a
    // stronger proof than the transport's send-start hook: the adapter can
    // invoke that hook before it has accepted a turn, and existing providers
    // use this path for that pre-acceptance loss.  Only concrete side effects
    // or an open tool force no-replay here; STOP/onError paths still classify
    // provider-started work as ambiguous through the shared helper.
    if (this._activeDispatchHasSideEffectEvidence || this._openTools.size > 0) {
      this.settleSdkTurnLostWithoutReplay(metadata, 'unsafe_side_effect');
      return true;
    }
    if (!this.consumeSdkTurnLostRecoveryBudget(metadata)) {
      this.failSdkTurnLostRecovery(metadata, 'budget_exhausted');
      return true;
    }

    const replayEntries = this._activeDispatchEntries.map((entry) => ({ ...entry }));
    const recoveryMetadata = { ...metadata, replayDecision: 'safe_replay' as const };
    this._sdkTurnLostRecoveryAttempt = {
      metadata: recoveryMetadata,
      correlationId: this.sdkTurnLostRecoveryCorrelationId(recoveryMetadata),
      replayEntryIds: replayEntries.map((entry) => entry.clientMessageId),
      sourceGeneration: this.currentActivityGeneration(),
      status: 'detected',
      providerAccepted: false,
    };
    this.emitSdkTurnLostRecoveryPhase(recoveryMetadata, SDK_TURN_LOST_RECOVERY_PHASES.DETECTED, 'safe_replay');
    this.emitSdkTurnLostRecoveryPhase(metadata, SDK_TURN_LOST_RECOVERY_PHASES.RECOVERING, 'safe_replay');
    this._sdkTurnLostRecoveryAttempt.status = 'recovering';
    logger.warn(
      {
        sessionKey: this.sessionKey,
        provider: this.provider.id,
        reason: SDK_TURN_LOST_RECOVERY_REASON,
        classifier: metadata.classifier,
        attempt: this.sdkTurnLostRecoveryBudgetUsed(metadata),
        maxAttempts: MAX_SDK_TURN_LOST_RECOVERY_ATTEMPTS,
        activeDispatchCount: replayEntries.length,
        pendingCount: this._pendingMessages.length,
      },
      'transport runtime accepted sdk turn lost recovery; re-queueing original dispatch for safe replay',
    );
    this._sending = false;
    this.clearInferredCompactionObservation();
    this.settleActiveDispatchHandoffs(this._activeDispatchEntries, { reason: 'safe_replay' });
    this.rollbackActiveSummarySyncReservation(this._activeDispatchId ?? undefined);
    this._activeTurn.resolve();
    this._activeTurn = null;
    // The lost turn's tool calls end with it; the replayed turn starts clean.
    this.closeOpenTools('abandoned', 'generation_rollover');
    this.clearStalePendingCancelFallbackTimer();
    this._activeDispatchEntries = [];
    this._activeDispatchProviderStarted = false;
    this._activeDispatchCancelled = false;
    this._activeDispatchHasSideEffectEvidence = false;
    this.clearActiveDispatchOwner();
    this._activeDispatchStaleRecoveryStarted = false;
    this._pendingMessages.unshift(...replayEntries);
    this._pendingVersion++;
    this._ignoreProviderSnapshotForNextLocalStopDrain = true;
    if (!this._drainPending()) this.setStatus('thinking');
    return true;
  }

  private clearStalePendingCancelFallbackTimer(): void {
    if (!this._stalePendingCancelFallbackTimer) return;
    clearTimeout(this._stalePendingCancelFallbackTimer);
    this._stalePendingCancelFallbackTimer = null;
  }

  private clearRecoverableRetryTimer(): void {
    if (!this._recoverableRetryTimer) return;
    clearTimeout(this._recoverableRetryTimer);
    this._recoverableRetryTimer = null;
  }

  /** Durable (SQLite) admission of one pending entry, exactly as `send()` queues it. Throws like the store does. */
  private enqueueEntryDurably(
    entry: PendingTransportMessage,
    placement: QueuePlacement,
    evictSameId = false,
  ) {
    const effectiveCommandId = entry.commandId?.trim() || entry.clientMessageId;
    const isCronEntry = Boolean(extractCronScheduleId(effectiveCommandId));
    return getTransportQueueStore().enqueueWithCapacityEviction({
      sessionName: this.sessionKey,
      ...(this.queueRecipient ? { recipient: this.queueRecipient } : {}),
      clientMessageId: entry.clientMessageId,
      commandId: effectiveCommandId,
      text: entry.text,
      placement,
      activityGeneration: normalizeActivityGeneration(this.currentActivityGeneration()) ?? undefined,
      privateMaterialJson: JSON.stringify({
        clientMessageId: entry.clientMessageId,
        ...(entry.collabMessageId ? { collabMessageId: entry.collabMessageId } : {}),
        ...(entry.quickCollabMirror ? { quickCollabMirror: entry.quickCollabMirror } : {}),
        ...(entry.quickCollabWakeupCoverage ? { quickCollabWakeupCoverage: entry.quickCollabWakeupCoverage } : {}),
        ...(entry.busyOnlySteering ? { busyOnlySteering: true } : {}),
        text: entry.text,
        ...(entry.providerText != null ? { providerText: entry.providerText } : {}),
        ...(entry.aliasAudit ? { aliasAudit: entry.aliasAudit } : {}),
        ...(entry.messageOrigin ? { messageOrigin: entry.messageOrigin } : {}),
        ...(entry.messagePreamble ? { messagePreamble: entry.messagePreamble } : {}),
        ...(entry.targetMachineNodeId ? { targetMachineNodeId: entry.targetMachineNodeId } : {}),
        ...(entry.attachments?.length ? { attachmentRefs: entry.attachments } : {}),
        ...(entry.sharedActor ? { sharedActorEnvelope: entry.sharedActor } : {}),
        ...(entry.sharedMachineAuthority ? { sharedMachineAuthority: entry.sharedMachineAuthority } : {}),
        ...(entry.ownerMachineAuthority ? { ownerMachineAuthority: entry.ownerMachineAuthority } : {}),
        ...(entry.timelineCommitted ? { timelineCommitted: true } : {}),
        ...(entry.historyCommitted ? { historyCommitted: true } : {}),
        ...(entry.deliveryMode ? { deliveryMode: entry.deliveryMode } : {}),
        ...(entry.appendFallbackReason ? { appendFallbackReason: entry.appendFallbackReason } : {}),
        ...(entry.activeTurnDeliveryKind
          ? { activeTurnDeliveryKind: entry.activeTurnDeliveryKind }
          : {}),
        ...(entry.peerAudit ? { peerAudit: entry.peerAudit } : {}),
        ...(entry.delegationReply ? { delegationReply: entry.delegationReply } : {}),
        ...(entry.commandMode ? { commandMode: true } : {}),
        ...(entry.askAnswer ? { askAnswer: true } : {}),
        ...(entry.askAsyncAnswer ? { askAsyncAnswer: true } : {}),
        ...(entry.askToolUseId ? { askToolUseId: entry.askToolUseId } : {}),
        ...(entry.askQuestionEventId ? { askQuestionEventId: entry.askQuestionEventId } : {}),
        ...(entry.askAnswerCommandId ? { askAnswerCommandId: entry.askAnswerCommandId } : {}),
        ...(entry.askQuestionBlocked ? { askQuestionBlocked: true } : {}),
        ...(entry.restoreAppendAfterAsk ? { restoreAppendAfterAsk: true } : {}),
        ...(entry.askDeferredInternal ? { askDeferredInternal: true } : {}),
        ...(Object.prototype.hasOwnProperty.call(entry, 'askOriginalDeliveryMode')
          ? { askOriginalDeliveryMode: entry.askOriginalDeliveryMode ?? null }
          : {}),
        ...(Object.prototype.hasOwnProperty.call(entry, 'askOriginalActiveTurnDeliveryKind')
          ? { askOriginalActiveTurnDeliveryKind: entry.askOriginalActiveTurnDeliveryKind ?? null }
          : {}),
        ...(entry.askQuestionAutoNudge ? { askQuestionAutoNudge: true } : {}),
        ...(entry.supervisionReference ? { supervisionReference: entry.supervisionReference } : {}),
        ...(entry.registeredSystemContract ? { registeredSystemContract: entry.registeredSystemContract } : {}),
        ...(entry.nonEvictable || entry.noExpiry || isCronEntry ? { nonEvictable: true } : {}),
        ...(entry.noExpiry || isCronEntry ? { noExpiry: true } : {}),
        ...(typeof entry.cronOrder === 'number' ? { cronOrder: entry.cronOrder } : {}),
        ...(entry.commandId ? { commandId: entry.commandId } : {}),
        ...(entry.cronRun ? { cronRun: entry.cronRun } : {}),
      }),
      ...(entry.nonEvictable || entry.noExpiry || isCronEntry ? { nonEvictable: true } : {}),
      ...(typeof entry.cronOrder === 'number' ? { cronOrder: entry.cronOrder } : {}),
      ...(typeof entry.authorityIssueSeq === 'number' ? { authorityIssueSeq: entry.authorityIssueSeq } : {}),
      ...(entry.supervisionReference
        ? { supervisionReference: entry.supervisionReference }
        : {}),
    }, evictSameId ? entry.clientMessageId : undefined);
  }

  private cancelDroppedCollabEntries(entries: readonly PendingTransportMessage[], reason: string): void {
    let released = false;
    for (const entry of entries) {
      const collabMsgId = entry.collabMessageId ?? extractCollabMessageIdFromSharedActor(entry.sharedActor);
      if (collabMsgId) {
        notifyCollabResendCancelled(collabMsgId, this.sessionKey, reason);
        released = true;
      }
    }
    if (released) {
      notifyRootTreeBusyReleased(this.sessionKey);
    }
  }

  private clearCapacityRetryTimer(): void {
    if (this._capacityRetryTimer) clearTimeout(this._capacityRetryTimer);
    this._capacityRetryTimer = null;
    this._capacityRetryAt = 0;
    if (this._capacityRetrySuccessTimer) clearTimeout(this._capacityRetrySuccessTimer);
    this._capacityRetrySuccessTimer = null;
  }

  /**
   * End the capacity-retry episode: the turn went through, the user stopped it, or the failure turned permanent. With
   * `dropEntries` the retried turn is abandoned too (STOP): removed from memory AND from the durable queue, so a restart cannot
   * resurrect it.
   */
  private cancelCapacityRetry(dropEntries = true): void {
    const wasActive = this._capacityRetryStartedAt > 0;
    this.clearCapacityRetryTimer();
    if (dropEntries && this._capacityRetryEntryIds.length > 0) {
      const ids = new Set(this._capacityRetryEntryIds);
      const droppedEntries = this._pendingMessages.filter((entry) => ids.has(entry.clientMessageId));
      this._pendingMessages = this._pendingMessages.filter((entry) => !ids.has(entry.clientMessageId));
      for (const id of ids) {
        try {
          getTransportQueueStore().drop(this.sessionKey, id, 'user_cleared', undefined, this.queueRecipient ?? null);
        } catch (err) {
          logger.warn({ err, sessionKey: this.sessionKey, clientMessageId: id }, 'transport queue sqlite drop failed while cancelling capacity retry');
        }
      }
      this.cancelDroppedCollabEntries(droppedEntries, 'capacity_retry_cancelled');
      this._pendingVersion++;
    }
    this._capacityRetryEntryIds = [];
    this._capacityRetryAttempt = 0;
    this._capacityRetryStartedAt = 0;
    this._capacityRetryError = '';
    if (wasActive) {
      logger.info({ sessionKey: this.sessionKey }, 'transport provider capacity retry episode ended');
      this.notifyCapacityRetryChange(false);
    }
  }

  private notifyCapacityRetryChange(active: boolean): void {
    if (!this.onCapacityRetryChange) return;
    try {
      this.onCapacityRetryChange(active);
    } catch (err) {
      logger.warn({ err, sessionKey: this.sessionKey }, 'onCapacityRetryChange listener threw');
    }
  }

  private isCapacityRetryError(error: ProviderError): boolean {
    if (error.code === 'TRANSPORT_TURN_TIMEOUT') return false;
    return shouldRetryProviderErrorWithBackoff(error);
  }

  /**
   * Capacity retry is admissible only before the provider boundary.  A send
   * that has started, been accepted, or produced side-effect evidence has an
   * unknown outcome; releasing its handoff would allow restart/lease expiry
   * to redeliver an old message.  Keep this predicate centralized so callback
   * and promise-rejection paths cannot drift apart.
   */
  private canRetryBeforeProviderBoundary(error?: ProviderError): boolean {
    // Some providers (notably Codex app-server) explicitly report that a
    // capacity refusal happened before a turn was admitted.  That structured
    // proof is safe to retry even though the transport call itself already
    // started; generic/ambiguous late capacity errors remain terminal.
    const details = error?.details;
    if (this.isCapacityRetryError(error ?? { code: '', message: '', recoverable: false })
      && details
      && typeof details === 'object'
      && !Array.isArray(details)
      && (details as { providerAdmission?: unknown }).providerAdmission === 'rejected') {
      return true;
    }
    return !this._activeDispatchProviderStarted
      && !this._activeDispatchProviderAccepted
      && !this._activeDispatchHasSideEffectEvidence;
  }

  /** Would `requeueAndScheduleCapacityRetry` take this failure? (Decided before the per-failure log line, which it must not spam.) */
  private willRetryAsCapacity(error: ProviderError): boolean {
    return this._activeDispatchEntries.length > 0 && this.isCapacityRetryError(error);
  }

  private scheduleCapacityRetryTimer(): void {
    this.clearCapacityRetryTimer();
    const delay = capacityRetryDelayMs(this._capacityRetryAttempt);
    this._capacityRetryAt = Date.now() + delay;
    this._capacityRetryTimer = setTimeout(() => this.runCapacityRetry(), delay);
    this._capacityRetryTimer.unref?.();
  }

  /** The retry timer fired: send the retried turn again, or keep waiting if the runtime is not free to take it yet. */
  private runCapacityRetry(): void {
    this._capacityRetryTimer = null;
    this._capacityRetryAt = 0;
    if (this._capacityRetryEntryIds.length === 0) return;
    const queued = new Set(this._pendingMessages.map((entry) => entry.clientMessageId));
    this._capacityRetryEntryIds = this._capacityRetryEntryIds.filter((id) => queued.has(id));
    if (this._capacityRetryEntryIds.length === 0) {
      // The user removed the retried turn from the queue: nothing left to retry.
      this.cancelCapacityRetry(false);
      if (!this._drainPending()) this.setStatus('idle');
      return;
    }
    if (!this._sending && !this._activeTurn && this._drainPending()) {
      // Sent again. If it survives without another capacity failure it has gone through: end the episode (clears the notice).
      this._capacityRetrySuccessTimer = setTimeout(() => {
        this._capacityRetrySuccessTimer = null;
        if (this._capacityRetryEntryIds.length === 0 && !this._capacityRetryTimer) this.cancelCapacityRetry(false);
      }, CAPACITY_RETRY_SUCCESS_AFTER_MS);
      this._capacityRetrySuccessTimer.unref?.();
      return;
    }
    // Blocked (other work still open, or a drain deferred): keep the same attempt count and try again shortly. This never
    // gives up and never waits more than the cap.
    this.scheduleCapacityRetryTimer();
  }

  /**
   * A capacity/overload failure of the active dispatch: keep the turn, queue it again (durably, in front) and retry it with
   * the shared 1 → 2 → 4 → 8 → 15 s backoff. There is deliberately no give-up window.
   */
  private requeueAndScheduleCapacityRetry(error: ProviderError): boolean {
    if (!this.isCapacityRetryError(error) || this._activeDispatchEntries.length === 0) return false;
    const now = Date.now();
    const newEpisode = this._capacityRetryStartedAt === 0;
    if (newEpisode) {
      this._capacityRetryAttempt = 0;
      this._capacityRetryStartedAt = now;
    }
    const attempt = this._capacityRetryAttempt + 1;
    this._capacityRetryAttempt = attempt;
    this._capacityRetryError = error.message;
    const entries = this._activeDispatchEntries;
    this._capacityRetryEntryIds = entries.map((entry) => entry.clientMessageId);
    this.releaseDispatchHandoffs(entries);
    // Durable first: a daemon restart during the retry finds the turn in the queue and resumes it.
    for (const entry of [...entries].reverse()) {
      try {
        getTransportQueueStore().clearDeliveryTombstone(this.sessionKey, entry.clientMessageId);
        this.enqueueEntryDurably(entry, 'front', true);
      } catch (err) {
        logger.warn({ err, sessionKey: this.sessionKey, clientMessageId: entry.clientMessageId }, 'transport queue sqlite enqueue failed for capacity retry; keeping the runtime-local queue');
      }
    }
    this._pendingMessages.unshift(...entries);
    this._pendingVersion++;
    this._activeDispatchEntries = [];
    this.scheduleCapacityRetryTimer();
    if (newEpisode) {
      logger.warn(
        { sessionKey: this.sessionKey, attempt, error: error.message },
        'transport provider capacity retry episode started (retrying every <=15s until the provider accepts, STOP, or a permanent error)',
      );
      this.notifyCapacityRetryChange(true);
    } else if (attempt % CAPACITY_RETRY_LOG_EVERY_ATTEMPTS === 0) {
      logger.info(
        { sessionKey: this.sessionKey, attempt, sinceMs: now - this._capacityRetryStartedAt, error: error.message },
        'transport provider capacity retry still failing',
      );
    }
    return true;
  }

  private clearPendingAuthorityRetryTimer(): void {
    if (!this._pendingAuthorityRetryTimer) return;
    clearTimeout(this._pendingAuthorityRetryTimer);
    this._pendingAuthorityRetryTimer = null;
  }

  private schedulePendingAuthorityRetry(entries: PendingTransportMessage[]): void {
    let nextAttempt: number | undefined;
    for (const entry of entries) {
      const previous = this._pendingAuthorityRetryAttempts.get(entry.clientMessageId) ?? 0;
      if (previous >= MAX_PENDING_AUTHORITY_RETRIES) continue;
      const attempt = previous + 1;
      this._pendingAuthorityRetryAttempts.set(entry.clientMessageId, attempt);
      nextAttempt = Math.min(nextAttempt ?? attempt, attempt);
    }
    if (nextAttempt === undefined || this._pendingAuthorityRetryTimer) return;
    const delayMs = Math.min(
      PENDING_AUTHORITY_RETRY_BASE_MS * 2 ** (nextAttempt - 1),
      PENDING_AUTHORITY_RETRY_MAX_MS,
    );
    this._pendingAuthorityRetryTimer = setTimeout(() => {
      this._pendingAuthorityRetryTimer = null;
      if ((!this._providerSessionId && !this._pendingThreadRotation) || this._pendingMessages.length === 0) return;
      if (this.hasActiveTurnWork()) {
        const hasAppendRetry = this._pendingMessages.some((entry) => (
          entry.deliveryMode === MEMORY_MCP_SEND_DELIVERY_MODES.APPEND
          && this._pendingAuthorityRetryAttempts.has(entry.clientMessageId)
        ));
        if (hasAppendRetry) {
          this.scheduleActiveAppendFlush(this._activeDispatchId);
        }
        return;
      }
      this._drainPending();
    }, delayMs);
    this._pendingAuthorityRetryTimer.unref?.();
  }

  /**
   * Recoverable dispatch failure → DO NOT drop the turn. Re-queue the failed
   * message(s) at the FRONT of the pending queue (order preserved) and schedule
   * a capped-exponential-backoff retry drain, keeping the session in-progress.
   * Returns true if a retry was scheduled (caller must return — the turn is
   * still being delivered), false if the retry budget is exhausted (caller
   * falls through to give up: drop + surface error).
   *
   * The natural recovery is the existing onComplete/onError drain (when the
   * provider's current turn finishes, queued work drains and re-dispatches);
   * this backoff timer is the fallback when no such settlement ever arrives.
   */
  private requeueAndScheduleRecoverableRetry(error: ProviderError): boolean {
    if (this._activeDispatchEntries.length === 0) return false;
    if (this._recoverableDispatchRetries >= MAX_RECOVERABLE_DISPATCH_RETRIES) return false;
    this._recoverableDispatchRetries++;
    // Preserve the exact logical turn boundary. New messages can queue during
    // backoff, but must not be merged into this retry because provider-level
    // idempotency keys are derived from these stable client message IDs.
    this._recoverableRetryEntryIds = this._activeDispatchEntries.map(
      (entry) => entry.clientMessageId,
    );
    this.releaseDispatchHandoffs(this._activeDispatchEntries);
    this._pendingMessages.unshift(...this._activeDispatchEntries);
    this._pendingVersion++;
    this._activeDispatchEntries = [];
    const attempt = this._recoverableDispatchRetries;
    const backoffMs = Math.min(
      RECOVERABLE_DISPATCH_RETRY_BASE_MS * 2 ** (attempt - 1),
      RECOVERABLE_DISPATCH_RETRY_MAX_MS,
    );
    logger.warn(
      {
        sessionKey: this.sessionKey,
        provider: this.provider.id,
        errorCode: error.code,
        errorMessage: error.message,
        attempt,
        maxAttempts: MAX_RECOVERABLE_DISPATCH_RETRIES,
        backoffMs,
        pendingCount: this._pendingMessages.length,
      },
      'transport recoverable dispatch failure — re-queued message and scheduled auto-retry',
    );
    this.armRecoverableRetryTimer(backoffMs);
    // In-progress, NOT idle/error: the message is still being delivered.
    this.setStatus('thinking');
    return true;
  }

  private armRecoverableRetryTimer(delayMs: number): void {
    this.clearRecoverableRetryTimer();
    this._recoverableRetryTimer = setTimeout(() => this.runRecoverableRetryTick(), delayMs);
    this._recoverableRetryTimer.unref?.();
  }

  private runRecoverableRetryTick(): void {
    this._recoverableRetryTimer = null;
    if ((!this._providerSessionId && !this._pendingThreadRotation) || this._pendingMessages.length === 0) {
      this._recoverableRetryEntryIds = [];
      return;
    }
    // A turn became active in the meantime (e.g. onComplete already drained the
    // queue) — its settlement owns the next drain.
    if (this._sending || this._activeTurn) return;
    // If the provider has shown activity recently, its current
    // (runtime-untracked) turn is still in progress — re-dispatching now would
    // just hit the same "busy" rejection. Keep waiting (rearm without counting a
    // failure) so the turn's completion drains the queue naturally; only force a
    // re-attempt once the provider has gone quiet (genuinely wedged).
    const skipSilenceWait = this._pendingThreadRotation || this._skipIdleSilenceWaitOnRetry;
    this._skipIdleSilenceWaitOnRetry = false;
    if (!skipSilenceWait && Date.now() - this._lastProviderOutputAt < RECOVERABLE_DISPATCH_RETRY_MAX_MS) {
      this.armRecoverableRetryTimer(RECOVERABLE_DISPATCH_RETRY_MAX_MS);
      return;
    }
    this._drainPending();
  }

  private scheduleStalePendingCancelFallback(dispatchId: number | null): void {
    this.clearStalePendingCancelFallbackTimer();
    const timeoutMs = getTransportStalePendingCancelFallbackMs();
    this._stalePendingCancelFallbackTimer = setTimeout(() => {
      this._stalePendingCancelFallbackTimer = null;
      if (!this._activeDispatchStaleRecoveryStarted) return;
      if (dispatchId !== null && this._activeDispatchId !== dispatchId) return;
      if (this._pendingMessages.length === 0) return;
      logger.warn(
        {
          sessionKey: this.sessionKey,
          status: this._status,
          sending: this._sending,
          activeDispatchCount: this._activeDispatchEntries.length,
          pendingCount: this._pendingMessages.length,
          fallbackMs: timeoutMs,
        },
        'transport stale pending recovery cancel did not settle; abandoning active turn locally',
      );
      this.cancelActiveDispatchLocally(dispatchId);
    }, timeoutMs);
    this._stalePendingCancelFallbackTimer.unref?.();
  }

  /** Dispatch a single turn to the provider. Assumes _sending is false. */
  private _dispatchTurn(
    message: string,
    clientMessageId?: string,
    attachments?: TransportAttachment[],
    dispatchedEntries?: PendingTransportMessage[],
  ): void {
    const dispatchId = ++this._nextDispatchId;
    this._activityGeneration++;
    this.clearInferredCompactionObservation();
    this._lastCompletedTurn = null;
    this._currentActivityGenerationLocallyCancelled = false;
    this.closeOpenTools('abandoned', 'generation_rollover', { olderThanGeneration: this._activityGeneration });
    const dispatchNow = Date.now();
    this._lastActivityAt = dispatchNow;
    this._activeDispatchStartedAt = dispatchNow;
    this._sending = true;
    this.clearTurnAskQuestionState();
    this._activeTurnSawIneligibleAppend = false;
    this._lastProviderError = null;
    this._lastProviderErrorAt = 0;
    this._activeDispatchCancelled = false;
    this._activeDispatchProviderStarted = false;
    this._activeDispatchProviderAccepted = false;
    const initialOriginSource = (dispatchedEntries && dispatchedEntries.length > 0)
      ? (dispatchedEntries.every((entry) => entry.originSource === ADVISORY_COUNCIL_L1_SOURCE)
        ? ADVISORY_COUNCIL_L1_SOURCE
        : undefined)
      : undefined;
    this._activeDispatchOriginSource = initialOriginSource;
    const singleCaptureMsgId = initialOriginSource === ADVISORY_COUNCIL_L1_SOURCE
      && dispatchedEntries?.length === 1
      && dispatchedEntries[0]?.clientMessageId
      ? dispatchedEntries[0].clientMessageId
      : clientMessageId && initialOriginSource === ADVISORY_COUNCIL_L1_SOURCE
        ? clientMessageId
        : undefined;
    if (singleCaptureMsgId) {
      activateSilentDriftAdvisorTurn(this.sessionKey, singleCaptureMsgId);
    } else {
      // A new non-L1 (or non-captured) turn immediately takes over from any
      // lingering timed-out silent isolation mark so normal output stays visible.
      deactivateSilentDriftAdvisorTurn(this.sessionKey);
    }
    this._activeDispatchHasSideEffectEvidence = false;
    this._compactionObservedDispatch = null;
    this.retireExternalCompletionGrace();
    this._activeDispatchId = dispatchId;
    clearPreEvaluatedParticipantToolDecisions(this.sessionKey);
    this._activeDispatchStaleRecoveryStarted = false;
    this._activeDispatchEntries = (dispatchedEntries ?? [{
      clientMessageId: clientMessageId ?? randomUUID(),
      text: message,
      ...(attachments?.length ? { attachments } : {}),
    }]).map((entry) => ({ ...entry }));
    this._lastTurnUserTriggered = this._activeDispatchEntries.some(isUserTriggeredTurnEntry);
    try {
      quickCollabMirrorHooks?.onTurnBound?.(
        this.sessionKey,
        this._activeDispatchEntries.map((entry) => entry.clientMessageId).filter((id): id is string => Boolean(id)),
        { replaceActive: true },
      );
    } catch (err) {
      logger.warn({ err, sessionKey: this.sessionKey }, 'quick-collab mirror onTurnBound hook threw');
    }
    const isPrivateControlDispatch = this._activeDispatchEntries.length > 0
      && this._activeDispatchEntries.every((entry) => !!entry.peerAudit || !!entry.delegationReply);
    // A command-mode turn is byte-clean exactly like a provider slash control:
    // no startup/recall memory, preamble, identity, authored context or handoff.
    // `_drainPending` dispatches a command entry alone, so `every` is `some`.
    const isCommandDispatch = this._activeDispatchEntries.length > 0
      && this._activeDispatchEntries.every((entry) => entry.commandMode === true);
    const isAskAutoNudgeDispatch = this._activeDispatchEntries.length > 0
      && this._activeDispatchEntries.every((entry) => entry.askQuestionAutoNudge === true);
    this.bindSdkTurnLostReplacementDispatch(dispatchId, this._activeDispatchEntries);
    this.notifyTurnAdmitted();

    // Alias expansion (A′): the provider (and runtime history) receive the
    // agent-bound `providerText` while `message` — the ORIGINAL marker text —
    // still drives every human-facing timeline projection and all control-command
    // detection below (`/compact`, `/model`, `isTransportSlashControl`, …). When no
    // entry carries `providerText` this is byte-identical to `message`.
    const providerMessage = this._activeDispatchEntries
      .map((entry) => entry.providerText ?? entry.text)
      .join('\n\n');

    let resolve!: () => void;
    let reject!: (err: ProviderError) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej as (err: ProviderError) => void;
    });
    void promise.catch(() => {}); // prevent unhandled rejection
    this._activeTurn = { promise, resolve, reject };
    let summarySyncReservation: SummarySyncReservation | undefined;

    const historyEntries = this._activeDispatchEntries.filter((entry) => !entry.historyCommitted);
    if (historyEntries.length > 0) {
      this._history.push({
        id: randomUUID(),
        sessionId: this._providerSessionId ?? this._lastInitConfig?.sessionName ?? this.sessionKey,
        kind: 'text',
        role: 'user',
        content: historyEntries.map((entry) => entry.providerText ?? entry.text).join('\n\n'),
        timestamp: Date.now(),
        status: 'complete',
      });
      for (const entry of historyEntries) entry.historyCommitted = true;
    }

    this.setStatus('thinking');

    if (shouldResetTransportPreferenceContextForSessionControl(message)) {
      this._lastInjectedPreferenceContextSignature = null;
      this._lastInjectedSupervisionContractSignature = null;
    }

    if (isSessionCompactCommandText(message) && this.effectiveCompactCapability()?.execution !== 'unsupported') {
      timelineEmitter.emit(this.sessionKey, 'session.state', {
        state: SESSION_CONTROL_TIMELINE_STATE_COMPACTING,
        reason: SESSION_CONTROL_TIMELINE_REASON_USER_COMPACT,
      }, { source: 'daemon', confidence: 'high' });
    }

    void (async () => {
      if (!isTransportSlashControl(message) && !isCommandDispatch && !this._pendingHandoff && this._pendingHandoffReady) {
        // The first target turn must carry the cross-vendor context whenever
        // the worker pack is ready, but session.send itself remains an immediate
        // acknowledgement. Wait only the bounded providerWaitMs window; a slow
        // build is adopted by the guarded launch callback for a later turn.
        const ready = this._pendingHandoffReady;
        this._pendingHandoffReady = undefined;
        const waitMs = this._pendingHandoffWaitMs;
        const timeout = new Promise<undefined>((resolve) => {
          const timer = setTimeout(() => resolve(undefined), waitMs);
          timer.unref?.();
        });
        const pack = await Promise.race([ready.catch(() => undefined), timeout]);
        if (pack && !this._pendingHandoff) this._pendingHandoff = pack;
      }
      if (!isTransportSlashControl(message) && this._providerSessionId && this.provider.checkSessionCompaction) {
        const owner = this._providerSessionId;
        const changed = await this.provider.checkSessionCompaction(owner);
        if (this._providerSessionId !== owner || this.isDispatchLocallyCancelled(dispatchId)) {
          this.cancelActiveDispatchLocally(dispatchId);
          return;
        }
        if (changed) this.reinjectAfterCompaction('compaction', this.resolveActiveTurnOriginSource());
      }
      await this.refreshContextBootstrap({ phase: 'dispatch' });
      if (this.isDispatchLocallyCancelled(dispatchId)) {
        this.cancelActiveDispatchLocally(dispatchId);
        return;
      }
      const isTrueSlashControl = isTransportSlashControl(message);
      const suppressTurnContext = isTrueSlashControl || isCommandDispatch || isAskAutoNudgeDispatch;
      const authority = resolveTransportDispatchAuthority(this.provider, {
        namespace: this._contextNamespace,
        remoteProcessedFreshness: this._contextRemoteProcessedFreshness,
        localProcessedFreshness: this._contextLocalProcessedFreshness,
        retryExhausted: this._contextRetryExhausted,
        sharedPolicyOverride: this._contextSharedPolicyOverride,
      }).authority;
      // Private peer-audit turns must carry only the audit brief. In
      // particular, do not consume first-turn startup memory or run semantic
      // recall: both can contain recent summaries and both emit public
      // memory.context evidence after provider acceptance.
      const suppressMemoryContext = this.incognito || suppressTurnContext || isPrivateControlDispatch;
      const daemonMemoryEnabled = isMemoryDaemonEnabled();
      // The toggle is re-read here, not only at bootstrap: a session whose
      // first-turn memory was assembled before injection was turned off must
      // still honor the switch without a restart. Managed Skills stay.
      const startupInjectionDisabled = !suppressMemoryContext
        && !this._startupMemoryInjected
        && !!this._contextNamespace
        && (!daemonMemoryEnabled || !(await isMemoryInjectionEnabled(this._contextNamespace).catch(() => true)));
      const canUseExistingSkillsOnlyStartup = isSkillsOnlyStartupArtifact(this._startupMemory)
        && !this._managedSkillsStartupDelivered;
      const rawStartupMemory = suppressMemoryContext ? null : startupInjectionDisabled
        ? (canUseExistingSkillsOnlyStartup
            ? this._startupMemory
            : !this._managedSkillsStartupDelivered && this._contextNamespace
              ? (await this.buildExactStartupMemory(this._contextNamespace, { managedSkillsOnly: true })) ?? null
              : null)
        : (this._startupMemory && !isSkillsOnlyStartupArtifact(this._startupMemory)
            ? this._startupMemory
            : (
              !this._startupMemoryInjected && authority.authoritySource === 'processed_local' && this._contextNamespace
                ? (await this.buildExactStartupMemory(this._contextNamespace)) ?? (
                    canUseExistingSkillsOnlyStartup ? this._startupMemory : null
                  )
                : (canUseExistingSkillsOnlyStartup ? this._startupMemory : null)
            ));
      let {
        startupMemory,
        expectedCloudSkillDocsBinding,
        pendingCloudSkillDocsCommit,
        cloudDocsServerId,
        requiresThreadRotation,
        rotateAsShared,
      } = await this.reconcileStartupCloudSkillDocsForTurn(rawStartupMemory, { suppressMemoryContext });
      if (requiresThreadRotation) {
        await this.rotateProviderThreadForAudienceIsolation({ markSharedHistory: rotateAsShared === true });
        const rotatedRawStartup = suppressMemoryContext
          ? null
          : this._startupMemory
            ?? (!this._startupMemoryInjected && authority.authoritySource === 'processed_local' && this._contextNamespace
              ? (await this.buildExactStartupMemory(this._contextNamespace)) ?? null
              : null);
        const postRotate = await this.reconcileStartupCloudSkillDocsForTurn(rotatedRawStartup, { suppressMemoryContext });
        startupMemory = postRotate.startupMemory;
        expectedCloudSkillDocsBinding = postRotate.expectedCloudSkillDocsBinding;
        pendingCloudSkillDocsCommit = postRotate.pendingCloudSkillDocsCommit;
        cloudDocsServerId = postRotate.cloudDocsServerId;
      }
      let externalMcpReconciled = await this.reconcileStartupExternalMcpHintForTurn(
        startupMemory,
        rawStartupMemory,
        { suppressMemoryContext },
      );
      if (externalMcpReconciled.requiresThreadRotation) {
        await this.rotateProviderThreadForAudienceIsolation({ markSharedHistory: externalMcpReconciled.rotateAsShared === true });
        const rotatedRawStartup = suppressMemoryContext
          ? null
          : this._startupMemory
            ?? (!this._startupMemoryInjected && authority.authoritySource === 'processed_local' && this._contextNamespace
              ? (await this.buildExactStartupMemory(this._contextNamespace)) ?? null
              : null);
        const postRotateCloud = await this.reconcileStartupCloudSkillDocsForTurn(rotatedRawStartup, { suppressMemoryContext });
        startupMemory = postRotateCloud.startupMemory;
        expectedCloudSkillDocsBinding = postRotateCloud.expectedCloudSkillDocsBinding;
        pendingCloudSkillDocsCommit = postRotateCloud.pendingCloudSkillDocsCommit;
        cloudDocsServerId = postRotateCloud.cloudDocsServerId;
        externalMcpReconciled = await this.reconcileStartupExternalMcpHintForTurn(
          startupMemory,
          rotatedRawStartup,
          { suppressMemoryContext },
        );
      }
      startupMemory = externalMcpReconciled.startupMemory;
      const expectedExternalMcpExtensionsBinding = externalMcpReconciled.expectedBinding;
      const pendingExternalMcpHintCommit = externalMcpReconciled.pendingCommit;
      const externalMcpServerId = externalMcpReconciled.serverId;
      let externalMcpInvalidatedBeforeSend = false;
      const capturedExternalMcpActorKey = pendingExternalMcpHintCommit?.actorKey ?? null;
      const capturedExternalMcpEpoch = pendingExternalMcpHintCommit?.epoch
        ?? expectedExternalMcpExtensionsBinding?.epoch
        ?? startupMemory?.externalMcpExtensionsBinding?.epoch;
      const checkExternalMcpBeforeSend = (): {
        valid: boolean;
        expectedBinding?: typeof expectedExternalMcpExtensionsBinding;
        historyInvalidated?: boolean;
      } => {
        if (suppressTurnContext || isPrivateControlDispatch || this.incognito) {
          return { valid: true, ...(expectedExternalMcpExtensionsBinding !== undefined ? { expectedBinding: expectedExternalMcpExtensionsBinding } : {}) };
        }
        const liveOrigin = this.getTurnOriginSummary();
        const liveActorKey = this.resolveCanonicalCloudSkillActorKey(liveOrigin, externalMcpServerId);
        if (!this.isExternalMcpThreadAudienceAllowed(undefined, { liveOrigin, liveActorKey })) {
          externalMcpInvalidatedBeforeSend = true;
          this._skipIdleSilenceWaitOnRetry = true;
          return { valid: false, expectedBinding: null, historyInvalidated: true };
        }
        if (!startupMemory?.externalMcpExtensionsCatalog) {
          return { valid: true };
        }
        const liveBinding = buildExpectedExternalMcpExtensionsBinding(liveOrigin);
        const liveEpoch = externalMcpServerId ? readExternalMcpHintCacheEpoch(externalMcpServerId) : undefined;
        const actorMatches = Boolean(
          expectedExternalMcpExtensionsBinding
          && liveBinding
          && liveBinding.actorKind === expectedExternalMcpExtensionsBinding.actorKind
          && liveBinding.authorityDigest === expectedExternalMcpExtensionsBinding.authorityDigest
          && (!capturedExternalMcpActorKey || liveActorKey === capturedExternalMcpActorKey),
        );
        const epochMatches = capturedExternalMcpEpoch == null || liveEpoch === undefined || liveEpoch === capturedExternalMcpEpoch;
        if (!actorMatches || !epochMatches) {
          externalMcpInvalidatedBeforeSend = true;
          return { valid: false, expectedBinding: null };
        }
        return { valid: true, expectedBinding: expectedExternalMcpExtensionsBinding };
      };
      let cloudDocsInvalidatedBeforeSend = false;
      const capturedCloudDocsActorKey = pendingCloudSkillDocsCommit?.actorKey ?? null;
      const capturedCloudDocsEpoch = pendingCloudSkillDocsCommit?.epoch
        ?? expectedCloudSkillDocsBinding?.epoch
        ?? startupMemory?.cloudSkillDocsBinding?.epoch;
      const capturedCloudDocsVerifiedAt = pendingCloudSkillDocsCommit?.verifiedAt ?? null;
      const checkCloudDocsBeforeSend = (): {
        valid: boolean;
        expectedBinding?: CloudSkillDocsBinding | null;
        participantRestricted?: boolean;
        historyInvalidated?: boolean;
      } => {
        const restricted = this.requiresSharedMachineAuthority();
        if (suppressTurnContext || isPrivateControlDispatch || this.incognito) {
          return {
            valid: true,
            ...(expectedCloudSkillDocsBinding !== undefined ? { expectedBinding: expectedCloudSkillDocsBinding } : {}),
            participantRestricted: restricted,
          };
        }
        const liveOrigin = this.getTurnOriginSummary();
        const liveEpoch = cloudDocsServerId ? readCloudSkillDocsCacheEpoch(cloudDocsServerId) : undefined;
        const threadHasHistory = !this.providerIsolatesCloudDocsHistory()
          && (this._deliveredPrivateCloudSkillDocsInThread
            || this._deliveredCloudSkillDocsHadNonEmpty
            || (this._threadCloudSkillDocsScope !== null && this._threadCloudSkillDocsScope.itemIds.length > 0));
        if (!startupMemory?.cloudSkillDocsIndex) {
          const historyState = this.evaluateActiveThreadCloudDocsHistoryValidity();
          if (!historyState.valid) {
            cloudDocsInvalidatedBeforeSend = true;
            this._skipIdleSilenceWaitOnRetry = true;
            return {
              valid: false,
              expectedBinding: null,
              participantRestricted: restricted,
              historyInvalidated: true,
            };
          }
          return { valid: true, participantRestricted: restricted };
        }
        const liveBinding = buildExpectedCloudSkillDocsBinding(liveOrigin);
        const liveActorKey = this.resolveCanonicalCloudSkillActorKey(liveOrigin, cloudDocsServerId);
        const actorMatches = Boolean(
          expectedCloudSkillDocsBinding
          && liveBinding
          && liveBinding.actorKind === expectedCloudSkillDocsBinding.actorKind
          && liveBinding.authorityDigest === expectedCloudSkillDocsBinding.authorityDigest
          && (!capturedCloudDocsActorKey || liveActorKey === capturedCloudDocsActorKey),
        );
        const epochMatches = capturedCloudDocsEpoch == null || liveEpoch === undefined || liveEpoch === capturedCloudDocsEpoch;
        const ttlMatches = capturedCloudDocsVerifiedAt == null
          || (Date.now() - capturedCloudDocsVerifiedAt) < CLOUD_SKILL_DOCS_CACHE_TTL_MS;
        if (!actorMatches || !epochMatches || !ttlMatches) {
          cloudDocsInvalidatedBeforeSend = true;
          if (threadHasHistory) {
            this._skipIdleSilenceWaitOnRetry = true;
          }
          return {
            valid: false,
            expectedBinding: null,
            participantRestricted: restricted,
            historyInvalidated: threadHasHistory,
          };
        }
        return {
          valid: true,
          expectedBinding: expectedCloudSkillDocsBinding,
          participantRestricted: restricted,
        };
      };
      const memoryRecallResult = this.incognito || isPrivateControlDispatch || isAskAutoNudgeDispatch
        ? { artifact: null }
        : suppressTurnContext
        ? {
            artifact: null,
            statusPayload: buildMemoryContextStatusPayload(message.trim().slice(0, 200), 'skipped_control_message', 'message', {
              runtimeFamily: 'transport',
              authoritySource: authority.authoritySource,
              sourceKind: 'local_processed',
            }),
          }
        : await this.buildTransportMessageRecallResultWithinBudget(
            message,
            authority.authoritySource,
            new Set(recentSummaryFingerprintsFromItems(
              startupMemory?.items ?? [],
            )),
          );
      summarySyncReservation = memoryRecallResult.summaryReservation;
      const memoryRecall = memoryRecallResult.artifact;
      const renderedHandoffPack = !suppressTurnContext ? this._pendingHandoff : null;
      const pendingFallbackNote = !suppressTurnContext && !renderedHandoffPack && this._pendingHandoffFallbackNote
        ? this._pendingHandoffFallbackNote
        : null;
      const renderedPackText = renderedHandoffPack
        ? (this._deliveredHandoffFallbackNote && renderedHandoffPack.text.endsWith(this._deliveredHandoffFallbackNote)
            ? renderedHandoffPack.text.slice(0, renderedHandoffPack.text.length - this._deliveredHandoffFallbackNote.length).trimEnd()
            : renderedHandoffPack.text)
        : '';
      const droppedDuplicateNoteOnlyPack = Boolean(renderedHandoffPack && !renderedPackText && this._deliveredHandoffFallbackNote);
      const fallbackNoteAlreadyInMessage = Boolean(pendingFallbackNote && message.includes(pendingFallbackNote));
      const handoffPreamble = !suppressTurnContext
        ? (renderedHandoffPack && renderedPackText
            ? `[${renderedHandoffPack.sourceAgentType} handoff — ${renderedHandoffPack.cutoff.ts}]\n${renderedPackText}`
            : (pendingFallbackNote && !fallbackNoteAlreadyInMessage ? pendingFallbackNote : undefined))
        : undefined;
      const baseMessagePreamble = suppressTurnContext
        ? undefined
        : this.mergeMessagePreambles(dispatchedEntries, message, handoffPreamble);
      const dispatchWakeupCoverage = this.mergeWakeupCoverages(dispatchedEntries);
      const hostCollabActivity = this.shouldInjectHostCollabActivity(dispatchedEntries, suppressTurnContext)
        ? prepareQuickCollabHostActivityPreamble(
            this.sessionKey,
            dispatchWakeupCoverage
              ? {
                  excludeMessageIds: dispatchWakeupCoverage.messageIds,
                  excludeCorrelationIds: dispatchWakeupCoverage.correlationIds,
                }
              : undefined,
          )
        : undefined;
      this._activeDispatchHostCollabActivity = hostCollabActivity
        ? { dispatchId, handle: hostCollabActivity }
        : undefined;
      const messagePreamble = hostCollabActivity
        ? [baseMessagePreamble, hostCollabActivity.text].filter(Boolean).join('\n\n')
        : baseMessagePreamble;
      const activeContracts = this._activeDispatchEntries
        .map((entry) => entry.registeredSystemContract)
        .filter((contract): contract is NonNullable<typeof contract> => !!contract)
        .filter((contract, index, contracts) => (
          contracts.findIndex((candidate) => candidate.contractId === contract.contractId) === index
        ))
        ;
      if (this.provider.id === AGY_SDK_PROVIDER_ID) {
        const changes = activeContracts.filter(contract => this._agyRegisteredSystemContracts.get(contract.contractId) !== contract.body);
        if (changes.length && this._agySystemContractInstance && this._agySystemContractOwner) {
          getTransportQueueStore().writeSessionSystemContracts(this.sessionKey,this._agySystemContractInstance,
            this._agySystemContractOwner,this._agySystemContractEpoch,changes);
        }
        for (const contract of activeContracts) {
          // Explicit empty replacement withdraws this registration; reset must
          // not resurrect its previous body.
          if (contract.body.trim()) this._agyRegisteredSystemContracts.set(contract.contractId, contract.body);
          else this._agyRegisteredSystemContracts.delete(contract.contractId);
        }
      }
      const registeredSystemContractText = this.provider.id === AGY_SDK_PROVIDER_ID
        ? [...this._agyRegisteredSystemContracts.values()].join('\n\n') || undefined
        : activeContracts.filter(contract => this._registeredSystemContractSignatures.get(contract.contractId) !== contract.signature)
          .map(contract => contract.body).join('\n\n') || undefined;
      if (this.isDispatchLocallyCancelled(dispatchId)) {
        rollbackSummarySyncReservation(summarySyncReservation);
        summarySyncReservation = undefined;
        this.cancelActiveDispatchLocally(dispatchId);
        return;
      }
      // Daemon-injected identity is stable session metadata — same on every
      // ordinary turn and NOT subject to the 300-char user-authored cap.
      // Provider-native slash controls remain byte-clean; after `/compact`,
      // the completion path invalidates provider-side stable-text state and
      // the next ordinary turn reasserts the identity.
      // Generated Image Reporting is now appended in Codex SDK's own
      // `baseInstructions` tail (Codex-only, once per thread/start) —
      // it does NOT ride the per-turn payload at all.
      this.bindActiveSummarySyncReservation(dispatchId, summarySyncReservation);
      summarySyncReservation = undefined;
      // Decided once per turn and used for both the assembly and the
      // registration below, so the variant sent is the variant recorded.
      const automaticSupervisionEnabled = this.resolveAutomaticSupervisionEnabled();
      const auditModeEnabled = this.resolveAuditModeEnabled();
      const taskPairEngine = this.resolveTaskPairEngine();
      const effectiveBrainAuditFlag = taskPairEngine === 'pairs' ? auditModeEnabled : automaticSupervisionEnabled;
      const effectiveBrainAutomaticFlag = taskPairEngine === 'pairs'
        ? (effectiveBrainAuditFlag || automaticSupervisionEnabled)
        : automaticSupervisionEnabled;
      const nonDeveloperMode = getCachedNonDeveloperMode();
      const nonDeveloperModeTransition = !suppressTurnContext
        && this._sessionIdentity?.role === 'brain'
        && this._lastDispatchedNonDeveloperMode !== undefined
        && this._lastDispatchedNonDeveloperMode !== nonDeveloperMode;
      const auditModeTransition = !suppressTurnContext
        && this._sessionIdentity?.role === 'brain'
        && (
          (this._lastDispatchedAuditModeEnabled !== undefined
            && this._lastDispatchedAuditModeEnabled !== effectiveBrainAuditFlag)
          || (this._lastDispatchedAutomaticSupervisionEnabled !== undefined
            && this._lastDispatchedAutomaticSupervisionEnabled !== effectiveBrainAutomaticFlag)
        );
      const uiLocale = this.resolveSessionUiLocale();
      const nextUiLocaleState = uiLocale ?? null;
      const uiLocaleTransition = !suppressTurnContext
        && this._lastDispatchedUiLocale !== undefined
        && this._lastDispatchedUiLocale !== nextUiLocaleState;
      if (this._needsAuthRefreshBeforeNextSend && typeof this.provider.refreshAuthAfterLogin === 'function') {
        const refreshTimeoutMs = 15_000;
        let refreshSucceeded = false;
        let refreshTimer: ReturnType<typeof setTimeout> | null = null;
        try {
          await Promise.race([
            Promise.resolve(this.provider.refreshAuthAfterLogin({ source: 'retry' })).then(() => {
              refreshSucceeded = true;
            }),
            new Promise<void>((_, reject) => {
              refreshTimer = setTimeout(() => reject(new Error('auth refresh before retry timed out')), refreshTimeoutMs);
              refreshTimer.unref?.();
            }),
          ]);
        } catch (err) {
          logger.warn(
            { err, sessionKey: this.sessionKey, provider: this.provider.id },
            'transport runtime: pre-send auth refresh failed; proceeding with send attempt',
          );
        } finally {
          if (refreshTimer) clearTimeout(refreshTimer);
        }
        if (refreshSucceeded) {
          this._needsAuthRefreshBeforeNextSend = false;
        }
        if (this.isDispatchLocallyCancelled(dispatchId) || this._activeDispatchCancelled) {
          rollbackSummarySyncReservation(summarySyncReservation);
          summarySyncReservation = undefined;
          this.cancelActiveDispatchLocally(dispatchId);
          return;
        }
      }
      if ((nonDeveloperModeTransition || uiLocaleTransition || auditModeTransition) && this._providerSessionId) {
        this.provider.refreshSessionSystemText?.(this._providerSessionId);
      }
      const brainContractVariant = brainContractVariantKey(
        effectiveBrainAutomaticFlag,
        taskPairEngine,
        nonDeveloperMode,
        effectiveBrainAuditFlag,
      );
      // Provider-native slash controls stay byte-clean, like the identity above.
      const pairTurnCwd = suppressTurnContext ? undefined : this.resolvePairTurnCwd();
      const providerTakesTurnCwd = this.provider.capabilities?.turnCwd === true;
      let pendingImportantMemoryRefresh = false;
      let pendingKnowledgeDocsRefresh = false;
      let pendingBoundaryImportantMemoryTokens: number | null = null;
      let knowledgeDeltaContext: {
        ok: boolean;
        sharedSession?: boolean;
        userId?: string | null;
        audienceDigest?: string | null;
        orgUnitAncestorIds?: readonly string[];
        projectKey?: string | null;
      } = { ok: false };
      let effectiveMessagePreamble = messagePreamble;
      if (!suppressMemoryContext) {
        const imemSessionName = this._sessionIdentity?.sessionName ?? this.sessionKey;
        const prefixParentSession = (() => {
          try {
            return getSession(imemSessionName)?.parentSession?.trim() || getSession(this.sessionKey)?.parentSession?.trim() || null;
          } catch {
            return null;
          }
        })();
        const runtimeKnowledgeCreds = getSharedContextRuntimeCredentials();
        const hasRuntimeKnowledgeCreds = Boolean(
          runtimeKnowledgeCreds?.workerUrl && runtimeKnowledgeCreds.serverId && runtimeKnowledgeCreds.token,
        );
        const turnOrigin = this.getTurnOriginSummary();
        const canResolveKnowledgeForOrigin = hasRuntimeKnowledgeCreds
          && turnOrigin.state !== 'mixed'
          && !(turnOrigin.state === 'participant' && !turnOrigin.authority?.trim());
        const turnKnowledgeAuthority = turnOrigin.state === 'participant' || turnOrigin.state === 'owner'
          ? (turnOrigin.authority?.trim() || null)
          : undefined;
        const participantRestrictedTurn = this.requiresSharedMachineAuthority() || turnOrigin.state === 'participant';

        if (this._importantMemoryRefreshReason) {
          try {
            const identityForBudget = this.resolveCurrentTurnIdentityPrompt() ?? '';
            const prefixResult = resolveImportantMemoryPrefixForSession({
              sessionName: imemSessionName,
              reason: this._importantMemoryRefreshReason,
              identityText: identityForBudget,
              serverId: this._serverId,
              trustedOwnerId: this._trustedOwnerId,
              contextNamespace: this._contextNamespace,
              projectName: this._importantMemoryProjectName,
              parentSession: prefixParentSession,
              participantRestricted: this.requiresSharedMachineAuthority(),
            });
            pendingBoundaryImportantMemoryTokens = prefixResult.usedTokens;
            if (prefixResult.prefixText) {
              effectiveMessagePreamble = [prefixResult.prefixText, effectiveMessagePreamble].filter(Boolean).join('\n\n');
            }
            const remainingKnowledgeTokens = Math.max(
              0,
              Math.min(
                KNOWLEDGE_MOUNT_L0_MAX_TOKENS,
                COMBINED_IDENTITY_AND_MEMORY_MAX_TOKENS - estimateMemoryTokens(identityForBudget) - prefixResult.usedTokens,
              ),
            );
            if (this._knowledgeDocsNeedsRefresh && canResolveKnowledgeForOrigin) {
              const knowledgeResult = await resolveKnowledgeDocsPrefixForSession({
                sessionName: imemSessionName,
                serverId: this._serverId,
                trustedOwnerId: this._trustedOwnerId,
                contextNamespace: this._contextNamespace,
                projectName: this._importantMemoryProjectName,
                parentSession: prefixParentSession,
                participantRestricted: participantRestrictedTurn,
                sharedMachineAuthority: turnKnowledgeAuthority,
                maxTokens: remainingKnowledgeTokens,
                timeoutMs: 2_500,
                allowDiskCredentialsFallback: false,
              }).catch(() => ({ prefixText: '', usedTokens: 0, ok: false, audienceDigest: undefined }));
              if (knowledgeResult.prefixText) {
                effectiveMessagePreamble = [effectiveMessagePreamble, knowledgeResult.prefixText].filter(Boolean).join('\n\n');
              }
              if (knowledgeResult.ok) {
                pendingKnowledgeDocsRefresh = true;
              }
            }
            pendingImportantMemoryRefresh = true;
          } catch {
            // Non-fatal; never block turn dispatch.
          }
        } else if (this._knowledgeDocsNeedsRefresh && canResolveKnowledgeForOrigin) {
          // Retry fresh L0 injection when an earlier boundary fetch timed out or failed,
          // subtracting the already-sent important memory token cost from the shared 10k budget.
          try {
            const identityForBudget = this.resolveCurrentTurnIdentityPrompt() ?? '';
            const sentImportantTokens = Math.max(
              this._lastBoundaryImportantMemoryTokens,
              estimateMemoryTokens(getSessionImportantMemorySnapshot(imemSessionName)?.prefixText ?? ''),
            );
            const remainingKnowledgeTokens = Math.max(
              0,
              Math.min(
                KNOWLEDGE_MOUNT_L0_MAX_TOKENS,
                COMBINED_IDENTITY_AND_MEMORY_MAX_TOKENS - estimateMemoryTokens(identityForBudget) - sentImportantTokens,
              ),
            );
            const knowledgeResult = await resolveKnowledgeDocsPrefixForSession({
              sessionName: imemSessionName,
              serverId: this._serverId,
              trustedOwnerId: this._trustedOwnerId,
              contextNamespace: this._contextNamespace,
              projectName: this._importantMemoryProjectName,
              parentSession: prefixParentSession,
              participantRestricted: participantRestrictedTurn,
              sharedMachineAuthority: turnKnowledgeAuthority,
              maxTokens: remainingKnowledgeTokens,
              timeoutMs: 2_500,
              allowDiskCredentialsFallback: false,
            }).catch(() => ({ prefixText: '', usedTokens: 0, ok: false, audienceDigest: undefined }));
            if (knowledgeResult.prefixText) {
              effectiveMessagePreamble = [effectiveMessagePreamble, knowledgeResult.prefixText].filter(Boolean).join('\n\n');
            }
            if (knowledgeResult.ok) {
              pendingKnowledgeDocsRefresh = true;
            }
          } catch {
            // Non-fatal; retry on a later turn.
          }
        } else if (canResolveKnowledgeForOrigin) {
          // Ordinary turn: no-op unless dirty, shared-session, or scope/audience changed.
          knowledgeDeltaContext = await reconcileKnowledgeSessionForTurn({
            sessionName: imemSessionName,
            serverId: this._serverId,
            trustedOwnerId: this._trustedOwnerId,
            contextNamespace: this._contextNamespace,
            projectName: this._importantMemoryProjectName,
            parentSession: prefixParentSession,
            participantRestricted: participantRestrictedTurn,
            sharedMachineAuthority: turnKnowledgeAuthority,
            timeoutMs: 2_500,
            allowDiskCredentialsFallback: false,
          }).catch(() => ({ ok: false }));
        }
      }
      const dispatchResult = await dispatchSharedContextSend(this.provider, this._providerSessionId!, {
        userMessage: providerMessage,
        deliveryId: this._activeDispatchEntries.map((entry) => entry.clientMessageId).join('\n'),
        activityGeneration: this.currentActivityGeneration(),
        // A provider that cannot start a turn in another directory is told the
        // workspace on one line instead; this does not change its shell cwd.
        messagePreamble: pairTurnCwd && !providerTakesTurnCwd
          ? [`cwd: ${pairTurnCwd} (authoritative pair workspace — your shell tool still starts in the main checkout on each call; prefix every command with cd "${pairTurnCwd}" && ... or git -C "${pairTurnCwd}", and pass absolute paths under "${pairTurnCwd}" to file tools; never write in the main checkout)`, effectiveMessagePreamble].filter(Boolean).join('\n')
          : effectiveMessagePreamble,
        ...(pairTurnCwd && providerTakesTurnCwd ? { turnCwd: pairTurnCwd } : {}),
        ...(this.requiresSharedMachineAuthority() ? { participantRestricted: true } : {}),
        ...(suppressMemoryContext ? { suppressImportantMemory: true } : {}),
        knowledgeDeltaContext,
        ...(expectedCloudSkillDocsBinding !== undefined ? { expectedCloudSkillDocsBinding } : {}),
        ...(expectedExternalMcpExtensionsBinding !== undefined ? { expectedExternalMcpExtensionsBinding } : {}),
        // Session-level system prompt, identity, and IM.codes contracts are invariant
        // across slash controls (/compact, /clear, /usage) and command-mode dispatches.
        // Message-side providers keep slash-control prompts byte-clean by skipping
        // prepending `sessionSystemText` when `userMessage` is a slash control.
        description: this._description,
        systemPrompt: this._systemPrompt,
        ...(this._ccPreset ? { ccPreset: this._ccPreset } : {}),
        identityPrompt: this.resolveCurrentTurnIdentityPrompt(),
        ...(this._identityHasPlainContract || this._identityPlainPrompt !== undefined
          ? { plainIdentityPrompt: this._identityPlainPrompt ?? null }
          : {}),
        suppressMcpMemorySearchGuidance: false,
        suppressAgentProgressGuidance: false,
        suppressFilePathReportingGuidance: false,
        attachments,
        namespace: this._contextNamespace,
        namespaceDiagnostics: this._contextNamespaceDiagnostics,
        remoteProcessedFreshness: this._contextRemoteProcessedFreshness,
        localProcessedFreshness: this._contextLocalProcessedFreshness,
        retryExhausted: this._contextRetryExhausted,
        sharedPolicyOverride: this._contextSharedPolicyOverride,
        authoredContextRepository: suppressTurnContext ? undefined : this.resolveAuthoredContextRepository(),
        authoredContextLanguage: suppressTurnContext ? undefined : this._contextAuthoredContextLanguage,
        authoredContextFilePath: suppressTurnContext ? undefined : this._contextAuthoredContextFilePath,
        ...(this._sessionIdentity ? { sessionIdentity: this._sessionIdentity } : {}),
        ...(uiLocale ? { uiLocale } : {}),
        automaticSupervisionEnabled,
        auditModeEnabled,
        taskPairEngine,
        nonDeveloperMode,
        ...(nonDeveloperModeTransition ? { nonDeveloperModeTransition: true } : {}),
        brainContractRegistered: this.provider.id !== AGY_SDK_PROVIDER_ID && this._brainContractRegisteredVariant === brainContractVariant,
        registeredSystemContractText,
        ...(startupMemory ? { startupMemory } : {}),
        ...(memoryRecall ? { memoryRecall } : {}),
      }, {
        resolveAuthoredContext: (input) => {
          if (suppressTurnContext) return Promise.resolve([]);
          if (!input.namespace) return Promise.resolve([]);
          return resolveRuntimeAuthoredContext(input.namespace, {
            language: input.authoredContextLanguage,
            filePath: input.authoredContextFilePath,
          });
        },
        sendTimeoutMs: getTransportProviderSendTimeoutMs(this.provider.id, this.provider.getSessionRpcTimeoutMs?.()),
        resolveIdentityBeforeSend: () => this.resolveCurrentTurnIdentityPrompt(),
        resolveCloudSkillDocsBeforeSend: checkCloudDocsBeforeSend,
        resolveExternalMcpExtensionsBeforeSend: checkExternalMcpBeforeSend,
        onBeforeProviderSend: () => {
          const cloudDocsGate = checkCloudDocsBeforeSend();
          if (!cloudDocsGate.valid && cloudDocsGate.historyInvalidated) {
            this._skipIdleSilenceWaitOnRetry = true;
            throw {
              code: PROVIDER_ERROR_CODES.CONNECTION_LOST,
              message: 'Cloud Skill Docs persistent thread history invalidated before provider dispatch',
              recoverable: true,
            } satisfies ProviderError;
          }
          const externalMcpGate = checkExternalMcpBeforeSend();
          if (!externalMcpGate.valid && externalMcpGate.historyInvalidated) {
            this._skipIdleSilenceWaitOnRetry = true;
            throw {
              code: PROVIDER_ERROR_CODES.CONNECTION_LOST,
              message: 'External MCP extensions persistent thread history invalidated before provider dispatch',
              recoverable: true,
            } satisfies ProviderError;
          }
          // Context assembly/recall can await after FIFO admission. Invalidate
          // pre-pause automation at the actual provider boundary, preserving
          // ordinary entries of a mixed batch under their original ids.
          const stale = this._activeDispatchEntries.filter((entry) => !queuedPairWakeAllowed(this.sessionKey, entry.clientMessageId));
          if (stale.length && !this._activeDispatchProviderStarted) {
            const staleIds = new Set(stale.map((entry) => entry.clientMessageId));
            const valid = this._activeDispatchEntries.filter((entry) => !staleIds.has(entry.clientMessageId));
            this.releaseDispatchHandoffs(this._activeDispatchEntries);
            for (const entry of stale) getTransportQueueStore().drop(this.sessionKey, entry.clientMessageId, 'user_cleared', undefined, this.queueRecipient ?? null);
            this._activeDispatchEntries = [];
            for (const entry of valid) delete entry.queueHandoff;
            this._pendingMessages.unshift(...valid);
            this._pendingVersion++;
            this.cancelActiveDispatchLocally(dispatchId);
            throw makeCancelledProviderError();
          }
          if (this.isDispatchLocallyCancelled(dispatchId)) {
            throw makeCancelledProviderError();
          }
          if (isSessionCompactCommandText(message)) {
            const liveCompact = this.effectiveCompactCapability();
            if (liveCompact?.execution === 'unsupported') {
              const reason = liveCompact.reason?.trim();
              throw {
                code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
                message: reason || `${this.provider.id} does not support /compact`,
                recoverable: false,
              } satisfies ProviderError;
            }
          }
          if (this._activeDispatchId === dispatchId) {
            this._activeDispatchProviderStarted = true;
            if (this._externalCompletionSettlementsToIgnore > 0) {
              // Turn 2 is now starting on the provider. Move any unconsumed
              // external-completion ignore budget into a grace allowance owned
              // strictly by this dispatch so it cannot swallow Turn 2's
              // onComplete/errors and retires when this dispatch terminates,
              // while still ignoring a late CANCELLED from the settled turn.
              this._externalCompletionGraceCancelsToIgnore += this._externalCompletionSettlementsToIgnore;
              this._externalCompletionSettlementsToIgnore = 0;
              this._externalCompletionGraceCancelDispatchId = dispatchId;
            }
          }
        },
      });
      // Provider acceptance is the durability boundary for a one-shot handoff.
      // STOP may race with an already accepted send, so consume it before the
      // cancellation branch to prevent duplicate injection on the next retry.
      if (renderedHandoffPack && (handoffPreamble || droppedDuplicateNoteOnlyPack) && this._pendingHandoff === renderedHandoffPack) {
        this._pendingHandoff = null;
        this._pendingHandoffFallbackNote = null;
        this._deliveredHandoffFallbackNote = null;
        try {
          this._onPendingHandoffConsumed?.();
        } catch (err) {
          logger.warn({ err, sessionKey: this.sessionKey }, 'failed to persist consumed cross-vendor handoff');
        }
      } else if (!renderedHandoffPack && pendingFallbackNote && (handoffPreamble || fallbackNoteAlreadyInMessage) && this._pendingHandoffFallbackNote === pendingFallbackNote) {
        this._pendingHandoffFallbackNote = null;
        this._deliveredHandoffFallbackNote = pendingFallbackNote;
      }
      if (this.isDispatchLocallyCancelled(dispatchId) || this._confirmingStopDispatchIds.has(dispatchId)) {
        this.rollbackActiveSummarySyncReservation(dispatchId);
        const isConfirmingStop = this._confirmingStopDispatchIds.has(dispatchId);
        const externalCancelAlreadyIssued = this._externalCancelIssuedDispatchIds.delete(dispatchId);
        this._locallyCancelledDispatchIds.delete(dispatchId);
        if (!isConfirmingStop && !externalCancelAlreadyIssued) {
          const cancelTargetSessionId = this._providerSessionId;
          if (cancelTargetSessionId && this.provider.cancel) {
            try {
              await Promise.resolve(this.provider.cancel(cancelTargetSessionId));
            } catch (err: unknown) {
              logger.warn({ err, providerSessionId: cancelTargetSessionId }, 'runtime dispatch noticed late cancel after provider send accepted');
            }
            this.reconcileIdleOrDrainAfterExternalSettlement(cancelTargetSessionId);
          }
        }
        return;
      }
      // Provider accepted the send — the turn was delivered. Resolve any
      // recoverable-retry streak so a later failure starts with a full budget.
      if (this._activeDispatchId === dispatchId) {
        this._activeDispatchProviderAccepted = true;
        if (pendingImportantMemoryRefresh) {
          this._importantMemoryRefreshReason = null;
          if (pendingBoundaryImportantMemoryTokens !== null) {
            this._lastBoundaryImportantMemoryTokens = pendingBoundaryImportantMemoryTokens;
          }
        }
        if (pendingKnowledgeDocsRefresh) {
          this._knowledgeDocsNeedsRefresh = false;
        }
        if (!suppressMemoryContext && dispatchResult.payload?.pendingMemoryDeltaUpToSeq && dispatchResult.payload.pendingMemoryDeltaUpToSeq > 0) {
          ackPendingMemoryDelta(
            this._sessionIdentity?.sessionName ?? this.sessionKey,
            dispatchResult.payload.pendingMemoryDeltaUpToSeq,
          );
        }
        if (!suppressMemoryContext) {
          const deliveredSeqs = dispatchResult.payload?.pendingKnowledgeDeltaDeliveredSeqs;
          if (Array.isArray(deliveredSeqs) && deliveredSeqs.length > 0) {
            ackPendingKnowledgeDelta(
              this._sessionIdentity?.sessionName ?? this.sessionKey,
              deliveredSeqs,
            );
          } else if (dispatchResult.payload?.pendingKnowledgeDeltaUpToSeq && dispatchResult.payload.pendingKnowledgeDeltaUpToSeq > 0) {
            ackPendingKnowledgeDelta(
              this._sessionIdentity?.sessionName ?? this.sessionKey,
              dispatchResult.payload.pendingKnowledgeDeltaUpToSeq,
            );
          }
        }
        this.commitActiveDispatchHostCollabActivity();
        // A direct dispatch never passed through the durable queue, so nothing
        // else records that it arrived. Without this, "has this message been
        // delivered?" is unanswerable for the ordinary idle send, and a caller
        // that must not re-send has no way to tell an accepted message from one
        // that died with the runtime.
        this.recordDirectDispatchDelivery(dispatchId);
        if (!this.hasPendingAskQuestion()) {
          this.releaseAskQuestionBlockedHumanEntries({ skipAutoFlush: true });
        }
        this.scheduleActiveAppendFlush(dispatchId);
      }
      this._recoverableDispatchRetries = 0;
      // This variant's contract body (or its reference, when it was already
      // registered) reached the provider on this turn, so later turns on the
      // same thread re-assert it by reference -- until the mode changes.
      // True slash controls skip message-side prompt prepending, so don't mark
      // the Brain contract registered on their behalf.
      if (!isTrueSlashControl) {
        this._brainContractRegisteredVariant = brainContractVariant;
        this._lastDispatchedUiLocale = nextUiLocaleState;
        if (this._sessionIdentity?.role === 'brain') {
          this._lastDispatchedNonDeveloperMode = nonDeveloperMode;
          this._lastDispatchedAuditModeEnabled = effectiveBrainAuditFlag;
          this._lastDispatchedAutomaticSupervisionEnabled = effectiveBrainAutomaticFlag;
        }
      }
      for (const entry of this._activeDispatchEntries) {
        const contract = entry.registeredSystemContract;
        if (contract) this._registeredSystemContractSignatures.set(contract.contractId, contract.signature);
      }
      this.markSdkTurnLostReplacementProviderAccepted(dispatchId);
      if (dispatchResult.payload?.memoryRecall) {
        const hitIds = dispatchResult.payload.memoryRecall.items.map((item) => item.id);
        if (hitIds.length > 0) {
          // Best-effort hit telemetry — fire-and-forget to the worker (queues /
          // drops when cold). Dropping a memory-hit record on a cold worker is
          // acceptable: hot telemetry is fire-and-forget and failure is non-fatal.
          getContextStoreClient().fireAndForget('recordMemoryHits', [hitIds]);
        }
        this.emitMemoryContextEvent(dispatchResult.payload.memoryRecall, clientMessageId);
      } else if (memoryRecallResult.statusPayload) {
        this.emitMemoryContextStatusEvent(memoryRecallResult.statusPayload, clientMessageId);
      }
      this._preferenceContextInjectionAttempt = null;
      this._supervisionContractInjectionAttempt = null;
      if (dispatchResult.disposition === 'sent' && dispatchResult.payload?.startupMemory) {
        const acceptedStartup = dispatchResult.payload.startupMemory;
        if (hasManagedSkillsInStartupArtifact(acceptedStartup)) {
          this._managedSkillsStartupDelivered = true;
        }
        if (
          !cloudDocsInvalidatedBeforeSend
          && hasCloudSkillDocsInStartupArtifact(acceptedStartup)
        ) {
          if (pendingCloudSkillDocsCommit?.privateInThread) {
            this._deliveredPrivateCloudSkillDocsInThread = true;
          }
          if (pendingCloudSkillDocsCommit?.threadScope) {
            this._threadCloudSkillDocsScope = pendingCloudSkillDocsCommit.threadScope;
          }
          this._cloudSkillDocsStartupDelivered = true;
          const acceptedServerId = this._serverId?.trim() || getSharedContextRuntimeCredentials()?.serverId?.trim() || '';
          const acceptedTurnOrigin = this.getTurnOriginSummary();
          const acceptedActorKey = pendingCloudSkillDocsCommit?.actorKey
            ?? this.resolveCanonicalCloudSkillActorKey(acceptedTurnOrigin, acceptedServerId);
          const acceptedIsEmpty = acceptedStartup.cloudSkillDocsIndex!.docs.length === 0
            && acceptedStartup.cloudSkillDocsIndex!.foldedFolders.length === 0;
          const acceptedText = acceptedIsEmpty
            ? ''
            : buildStartupCloudSkillDocsText(acceptedStartup.cloudSkillDocsIndex!);
          const acceptedEpoch = pendingCloudSkillDocsCommit?.epoch
            ?? acceptedStartup.cloudSkillDocsBinding?.epoch
            ?? (acceptedServerId ? readCloudSkillDocsCacheEpoch(acceptedServerId) : null);
          const acceptedVerifiedAt = pendingCloudSkillDocsCommit?.verifiedAt ?? Date.now();
          const acceptedFingerprint = pendingCloudSkillDocsCommit?.fingerprint
            ?? (acceptedActorKey ? computeCloudSkillDocsFingerprint(acceptedActorKey, acceptedText, acceptedIsEmpty) : null);
          const acceptedHadNonEmpty = pendingCloudSkillDocsCommit?.hadNonEmpty ?? !acceptedIsEmpty;
          const acceptedItemIds = pendingCloudSkillDocsCommit?.itemIds
            ?? collectCloudSkillDocScopeItemIds(acceptedStartup.cloudSkillDocsIndex!);
          this._deliveredCloudSkillDocsEpoch = acceptedEpoch;
          this._deliveredCloudSkillDocsFingerprint = acceptedFingerprint;
          this._deliveredCloudSkillDocsLastVerifiedAt = acceptedVerifiedAt;
          this._deliveredCloudSkillDocsActorKey = acceptedActorKey;
          this._deliveredCloudSkillDocsHadNonEmpty = acceptedHadNonEmpty;
          this._deliveredCloudSkillDocsLegacyFallback = null;
          if (acceptedActorKey) {
            if (this._deliveredCloudSkillDocsByActor.size >= 16 && !this._deliveredCloudSkillDocsByActor.has(acceptedActorKey)) {
              const oldest = this._deliveredCloudSkillDocsByActor.keys().next().value;
              if (oldest !== undefined) this._deliveredCloudSkillDocsByActor.delete(oldest);
            }
            this._deliveredCloudSkillDocsByActor.set(acceptedActorKey, {
              fingerprint: acceptedFingerprint,
              epoch: acceptedEpoch,
              lastVerifiedAt: acceptedVerifiedAt,
              hadNonEmpty: acceptedHadNonEmpty,
              itemIds: [...acceptedItemIds],
            });
          }
          this.persistCloudSkillDocsState();
        }
        if (
          !externalMcpInvalidatedBeforeSend
          && pendingExternalMcpHintCommit
          && hasExternalMcpHintInStartupArtifact(acceptedStartup)
        ) {
          if (this._deliveredExternalMcpHintByActor.size >= 16 && !this._deliveredExternalMcpHintByActor.has(pendingExternalMcpHintCommit.actorKey)) {
            const oldest = this._deliveredExternalMcpHintByActor.keys().next().value;
            if (oldest !== undefined) this._deliveredExternalMcpHintByActor.delete(oldest);
          }
          this._deliveredExternalMcpHintByActor.set(pendingExternalMcpHintCommit.actorKey, {
            fingerprint: pendingExternalMcpHintCommit.fingerprint,
            epoch: pendingExternalMcpHintCommit.epoch,
            lastVerifiedAt: pendingExternalMcpHintCommit.verifiedAt,
            hadNonEmpty: pendingExternalMcpHintCommit.hadNonEmpty,
          });
          // Once a non-empty actor-scoped external MCP catalog enters this thread,
          // keep the thread audience pinned until real thread rotation (even after
          // a subsequent empty revocation clears `hadNonEmpty`).
          if (pendingExternalMcpHintCommit.hadNonEmpty) {
            this._threadExternalMcpInThread = true;
            this._threadExternalMcpActorKey = pendingExternalMcpHintCommit.actorKey;
          }
        }
        if (isSkillsOnlyStartupArtifact(acceptedStartup) || (acceptedStartup.items.length === 0 && hasExternalMcpHintInStartupArtifact(acceptedStartup))) {
          // Delivering Managed Skills / Cloud Skill Docs while memory
          // injection/daemon is disabled must not consume the one-shot
          // regular startup-memory flag so enabling memory later still injects
          // regular startup memory once.
          this._startupMemory = null;
        } else if (!this._startupMemoryInjected) {
          this._startupMemoryInjected = true;
          recordSyncedSummaryFingerprints(
            this.sessionKey,
            recentSummaryFingerprintsFromItems(acceptedStartup.items),
          );
          // Emit the "Historical context · injected" timeline card at the
          // same commit boundary as the persisted flag. Doing this here
          // (instead of eagerly in `initialize`) guarantees restart-before-
          // first-message never leaks an unbacked card — the card appears
          // exactly once, for the turn that actually carried the preamble.
          this.emitStartupMemoryContext(
            acceptedStartup,
            extractPreferenceContextTimelineItems(dispatchResult.payload.messagePreamble),
          );
          this._startupMemory = null;
          // Notify session-manager so the flag is persisted to SessionRecord.
          // Invoked synchronously — the callback just schedules an upsert and
          // returns, so there's no ordering risk with the rest of this turn.
          try { this._onStartupMemoryInjected?.(); } catch (err) {
            logger.warn({ err, sessionKey: this.sessionKey }, 'onStartupMemoryInjected callback failed');
          }
        }
      }
    })()
      .catch((err) => {
        rollbackSummarySyncReservation(summarySyncReservation);
        summarySyncReservation = undefined;
        this.rollbackActiveSummarySyncReservation(dispatchId);
        // Only handle if the provider didn't already fire onError callback.
        // Shared-context dispatch denial is surfaced here as a send failure
        // because the outer runtime contract is still send-oriented.
        if (this._preferenceContextInjectionAttempt) {
          this._lastInjectedPreferenceContextSignature = this._preferenceContextInjectionAttempt.previous;
          this._preferenceContextInjectionAttempt = null;
        }
        if (this._supervisionContractInjectionAttempt) {
          this._lastInjectedSupervisionContractSignature = this._supervisionContractInjectionAttempt.previous;
          this._supervisionContractInjectionAttempt = null;
        }
        if (this._activeDispatchId !== dispatchId || !this._sending || !this._activeTurn) {
          this.clearDispatchCancellationState(dispatchId);
          return;
        }
        const providerError: ProviderError = err instanceof SharedContextDispatchError
          ? err.toProviderError()
          : (typeof err === 'object' && err && 'code' in err
              ? {
                  code: String((err as Partial<ProviderError>).code ?? PROVIDER_ERROR_CODES.PROVIDER_ERROR),
                  message: typeof (err as Partial<ProviderError>).message === 'string'
                    ? (err as Partial<ProviderError>).message!
                    : String(err),
                  recoverable: !!(err as Partial<ProviderError>).recoverable,
                  ...((err as Partial<ProviderError>).details !== undefined
                    ? { details: (err as Partial<ProviderError>).details }
                    : {}),
                }
              : {
                  code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
                  message: err instanceof Error ? err.message : String(err),
                  recoverable: false,
                });
        if (this._unconfirmedProviderStop) {
          this.recordProviderError(providerError);
          return; // Keep the old owner until its strong physical proof arrives.
        }
        if (this.handleSdkTurnLostRecovery(providerError)) {
          return;
        }
        // AG's local commit barrier can reject inside send() before even
        // spawning the CLI. Do not turn that explicit no-start proof into a
        // provider-side-effect tombstone and silently consume queued messages.
        if (this.provider.id === AGY_SDK_PROVIDER_ID && !this._activeDispatchProviderAccepted
          && !this._activeDispatchHasSideEffectEvidence
          && providerError.details && typeof providerError.details === 'object'
          && (providerError.details as Record<string, unknown>)[AGY_NATIVE_START_NOT_ATTEMPTED] === true) {
          this._activeDispatchProviderStarted = false;
        }
        this.recordProviderError(providerError);
        const capacityRetryEligible = this.canRetryBeforeProviderBoundary(providerError)
          && this.willRetryAsCapacity(providerError);
        (capacityRetryEligible ? logger.debug : logger.warn).call(
          logger,
          {
            sessionKey: this.sessionKey,
            provider: this.provider.id,
            errorCode: providerError.code,
            errorMessage: providerError.message,
            recoverable: providerError.recoverable,
            activeDispatchCount: this._activeDispatchEntries.length,
            pendingCount: this._pendingMessages.length,
          },
          'transport runtime dispatch failed',
        );
        const dispatchOriginSource = this.resolveActiveTurnOriginSource();
        if (singleCaptureMsgId) {
          deactivateSilentDriftAdvisorTurn(this.sessionKey, singleCaptureMsgId);
        }
        if (capacityRetryEligible && this.requeueAndScheduleCapacityRetry(providerError)) {
          this.emitDriftTurnFailure(
            `capacity-retry:${this._runtimeInstanceId}:${dispatchId}:${this._capacityRetryAttempt}`,
            dispatchOriginSource,
          );
          this.rollbackActiveSummarySyncReservation(dispatchId);
          this._sending = false;
          this._activeTurn.reject(providerError);
          this._activeTurn = null;
          this.closeOpenTools('errored', 'provider_error');
          this.clearStalePendingCancelFallbackTimer();
          this._activeDispatchProviderStarted = false;
          this._activeDispatchProviderAccepted = false;
          this._activeDispatchCancelled = false;
          this.clearActiveDispatchOwner(dispatchId);
          this._activeDispatchStaleRecoveryStarted = false;
          this.clearDispatchCancellationState(dispatchId);
          this.setStatus('thinking');
          return;
        }
        if (this._activeDispatchEntries.length > 0) this.cancelCapacityRetry(false);
        // A provider-side acceptance is irreversible.  A late error/completion
        // must settle the local turn without putting the accepted ids back into
        // the retry FIFO; only pre-acceptance failures may release/requeue.
        if (this._activeDispatchProviderAccepted) {
          if (providerError.code !== PROVIDER_ERROR_CODES.CANCELLED) {
            this.emitDriftTurnFailure(`dispatch:${this._runtimeInstanceId}:${dispatchId}`, dispatchOriginSource);
          }
          this.retireExternalCompletionGrace(dispatchId);
          this.settleActiveDispatchHandoffs(this._activeDispatchEntries, {
            providerStarted: true,
            providerAccepted: true,
            reason: `accepted_provider_error:${providerError.code}`,
          });
          this._activeDispatchEntries = [];
          this.closeOpenTools('errored', 'provider_error');
          this.setStatus('error');
          return;
        }
        // A capacity-class rejection after provider admission is an
        // ambiguous side effect, not a retryable pre-send failure.  Persist a
        // no-replay tombstone before clearing local state so restart/lease
        // expiry cannot enqueue the same handoff again.
        if (this.isCapacityRetryError(providerError)
          && !this.canRetryBeforeProviderBoundary(providerError)) {
          this.emitDriftTurnFailure(`dispatch:${this._runtimeInstanceId}:${dispatchId}`, dispatchOriginSource);
          this.settleActiveDispatchHandoffs(this._activeDispatchEntries, {
            providerStarted: this._activeDispatchProviderStarted,
            providerAccepted: this._activeDispatchProviderAccepted,
            sideEffectEvidence: this._activeDispatchHasSideEffectEvidence,
            reason: `capacity_provider_error:${providerError.code}`,
          });
          this._activeDispatchEntries = [];
          this._sending = false;
          this._activeTurn.reject(providerError);
          this._activeTurn = null;
          this.closeOpenTools('errored', 'provider_error');
          this.clearStalePendingCancelFallbackTimer();
          this._activeDispatchProviderStarted = false;
          this._activeDispatchProviderAccepted = false;
          this._activeDispatchCancelled = false;
          this.clearActiveDispatchOwner(dispatchId);
          this._activeDispatchStaleRecoveryStarted = false;
          this.clearDispatchCancellationState(dispatchId);
          this.setStatus('error');
          return;
        }
        const canDrain = providerError.code === PROVIDER_ERROR_CODES.CANCELLED || providerError.recoverable;
        if (providerError.code !== PROVIDER_ERROR_CODES.CANCELLED) {
          this.emitDriftTurnFailure(`dispatch:${this._runtimeInstanceId}:${dispatchId}`, dispatchOriginSource);
        }
        const providerStartedBeforeFailure = this._activeDispatchProviderStarted;
        const timedOutProviderSessionId = providerError.code === 'TRANSPORT_TURN_TIMEOUT' && providerStartedBeforeFailure
          ? this._providerSessionId
          : null;
        this._sending = false;
        this._activeTurn.reject(providerError);
        this._activeTurn = null;
        this.closeOpenTools('errored', 'provider_error');
        this.clearStalePendingCancelFallbackTimer();
        this._activeDispatchProviderStarted = false;
        this._activeDispatchCancelled = false;
        this.clearActiveDispatchOwner(dispatchId);
        this._activeDispatchStaleRecoveryStarted = false;
        this.clearDispatchCancellationState(dispatchId);
        if (timedOutProviderSessionId && this.provider.cancel) {
          this._cancelledProviderErrorsToIgnore += 1;
          void Promise.resolve(this.provider.cancel(timedOutProviderSessionId, {
            origin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
            reason: 'transport_turn_timeout',
          }))
            .catch((cancelErr) => {
              logger.warn(
                { err: cancelErr, sessionKey: this.sessionKey, providerSessionId: timedOutProviderSessionId },
                'transport runtime provider cancel after TRANSPORT_TURN_TIMEOUT failed',
              );
            })
            .finally(() => {
              if (
                !this.hasLocalActiveTurnWork()
                && this._pendingMessages.length > 0
                && this._providerSessionId === timedOutProviderSessionId
              ) {
                this._drainPending();
              }
            });
        }
        if (canDrain) {
          // Recoverable (non-cancel) failures — "provider busy",
          // shared-context retry-scheduled, etc. — must NOT stop the turn or
          // drop the message. Re-queue and auto-retry with backoff so the work
          // completes when the provider frees up; only give up (error) once the
          // bounded retry budget is exhausted (a genuinely wedged provider).
          const isRecoverableBusy = isRecoverableProviderBusyError(providerError);
          const canRetryRecoverable = providerError.code !== PROVIDER_ERROR_CODES.CANCELLED
            && (!isRecoverableBusy || this._recoverableDispatchRetries < MAX_RECOVERABLE_BUSY_DISPATCH_RETRIES);
          if (canRetryRecoverable && this.requeueAndScheduleRecoverableRetry(providerError)) {
            return;
          }
          this._recoverableDispatchRetries = 0;
          this.clearRecoverableRetryTimer();
          if (providerError.recoverable
            && isRecoverableProviderBusyError(providerError)
            && this._activeDispatchEntries.length > 0) {
            // The provider repeatedly claimed "already busy" until the retry
            // budget exhausted. This is usually a stale provider-side busy
            // marker, not real daemon work. Keep the logical messages queued so
            // session-manager can preserve them to resend before relaunching the
            // provider runtime. Do NOT drain into the same wedged provider and
            // do NOT drop the active entries.
            this.releaseDispatchHandoffs(this._activeDispatchEntries);
            this._pendingMessages.unshift(...this._activeDispatchEntries);
            this._pendingVersion++;
            this._activeDispatchEntries = [];
            this.setStatus('error');
            return;
          }
          const abandonedEntries = this._activeDispatchEntries;
          this._activeDispatchEntries = [];
          this.settleAbandonedActiveDispatchEntries(abandonedEntries, `provider_error:${providerError.code}`, {
            preserveForRecovery: this.isPreservablePreAcceptanceError(providerError),
            dropReason: providerError.code === PROVIDER_ERROR_CODES.CANCELLED ? 'user_cleared' : 'expired',
          });
          if (this._drainPending()) return;
          // Cancellation → idle (the user stopped). Recoverable budget exhausted
          // → error (we tried and could not deliver).
          this.setStatus(providerError.code === PROVIDER_ERROR_CODES.CANCELLED ? 'idle' : 'error');
          return;
        }
        this.setStatus('error');
        // Preserve the in-flight payload through the synchronous status
        // listener above so a genuine CONNECTION_LOST / stuck-busy can be
        // copied to the resend queue, then fail any remaining unowned entries
        // and clear runtime-local active state so callers/cron cannot hang.
        const abandonedEntries = this._activeDispatchEntries;
        this._activeDispatchEntries = [];
        this.settleAbandonedActiveDispatchEntries(abandonedEntries, `provider_error:${providerError.code}`, {
          preserveForRecovery: this.isPreservablePreAcceptanceError(providerError),
        });
        // The failed message itself is not retried here — the provider is
        // likely broken for this specific turn — but the queue is
        // SESSION-level, not bound to this one turn: anything queued behind
        // it must still get a chance to run instead of waiting forever on a
        // turn that will never complete. A genuinely down provider fails the
        // next attempt fast (settling the same way), instead of the session
        // sitting stuck in "working" with the queue never draining.
        this._drainPending();
      }).finally(() => { this._confirmingStopDispatchIds.delete(dispatchId); });
  }

  private providerSnapshotHasAppendableTurn(snapshot: ProviderActiveWorkSnapshot | null): boolean {
    if (!snapshot) return false;
    const expectedGeneration = this._activityGeneration > 0
      ? this.currentActivityGeneration()
      : undefined;
    const evaluation = evaluateProviderSnapshot(snapshot, expectedGeneration);
    if (!evaluation.blocking || this.shouldIgnoreZeroWorkProviderSnapshot(snapshot, evaluation.state)) {
      return false;
    }
    return this.providerWorkBreakdown(snapshot).turnWorkCount > 0;
  }

  /** Structured attachments block active-turn append only when the provider carries them natively (`capabilities.attachments === true`). */
  private hasUnsupportedAppendAttachments(attachments?: readonly TransportAttachment[]): boolean {
    return Boolean(this.provider.capabilities.attachments && (attachments?.length ?? 0) > 0);
  }

  private ownsActiveAppendFlush(dispatchId: number | null): boolean {
    if (this._stopQueueBarrier || this._unconfirmedProviderStop) return false;
    return dispatchId === null
      ? this._activeDispatchId === null
        && !this.hasInFlightDispatchWork()
        && this._recoverableRetryTimer === null
        && this._recoverableRetryEntryIds.length === 0
        && this._sdkTurnLostRecoveryAttempt === null
      : this._activeDispatchId === dispatchId && this._activeDispatchProviderAccepted;
  }

  /**
   * Owner of the flush currently in `_activeAppendFlush`, and the single
   * transition request that arrived while that flush still held it.
   *
   * A native admission can outlive the dispatch that started it. When it does,
   * the running flush is owned by a dispatch id that is no longer authoritative,
   * so it exits without draining -- and a request that arrived meanwhile used to
   * be dropped for the sole reason that a flush was in flight. The append then
   * sat in BOTH the runtime list and the durable queue forever while the
   * provider was still working: not a lost race, silence.
   *
   * Deterministic rule: only a request for a DIFFERENT owner is retained (the
   * running loop re-finds entries for its own owner by itself), the newest such
   * request wins because an older one is superseded by definition, it is
   * consumed exactly once, and it only starts if `ownsActiveAppendFlush` still
   * holds at consume time -- so a request whose generation, dispatch or queue
   * authority has moved on is discarded rather than started. Nothing reschedules
   * from provider activity alone, which is what would spin on a stale or
   * unsupported admission.
   */
  private _activeAppendFlushOwner: number | null | undefined = undefined;
  private _pendingAppendFlushTransition: { dispatchId: number | null } | null = null;

  private scheduleActiveAppendFlush(dispatchId: number | null): void {
    if (!this.ownsActiveAppendFlush(dispatchId)) return;
    if (this._activeAppendFlush) {
      // Same owner needs nothing: that loop re-reads the pending list itself.
      if (this._activeAppendFlushOwner !== dispatchId) {
        this._pendingAppendFlushTransition = { dispatchId };
      }
      return;
    }
    const flush = this.flushAcceptedProviderActiveAppends(dispatchId);
    this._activeAppendFlush = flush;
    this._activeAppendFlushOwner = dispatchId;
    void flush.catch((err) => {
      logger.warn(
        { err, sessionKey: this.sessionKey, dispatchId },
        'transport accepted-provider active append flush failed; retaining durable FIFO fallback',
      );
    }).finally(() => {
      if (this._activeAppendFlush !== flush) return;
      this._activeAppendFlush = null;
      this._activeAppendFlushOwner = undefined;
      const pending = this._pendingAppendFlushTransition;
      // Cleared BEFORE dispatching it, so a request that is no longer
      // authoritative is discarded here rather than retried on the next
      // completion. The authority re-check itself lives in exactly one place --
      // the `ownsActiveAppendFlush` guard at the top of the method below -- so a
      // request whose generation, dispatch or queue authority has moved on
      // simply does not start. Re-checking here as well compiles and passes but
      // is dead weight: a mutant that deletes it changes no observable
      // behaviour, which is the definition of a safeguard that can rot unseen.
      this._pendingAppendFlushTransition = null;
      if (pending) this.scheduleActiveAppendFlush(pending.dispatchId);
    });
  }

  private async flushAcceptedProviderActiveAppends(dispatchId: number | null): Promise<void> {
    const deferredRetryIds = new Set<string>();
    for (;;) {
      if (!this.ownsActiveAppendFlush(dispatchId)) return;
      const entry = this._pendingMessages.find(
        (candidate) => candidate.deliveryMode === MEMORY_MCP_SEND_DELIVERY_MODES.APPEND
          && !deferredRetryIds.has(candidate.clientMessageId),
      );
      if (!entry) return;

      const result = await this.appendPendingMessagesToActiveTurn(
        [entry.clientMessageId],
        entry.clientMessageId,
        entry.activeTurnDeliveryKind ?? PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.QUEUED_MESSAGE,
      );
      if (result.status === 'rejected') continue;
      if (result.status === 'retry') {
        deferredRetryIds.add(entry.clientMessageId);
        continue;
      }
      if (result.status !== 'delivered') {
        if (entry.busyOnlySteering === true) {
          this.removePendingMessage(entry.clientMessageId);
          logger.debug(
            {
              sessionKey: this.sessionKey,
              clientMessageId: entry.clientMessageId,
              status: result.status,
            },
            'transport busy-only steering dropped because active turn ended before admission',
          );
          continue;
        }
        this.recordActiveAppendFallback([entry], result.status);
        logger.info(
          {
            sessionKey: this.sessionKey,
            clientMessageId: entry.clientMessageId,
            status: result.status,
          },
          'transport active append was not admitted; retaining durable idle fallback',
        );
        // A refusal belongs to this message, not to all messages arriving
        // during its admission. Same-owner wakes are coalesced into this loop:
        // defer this id for the pass and keep inspecting later APPEND entries.
        // Ordinary FIFO entries are never selected, and no refused id spins.
        deferredRetryIds.add(entry.clientMessageId);
        continue;
      }
      this.publishAcceptedAppend(result);
    }
  }

  private recordActiveAppendFallback(entries: PendingTransportMessage[], status: AppendQueuedMessagesResult['status']): void {
    const reason = status === 'stale' ? TRANSPORT_APPEND_FALLBACK_REASONS.STALE
      : status === 'unsupported' ? TRANSPORT_APPEND_FALLBACK_REASONS.UNSUPPORTED
      : status === 'control_unsupported' ? TRANSPORT_APPEND_FALLBACK_REASONS.CONTROL_UNSUPPORTED
      : status === 'attachments_unsupported' ? TRANSPORT_APPEND_FALLBACK_REASONS.ATTACHMENTS_UNSUPPORTED : undefined;
    if (!reason) return;
    try {
      const store = getTransportQueueStore();
      for (const entry of entries) {
        entry.appendFallbackReason = reason;
        store.markAppendFallback(this.sessionKey, entry.clientMessageId, reason, this.queueRecipient ?? null);
      }
      timelineEmitter.emit(this.sessionKey, 'session.state', {
        state: 'queued',
        ...transportQueueSnapshotToPayload(store.readSnapshotForRecipient(this.sessionKey, this.queueRecipient ?? null)),
      }, { source: 'daemon', confidence: 'high' });
    } catch (error) {
      logger.warn({ error, sessionKey: this.sessionKey }, 'transport append fallback projection failed');
    }
  }

  private publishAcceptedAppend(result: Extract<AppendQueuedMessagesResult, { status: 'delivered' }>): void {
    if (result.projectionCommitted) return;
    const timelineEntries = result.entries.filter((candidate) => !candidate.timelineCommitted);
    for (const candidate of timelineEntries) candidate.timelineCommitted = true;
    if (timelineEntries.length > 0) {
      try {
        quickCollabMirrorHooks?.onTurnBound?.(
          this.sessionKey,
          timelineEntries.map((entry) => entry.clientMessageId).filter((id): id is string => Boolean(id)),
          { replaceActive: false },
        );
      } catch (err) {
        logger.warn({ err, sessionKey: this.sessionKey }, 'quick-collab mirror onActiveAppend hook threw');
      }
      try {
        this._onActiveAppend?.(timelineEntries, result.queueSnapshot);
      } catch (error) {
        logger.warn({ error, sessionKey: this.sessionKey }, 'transport active append projection callback failed');
      }
    }
    for (const fact of result.deliveryFacts) {
      timelineEmitter.emit(this.sessionKey, 'transport.queue.delivery', { ...fact }, {
        source: 'daemon',
        confidence: 'high',
      });
    }
  }

  private resolveAuthoredContextRepository(): string | undefined {
    const projectId = this._contextNamespace?.projectId?.trim();
    if (!projectId || projectId.startsWith('local/')) return undefined;
    return projectId;
  }

  /**
   * Drain all pending messages into a single merged turn.
   * Called after onComplete/onError. Returns true if a new turn was started.
   */
  private activeDispatchIsCompactCommand(): boolean {
    return this._activeDispatchEntries.length > 0
      && this._activeDispatchEntries.every((entry) => isSessionCompactCommandText(entry.text));
  }

  /**
   * After any compaction the conversation prefix may be a summary. Everything
   * IM.codes injects must come back whole on the next turn rather than survive
   * as a paraphrase: the stable session system text (merged user/project/
   * session identity, runtime instructions), preference context, and the
   * bodies of registered system contracts that later messages reference by id.
   */
  private clearCloudSkillDocsDeliveryState(): void {
    this._cloudSkillDocsStartupDelivered = false;
    this._deliveredCloudSkillDocsFingerprint = null;
    this._deliveredCloudSkillDocsEpoch = null;
    this._deliveredCloudSkillDocsLastVerifiedAt = null;
    this._deliveredCloudSkillDocsActorKey = null;
    this._deliveredCloudSkillDocsHadNonEmpty = false;
    this._deliveredCloudSkillDocsByActor.clear();
    this._deliveredExternalMcpHintByActor.clear();
    this._deliveredCloudSkillDocsLegacyFallback = null;
    if (this._startupMemory && (this._startupMemory.cloudSkillDocsIndex || this._startupMemory.cloudSkillDocsBinding)) {
      this._startupMemory = this._startupMemory ? (stripUnauthorizedCloudSkillDocs(this._startupMemory) ?? null) : null;
    }
    if (this._startupMemory && (this._startupMemory.externalMcpExtensionsCatalog || this._startupMemory.externalMcpExtensionsBinding)) {
      this._startupMemory = this._startupMemory ? (stripUnauthorizedExternalMcpExtensions(this._startupMemory) ?? null) : null;
    }
    try { this._onCloudSkillDocsStartupCleared?.({ preserveSharedHistory: true }); } catch (err) {
      logger.warn({ err, sessionKey: this.sessionKey }, 'onCloudSkillDocsStartupCleared callback failed');
    }
  }

  private reinjectAfterCompaction(
    reason: 'compaction' | 'session_text' = 'compaction',
    turnOriginSource?: string,
  ): void {
    this._lastInjectedPreferenceContextSignature = null;
    this._lastInjectedSupervisionContractSignature = null;
    this._preferenceContextInjectionAttempt = null;
    this._supervisionContractInjectionAttempt = null;
    if (reason === 'compaction') {
      this._importantMemoryRefreshReason = 'compact';
      this._knowledgeDocsNeedsRefresh = true;
      this._lastBoundaryImportantMemoryTokens = 0;
      this.clearCloudSkillDocsDeliveryState();
    }
    // Codex resumes the SAME thread with fresh baseInstructions; message-side
    // adapters clear their "already injected" marker.
    if (this._providerSessionId) this.provider.refreshSessionSystemText?.(this._providerSessionId);
    this._brainContractRegisteredVariant = null;
    this._lastDispatchedNonDeveloperMode = undefined;
    this._lastDispatchedAuditModeEnabled = undefined;
    this._lastDispatchedAutomaticSupervisionEnabled = undefined;
    this._lastDispatchedUiLocale = undefined;
    this._registeredSystemContractSignatures.clear();
    quickCollabRosterInvalidator?.(this.sessionKey);
    if (reason === 'compaction') {
      try {
        advisoryCouncilDriftHooks?.onCompaction?.(
          this.sessionKey,
          turnOriginSource ? { source: turnOriginSource } : undefined,
        );
      } catch { /* non-fatal watchdog hook */ }
    }
  }

  private effectiveCompactCapability(): ProviderCapabilities['compact'] {
    const sessionCaps = this._providerSessionId
      ? this.provider.getSessionCapabilities?.(this._providerSessionId)
      : undefined;
    return sessionCaps?.compact ?? this.provider.capabilities.compact;
  }

  /**
   * Compact a session whose context is nearly full, before the model degrades.
   *
   * Seen live: a Codex session at 214k of a 258k window stopped doing work --
   * 0-2 tool calls per turn, then a one-line status and the turn ended -- and
   * the provider's own auto-compaction had not fired. Checked only when a turn
   * ends with nothing queued (the drain would merge a queued `/compact` into
   * user text), and only for providers that compact natively AND re-send the
   * complete session system text afterwards, so identity, runtime instructions
   * and registered contracts are re-injected in full rather than summarized.
   * Runs the exact `/compact` path a user would, including the post-compaction
   * re-injection in the completion handler above.
   */
  private maybeAutoCompact(completed: AgentMessage): void {
    if (!IMCODES_AUTOMATIC_COMPACTION_ENABLED) return;
    const compact = this.effectiveCompactCapability();
    if (compact?.execution === 'unsupported' || !compact?.verified || !compact.reassertsSessionSystemText) return;
    if (this._status !== 'idle' || this._pendingMessages.length > 0) return;
    const usage = completed.metadata?.usage as {
      input_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
      model_context_window?: number;
    } | undefined;
    if (!usage) return;
    // The same window the usage display shows: provider-reported, else the
    // session preset's, else the model's (Claude reports none).
    const model = typeof completed.metadata?.model === 'string' ? completed.metadata.model : undefined;
    const window = resolveSessionContextWindow(this.sessionKey, usage.model_context_window, model).contextWindow;
    if (!(window > 0)) return;
    const used = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
    if (used < window * transportAutoCompactRatio()) return;
    const now = Date.now();
    // A compaction that could not bring usage down must not become a loop.
    if (now - this._lastAutoCompactAt < TRANSPORT_AUTO_COMPACT_MIN_INTERVAL_MS) return;
    this._lastAutoCompactAt = now;
    logger.info(
      { sessionKey: this.sessionKey, usedTokens: used, contextWindow: window },
      'transport runtime auto-compacting a nearly full context',
    );
    try {
      this.send(SESSION_COMPACT_COMMAND, `auto-compact:${randomUUID()}`, undefined, undefined, { timelineCommitted: true });
    } catch (err) {
      logger.warn({ err, sessionKey: this.sessionKey }, 'transport runtime auto-compaction could not start');
    }
  }

  private supportsInteractiveQuestionTool(): boolean {
    return typeof (this.provider as { answerPendingQuestion?: unknown }).answerPendingQuestion === 'function'
      || this.provider.id === AGY_SDK_PROVIDER_ID
      || ASK_USER_MCP_PROVIDER_IDS.has(this.provider.id);
  }

  private maybeAutoNudgeMissedAskQuestion(
    completedTurnEligible: boolean,
    completed: AgentMessage,
    sawAskQuestionTool: boolean,
  ): void {
    if (!completedTurnEligible) return;
    if (this.sessionKey.startsWith('deck_sub_')) return;
    if (!this.supportsInteractiveQuestionTool()) return;
    if (sawAskQuestionTool || this.hasPendingAskQuestion()) return;
    if (this._askQuestionNudgeUsedForTurn) return;
    if (this._status !== 'idle' || this._pendingMessages.length > 0) return;
    if (this._sending || this._activeTurn || !this._providerSessionId) return;
    if (
      this.hasActiveTurnWork()
      || this._inFlightActiveAppends.size > 0
      || this._activeAppendFlush !== null
      || this._pendingAppendFlushTransition !== null
      || this._pendingThreadRotation
      || this._pendingBackgroundSubagentWake.size > 0
      || this._backgroundSubagentWakeTimer !== null
      || this._pendingAuthorityRetryTimer !== null
      || this._capacityRetryTimer !== null
      || this._recoverableRetryTimer !== null
    ) {
      return;
    }
    if (!detectMissedAskQuestionTurn(completed.content)) return;

    this._askQuestionNudgeUsedForTurn = true;
    logger.info(
      { sessionKey: this.sessionKey, provider: this.provider.id },
      'transport runtime auto-nudging missed ask_question tool call',
    );
    try {
      this.send(
        '[IM.codes Runtime] The previous reply asked the user to choose or promised to invoke ask_question without actually issuing the tool call. Invoke your interactive question tool (ask_user / ask_question / AskUserQuestion / request_user_input) NOW with concrete options (recommended option first marked "(Recommended)"). Do not repeat the prose explanation.',
        `ask-nudge:${randomUUID()}`,
        undefined,
        undefined,
        {
          timelineCommitted: true,
          historyCommitted: true,
          askQuestionAutoNudge: true,
        },
      );
    } catch (err) {
      logger.warn({ err, sessionKey: this.sessionKey }, 'transport runtime failed to send missed ask_question auto-nudge');
    }
  }

  private _drainPending(selectedIds?: ReadonlySet<string>): boolean {
    if (this._stopQueueBarrier || this._unconfirmedProviderStop) return false;
    if (this._pendingMessages.some((entry) => entry.busyOnlySteering === true)) {
      const staleBusyOnly = this._pendingMessages.filter((entry) => entry.busyOnlySteering === true);
      for (const entry of staleBusyOnly) this.removePendingMessage(entry.clientMessageId);
    }
    if (this._pendingMessages.length === 0 || (!this._providerSessionId && !this._pendingThreadRotation)) return false;
    // Durable rows can outlive the scheduler decision that created them. Re-run
    // the daemon authority predicate at the final delivery edge; rejected rows
    // are removed before any provider turn can observe them.
    let authorizedIds: Set<string> | undefined;
    if (this._pendingDrainAdmission) {
      const decisions = this._pendingMessages.map((entry) => ({
        entry,
        admission: normalizeQueueAdmissionDecision(this._pendingDrainAdmission!(entry)),
      }));
      const rejected = decisions.filter(({ admission }) => admission === 'stale');
      for (const { entry } of rejected) this.removePendingMessage(entry.clientMessageId);
      const retryEntries = decisions.filter(({ admission }) => admission === 'retry').map(({ entry }) => entry);
      this.schedulePendingAuthorityRetry(retryEntries);
      authorizedIds = new Set(
        decisions.filter(({ admission }) => admission === 'authorized').map(({ entry }) => entry.clientMessageId),
      );
      for (const clientMessageId of authorizedIds) this._pendingAuthorityRetryAttempts.delete(clientMessageId);
      if (authorizedIds.size === 0) return false;
    }
    if (selectedIds) {
      authorizedIds = new Set(this._pendingMessages.filter((entry) => selectedIds.has(entry.clientMessageId)
        && (!authorizedIds || authorizedIds.has(entry.clientMessageId))).map((entry) => entry.clientMessageId));
      if (authorizedIds.size === 0) return false;
    }
    if (this.hasPendingAskQuestion()) {
      const activeTurnWork = this.hasActiveTurnWork();
      const askEligibleIds = new Set(
        this._pendingMessages
          .filter((entry) => (
            (!authorizedIds || authorizedIds.has(entry.clientMessageId))
            && (
              this.canBypassPendingAskQuestion(entry)
              || (!activeTurnWork && this.isManualHumanNonBlockingPreemptCandidate(entry.text, entry.clientMessageId, entry))
            )
          ))
          .map((entry) => entry.clientMessageId),
      );
      if (askEligibleIds.size === 0) return false;
      authorizedIds = askEligibleIds;
    } else {
      this.releaseAskQuestionBlockedHumanEntries({ skipAutoFlush: true });
    }
    const activity = this.getActivitySnapshot();
    if (activity.blockingWorkCount > 0) {
      logger.warn(
        {
          sessionKey: this.sessionKey,
          pendingCount: this._pendingMessages.length,
          pendingVersion: this._pendingVersion,
          activityGeneration: this.currentActivityGeneration(),
          blockingWorkCount: activity.blockingWorkCount,
          busyReasons: activity.busyReasons,
        },
        'transport runtime pending drain deferred because activity reconciler still reports blocking work',
      );
      if (this._status === 'idle') this.setStatus('tool_running');
      return false;
    }
    // Draining now supersedes any pending recoverable-retry backoff.
    this.clearRecoverableRetryTimer();

    const retryEntryIds = this._capacityRetryEntryIds.length > 0
      ? this._capacityRetryEntryIds
      : this._recoverableRetryEntryIds;
    const capacityRetry = this._capacityRetryEntryIds.length > 0;
    if (capacityRetry) this._capacityRetryEntryIds = [];
    this._recoverableRetryEntryIds = [];
    let messages: PendingTransportMessage[];
    if (retryEntryIds.length > 0) {
      const retryEntriesById = new Map(
        this._pendingMessages.map((entry) => [entry.clientMessageId, entry]),
      );
      messages = retryEntryIds
        .map((clientMessageId) => retryEntriesById.get(clientMessageId))
        .filter((entry): entry is PendingTransportMessage => (
          entry !== undefined && (!authorizedIds || authorizedIds.has(entry.clientMessageId))
        ));
      if (messages.length > 0) {
        const retryEntryIdSet = new Set(retryEntryIds);
        this._pendingMessages = this._pendingMessages.filter(
          (entry) => !retryEntryIdSet.has(entry.clientMessageId),
        );
      } else {
        // The user removed the whole retried turn during backoff. Its timer no
        // longer owns the queue; drain the next target-consistent batch while
        // preserving target-machine boundaries across queued entries.
        const drainCandidates = authorizedIds
          ? this._pendingMessages.filter((entry) => authorizedIds!.has(entry.clientMessageId))
          : [...this._pendingMessages];
        messages = takeDrainBatch(drainCandidates, undefined, this.hostCollabActivitySplitFn(drainCandidates));
        const messageIds = new Set(messages.map((entry) => entry.clientMessageId));
        this._pendingMessages = this._pendingMessages.filter((entry) => !messageIds.has(entry.clientMessageId));
      }
    } else {
      const drainCandidates = authorizedIds
        ? this._pendingMessages.filter((entry) => authorizedIds!.has(entry.clientMessageId))
        : [...this._pendingMessages];
      messages = takeDrainBatch(drainCandidates, undefined, this.hostCollabActivitySplitFn(drainCandidates));
      const messageIds = new Set(messages.map((entry) => entry.clientMessageId));
      this._pendingMessages = this._pendingMessages.filter((entry) => !messageIds.has(entry.clientMessageId));
    }
    if (messages.length === 0) return false;
    for (const entry of messages) this._pendingAuthorityRetryAttempts.delete(entry.clientMessageId);
    // A pending row is leased before it leaves the runtime FIFO.  Finalizing it
    // here used to create a delivery tombstone before provider.send() had even
    // started; teardown/upgrade preservation then re-enqueued the active entry
    // from that false proof and replayed it after reconnect.  Keep the durable
    // handoff live until the provider acceptance boundary instead.
    const leasedMessages = this.acquireDispatchHandoffs(messages);
    if (!leasedMessages) {
      this._pendingMessages.unshift(...messages);
      this._pendingVersion++;
      return false;
    }
    messages = leasedMessages;
    const timelineMessages = messages.filter((entry) => !entry.timelineCommitted);
    for (const entry of timelineMessages) entry.timelineCommitted = true;
    this._pendingVersion++;
    // Advance the queue version the moment the queue empties. The onDrain
    // callback below emits this new version on both the per-entry
    // `user.message` events and the cleared `session.state`, so a stale
    // pre-drain snapshot (lower version) delivered later cannot resurrect
    // these entries in the UI.
    const merged = messages.map((entry) => entry.text).join('\n\n');
    const attachments = messages.flatMap((entry) => entry.attachments ?? []);
    const drainMetadata: ActivityDrainMetadata = {
      activityGeneration: this.currentActivityGeneration(),
      pendingVersion: this._pendingVersion,
      entries: messages.map((entry, index) => ({
        clientMessageId: entry.clientMessageId,
        ordinal: index,
        ...(entry.sharedActor?.queuedAt ? { queuedAt: entry.sharedActor.queuedAt } : {}),
        ...(entry.attachments?.length ? { attachmentIds: entry.attachments.map((attachment) => attachment.id) } : {}),
        ...(entry.sharedActor?.snapshot?.target?.kind === 'main' ? { actorSessionName: entry.sharedActor.snapshot.target.sessionName } : {}),
        ...(entry.sharedActor?.actionId ? { sharedActionId: entry.sharedActor.actionId } : {}),
      })),
    };
    // N1 defensive fix (audit f395d49c-78c) — set `_sending=true` BEFORE
    // calling `_onDrain` so any synchronous re-entrant `runtime.send` from
    // an onDrain listener queues into `_pendingMessages` instead of
    // initiating a parallel dispatch.
    this._sending = true;
    try {
      quickCollabMirrorHooks?.onTurnBound?.(
        this.sessionKey,
        messages.map((entry) => entry.clientMessageId).filter((id): id is string => Boolean(id)),
        { replaceActive: true },
      );
    } catch (err) {
      logger.warn({ err, sessionKey: this.sessionKey }, 'quick-collab mirror onDrain hook threw');
    }
    // N-R1 fix (audit 0419d1ac-1f4) — isolate `_onDrain` so an observer
    // exception does NOT skip `_dispatchTurn`. Before this fix, the
    // sequence `_sending=true` → `_onDrain throws` → propagation aborted
    // `_dispatchTurn` AND left `_sending` permanently true with
    // `_pendingMessages` already spliced empty — runtime stuck forever,
    // user-visible as bug 2 "bot stays asleep".
    try {
      this._onDrain?.(timelineMessages.map(drainPendingEntry), merged, messages.length, drainMetadata);
    } catch (err) {
      logger.warn(
        { err, providerSessionId: this._providerSessionId, count: messages.length },
        '_drainPending: onDrain listener threw',
      );
    }
    // N-R7 fix (audit 0419d1ac-1f4) — `_dispatchTurn` synchronous prologue
    // (`_history.push`, `setStatus`, `_activeTurn` setup) can in principle
    // throw via the `setStatus → _onStatusChange → timelineEmitter.emit`
    // chain. After C1b isolates `setStatus`, this becomes much harder to
    // trigger, but defense-in-depth: if the sync prologue ever throws,
    // we MUST reset `_sending` and surface an error status, otherwise the
    // runtime is wedged at `_sending=true` with no in-flight turn.
    try {
      this._dispatchTurn(
        merged,
        messages.length === 1 ? messages[0]?.clientMessageId : undefined,
        attachments.length > 0 ? attachments : undefined,
        messages,
      );
    } catch (err) {
      logger.error(
        { err, providerSessionId: this._providerSessionId, count: messages.length },
        '_drainPending: _dispatchTurn synchronous prologue threw — resetting runtime state',
      );
      this.settleActiveDispatchHandoffs(this._activeDispatchEntries, {
        providerStarted: this._activeDispatchProviderStarted,
        providerAccepted: this._activeDispatchProviderAccepted,
        sideEffectEvidence: this._activeDispatchHasSideEffectEvidence,
        abandonIfUnaccepted: true,
        reason: 'sync_dispatch_prologue_failure',
      });
      this._sending = false;
      this._activeTurn = null;
      this._activeDispatchEntries = [];
      try {
        quickCollabMirrorHooks?.onTurnFailed?.(this.sessionKey);
      } catch { /* ignore */ }
      const syncOriginSource = messages.length > 0 && messages.every((m) => m.originSource === ADVISORY_COUNCIL_L1_SOURCE)
        ? ADVISORY_COUNCIL_L1_SOURCE
        : undefined;
      this.emitDriftTurnFailure(
        `sync-prologue:${this._runtimeInstanceId}:${messages[0]?.clientMessageId ?? Date.now()}`,
        syncOriginSource,
      );
      this.closeOpenTools('errored', 'provider_error');
      this.clearStalePendingCancelFallbackTimer();
      this._activeDispatchProviderStarted = false;
      this._activeDispatchCancelled = false;
      this.clearActiveDispatchOwner();
      this._activeDispatchStaleRecoveryStarted = false;
      // Last-resort status update; `setStatus` itself is isolated post-C1b
      // but wrap defensively in case future code regresses that contract.
      try { this.setStatus('error'); } catch { /* swallow */ }
      // Note: `messages` are NOT restored to `_pendingMessages`. Restoring
      // would create a tight retry loop against the same failing path.
      // The user must resend; the error status notifies them.
    }
    return true;
  }

  private static readonly MAX_TRACKED_EXTERNAL_CANCELS = 64;

  private isDispatchLocallyCancelled(dispatchId: number): boolean {
    return this._locallyCancelledDispatchIds.has(dispatchId);
  }

  private markExternalCancelIssued(dispatchId: number): void {
    this._externalCancelIssuedDispatchIds.delete(dispatchId);
    while (this._externalCancelIssuedDispatchIds.size >= TransportSessionRuntime.MAX_TRACKED_EXTERNAL_CANCELS) {
      const oldest = this._externalCancelIssuedDispatchIds.values().next().value;
      if (oldest === undefined) break;
      this._externalCancelIssuedDispatchIds.delete(oldest);
    }
    this._externalCancelIssuedDispatchIds.add(dispatchId);
  }

  private clearDispatchCancellationState(dispatchId: number): void {
    this._locallyCancelledDispatchIds.delete(dispatchId);
    this._externalCancelIssuedDispatchIds.delete(dispatchId);
  }

  /** Consume one late-CANCELLED grace budget owned by the currently active dispatch. */
  private consumeExternalCompletionGraceCancel(): boolean {
    if (
      this._externalCompletionGraceCancelsToIgnore <= 0
      || this._externalCompletionGraceCancelDispatchId === null
      || this._activeDispatchId !== this._externalCompletionGraceCancelDispatchId
    ) {
      return false;
    }
    this._externalCompletionGraceCancelsToIgnore--;
    if (this._externalCompletionGraceCancelsToIgnore === 0) {
      this._externalCompletionGraceCancelDispatchId = null;
    }
    return true;
  }

  /** Retire any unconsumed external-completion late-CANCELLED grace belonging to a terminating dispatch. */
  private retireExternalCompletionGrace(dispatchId: number | null = this._activeDispatchId): void {
    if (
      this._externalCompletionGraceCancelDispatchId === null
      || (dispatchId !== null && this._externalCompletionGraceCancelDispatchId !== dispatchId)
    ) {
      return;
    }
    this._externalCompletionGraceCancelsToIgnore = 0;
    this._externalCompletionGraceCancelDispatchId = null;
  }

  private clearInferredCompactionObservation(): void {
    if (this._compactionObservedDispatch?.outcome !== 'committed') {
      this._compactionObservedDispatch = null;
    }
  }

  private consumeCompactionObservedForActiveDispatch(): boolean {
    const observed = this._compactionObservedDispatch;
    if (!observed) return false;
    const matches = observed.dispatchId === this._activeDispatchId
      && observed.generation === this._activityGeneration;
    this._compactionObservedDispatch = null;
    return matches;
  }

  /** Clear active dispatch ownership and retire any external-completion grace bound to it. */
  private clearActiveDispatchOwner(dispatchId: number | null = this._activeDispatchId): void {
    this.retireExternalCompletionGrace(dispatchId);
    const targetDispatchId = dispatchId ?? this._activeDispatchId;
    if (this._compactionObservedDispatch?.dispatchId === targetDispatchId) {
      const committedBeforeSettle = this._compactionObservedDispatch.outcome === 'committed'
        && this._compactionObservedDispatch.generation === this._activityGeneration;
      const compactionOriginSource = this._compactionObservedDispatch.originSource
        ?? this._activeDispatchOriginSource
        ?? this.resolveActiveTurnOriginSource();
      this._compactionObservedDispatch = null;
      if (committedBeforeSettle) {
        this.reinjectAfterCompaction('compaction', compactionOriginSource);
      }
    }
    this._activeDispatchOriginSource = undefined;
    if (dispatchId === null || this._activeDispatchId === dispatchId) {
      this._activeDispatchId = null;
      this._activeDispatchHostCollabActivity = undefined;
      this._activeDispatchStartedAt = 0;
      this._unacknowledgedActiveAppends = [];
      clearPreEvaluatedParticipantToolDecisions(this.sessionKey);
    }
  }

  private cancelActiveDispatchLocally(dispatchId: number | null = this._activeDispatchId): void {
    // All ordinary cancel and cancelled-continuation callers share this gate.
    // Local settlement is not a terminal certificate for an unresolved Stop.
    if (this._unconfirmedProviderStop) return;
    if (dispatchId !== null && this._activeDispatchId !== dispatchId) {
      this.clearDispatchCancellationState(dispatchId);
      return;
    }
    this.markCurrentActivityGenerationLocallyCancelled();
    this.clearInferredCompactionObservation();
    if (!this._activeTurn && !this._sending) {
      this.rollbackActiveSummarySyncReservation(dispatchId ?? undefined);
      this.clearTurnAskQuestionState();
      this.closeOpenTools('cancelled', 'user_cancelled');
      if (dispatchId !== null) this.clearDispatchCancellationState(dispatchId);
      this.settleActiveDispatchHandoffs(this._activeDispatchEntries, {
        providerStarted: this._activeDispatchProviderStarted,
        providerAccepted: this._activeDispatchProviderAccepted,
        sideEffectEvidence: this._activeDispatchHasSideEffectEvidence,
        abandonIfUnaccepted: true,
        dropReason: 'user_cleared',
        reason: 'user_cancelled_stale',
      });
      this._activeDispatchEntries = [];
      this.clearStalePendingCancelFallbackTimer();
      this._activeDispatchCancelled = false;
      this._activeDispatchProviderStarted = false;
      this.clearActiveDispatchOwner(dispatchId);
      this._activeDispatchStaleRecoveryStarted = false;
      if (!this._drainPending()) {
        this.setStatus('idle');
      }
      return;
    }
    const activeEntries = this._activeDispatchEntries;
    this.settleActiveDispatchHandoffs(activeEntries, {
      providerStarted: this._activeDispatchProviderStarted,
      providerAccepted: this._activeDispatchProviderAccepted,
      sideEffectEvidence: this._activeDispatchHasSideEffectEvidence,
      abandonIfUnaccepted: true,
      dropReason: 'user_cleared',
      reason: 'user_cancelled',
    });
    this._sending = false;
    this.rollbackActiveSummarySyncReservation(dispatchId ?? undefined);
    this._activeTurn?.reject(makeCancelledProviderError());
    this._activeTurn = null;
    this._activeDispatchEntries = [];
    this.clearStalePendingCancelFallbackTimer();
    this._activeDispatchCancelled = false;
    this._activeDispatchProviderStarted = false;
    this.clearActiveDispatchOwner(dispatchId);
    this._activeDispatchStaleRecoveryStarted = false;
    this.clearTurnAskQuestionState();
    this.closeOpenTools('cancelled', 'user_cancelled');
    if (!this._drainPending()) {
      this.setStatus('idle');
    }
  }

  private mergeMessagePreambles(entries: PendingTransportMessage[] | undefined, userMessage?: string, extraPreamble?: string): string | undefined {
    if (!entries || entries.length === 0) return extraPreamble?.trim() || undefined;
    const seen = new Set<string>();
    const parts: string[] = [];
    let lastSupervisionContractBlock: string | undefined;
    const isControlMessage = isSlashControlCommandText(userMessage);
    if (userMessage && shouldResetTransportPreferenceContextForSessionControl(userMessage)) {
      // The compact control command must stay raw, and the next real turn
      // should re-seed stable preferences because the provider may have
      // discarded prior context during compaction.
      this._lastInjectedPreferenceContextSignature = null;
      this._lastInjectedSupervisionContractSignature = null;
    }
    for (const entry of entries) {
      const preamble = entry.messagePreamble?.trim();
      if (!preamble) continue;
      const preferenceFiltered = this.filterOneShotPreferenceContext(preamble, isControlMessage);
      if (!preferenceFiltered) continue;
      const extracted = extractDelimitedBlocks(
        preferenceFiltered,
        SUPERVISION_CONTRACT_PREAMBLE_START,
        SUPERVISION_CONTRACT_PREAMBLE_END,
      );
      if (extracted.blocks.length > 0) {
        lastSupervisionContractBlock = extracted.blocks.at(-1);
      }
      const retained = isControlMessage
        ? stripTargetMachinePreambles(extracted.withoutBlocks)
        : extracted.withoutBlocks;
      if (!retained || seen.has(retained)) continue;
      seen.add(retained);
      parts.push(retained);
    }
    const supervisionContract = lastSupervisionContractBlock
      ? this.filterOneShotSupervisionContractBlock(lastSupervisionContractBlock, isControlMessage)
      : undefined;
    if (supervisionContract && !seen.has(supervisionContract)) parts.push(supervisionContract);
    if (extraPreamble?.trim() && !seen.has(extraPreamble.trim())) parts.push(extraPreamble.trim());
    return parts.join('\n\n') || undefined;
  }

  private filterOneShotPreferenceContext(preamble: string, isControlMessage: boolean): string | undefined {
    const extracted = extractPreferenceContextBlocks(preamble);
    if (extracted.blocks.length === 0) return preamble;
    const signature = normalizePreferenceContextSignature(extracted.blocks);
    if (isControlMessage) return extracted.withoutBlocks || undefined;
    if (signature && signature === this._lastInjectedPreferenceContextSignature) {
      return extracted.withoutBlocks || undefined;
    }
    if (signature) {
      this._preferenceContextInjectionAttempt ??= {
        previous: this._lastInjectedPreferenceContextSignature,
      };
      this._lastInjectedPreferenceContextSignature = signature;
    }
    return preamble;
  }

  private filterOneShotSupervisionContractBlock(contractBlock: string, isControlMessage: boolean): string | undefined {
    if (isControlMessage) return undefined;
    const signature = normalizeStableContextSignature([contractBlock]);
    if (signature && signature === this._lastInjectedSupervisionContractSignature) {
      return SUPERVISION_CONTRACTS_IN_FORCE_REFERENCE;
    }
    if (signature) {
      this._supervisionContractInjectionAttempt ??= {
        previous: this._lastInjectedSupervisionContractSignature,
      };
      this._lastInjectedSupervisionContractSignature = signature;
    }
    return contractBlock;
  }

  private async refreshContextBootstrap(options?: {
    phase?: 'initialize' | 'dispatch';
    timeoutMs?: number;
  }): Promise<'applied' | 'skipped' | 'timeout' | 'failed'> {
    if (!this._contextBootstrapResolver) return 'skipped';
    const phase = options?.phase ?? 'dispatch';
    const timeoutMs = options?.timeoutMs ?? getTransportContextBudgetMs();
    let bootstrapPromise: Promise<TransportContextBootstrap>;
    try {
      bootstrapPromise = this._deferredContextBootstrap ?? Promise.resolve(this._contextBootstrapResolver({
        cloudSkillDocsAlreadyDelivered: this._cloudSkillDocsStartupDelivered,
        startupMemoryAlreadyInjected: this._startupMemoryInjected,
      }));
    } catch (err) {
      incrementCounter('transport.context.bootstrap_failed', { phase });
      logger.warn({ err, sessionKey: this.sessionKey, phase }, 'transport context bootstrap failed before dispatch; continuing with existing context');
      return 'failed';
    }

    try {
      const outcome = await withTimeoutOutcome(bootstrapPromise, timeoutMs);
      if (outcome.timedOut) {
        incrementCounter('transport.context.bootstrap_timeout', { phase });
        logger.warn({
          sessionKey: this.sessionKey,
          provider: this.provider.id,
          phase,
          timeoutMs,
        }, 'transport context bootstrap timed out; continuing with existing context');
        return 'timeout';
      }
      this.applyContextBootstrap(outcome.value);
      return 'applied';
    } catch (err) {
      incrementCounter('transport.context.bootstrap_failed', { phase });
      logger.warn({ err, sessionKey: this.sessionKey, phase }, 'transport context bootstrap failed; continuing with existing context');
      return 'failed';
    }
  }

  private providerIsolatesCloudDocsHistory(): boolean {
    return this.provider.capabilities?.actorHistoryIsolation === true
      || this.provider.capabilities?.multiTurn === false;
  }

  private resolveCanonicalCloudSkillActorKey(
    turnOrigin: SdkTurnOriginSummary,
    currentServerId: string,
  ): string | null {
    const sessionScope = this._skillSessionId ?? this.sessionKey;
    if (turnOrigin.state === 'mixed') return null;
    if (turnOrigin.state === 'participant') {
      const actorId = turnOrigin.actorUserId?.trim();
      if (!actorId) return null;
      return `participant:${actorId}:${currentServerId}:${sessionScope}`;
    }
    return `owner:${this._trustedOwnerId?.trim() || 'owner'}:${currentServerId}:${sessionScope}`;
  }

  private persistCloudSkillDocsState(): void {
    const actorStates: Record<string, CloudSkillDocsActorDeliveryState> = {};
    for (const [k, v] of this._deliveredCloudSkillDocsByActor.entries()) {
      actorStates[k] = {
        fingerprint: v.fingerprint,
        epoch: v.epoch,
        lastVerifiedAt: v.lastVerifiedAt,
        ...(v.hadNonEmpty !== undefined ? { hadNonEmpty: v.hadNonEmpty } : {}),
        ...(Array.isArray(v.itemIds) ? { itemIds: [...v.itemIds] } : {}),
        ...(v.needsReplacement ? { needsReplacement: true } : {}),
      };
    }
    try {
      this._onCloudSkillDocsStartupDelivered?.({
        epoch: this._deliveredCloudSkillDocsEpoch,
        fingerprint: this._deliveredCloudSkillDocsFingerprint,
        lastVerifiedAt: this._deliveredCloudSkillDocsLastVerifiedAt,
        actorKey: this._deliveredCloudSkillDocsActorKey,
        hadNonEmpty: this._deliveredCloudSkillDocsHadNonEmpty,
        actorStates: Object.keys(actorStates).length > 0 ? actorStates : undefined,
        ...(this._hasNonOwnerTurnInThread ? { sharedHistory: true } : {}),
        ...(this._deliveredPrivateCloudSkillDocsInThread ? { privateInThread: true } : {}),
        ...(this._threadCloudSkillDocsScope ? { threadScope: this._threadCloudSkillDocsScope } : {}),
      });
    } catch (err) {
      logger.warn({ err, sessionKey: this.sessionKey }, 'onCloudSkillDocsStartupDelivered callback failed');
    }
  }

  private resolveEntryCloudSkillActorKey(entry: PendingTransportMessage, serverId: string): string | null {
    const sessionScope = this._skillSessionId ?? this.sessionKey;
    if (entry.sharedActor?.effectiveActorRole === 'participant') {
      const actorId = entry.sharedActor.actorUserId?.trim();
      if (!actorId) return null;
      return `participant:${actorId}:${serverId}:${sessionScope}`;
    }
    return `owner:${this._trustedOwnerId?.trim() || 'owner'}:${serverId}:${sessionScope}`;
  }

  private evaluateActiveThreadCloudDocsHistoryValidity(
    entries?: readonly PendingTransportMessage[],
  ): { valid: boolean; reason?: string } {
    if (this._pendingThreadRotation) {
      return { valid: false, reason: 'pending_thread_rotation' };
    }
    if (this.providerIsolatesCloudDocsHistory()) {
      return { valid: true };
    }
    const serverId = this._serverId?.trim() || getSharedContextRuntimeCredentials()?.serverId?.trim() || '';
    const liveEpoch = serverId ? readCloudSkillDocsCacheEpoch(serverId) : undefined;
    const hasPrivateInThread = this._deliveredPrivateCloudSkillDocsInThread
      || this._threadCloudSkillDocsScope?.visibility === 'actor_private';
    const hasAnyDocsInThread = hasPrivateInThread
      || (this._threadCloudSkillDocsScope !== null && this._threadCloudSkillDocsScope.itemIds.length > 0)
      || this._deliveredCloudSkillDocsHadNonEmpty;
    if (hasAnyDocsInThread && this._threadCloudSkillDocsScope?.audienceDigest === 'fail_closed') {
      return { valid: false, reason: 'fail_closed_scope' };
    }
    const hasNonControlEntries = !entries
      || entries.some((entry) => !entry.peerAudit && !entry.delegationReply && !entry.commandMode);
    if (hasAnyDocsInThread && hasNonControlEntries && this.getTurnOriginSummary().state === 'mixed') {
      return { valid: false, reason: 'mixed_turn_origin' };
    }
    if (
      hasAnyDocsInThread
      && this._deliveredCloudSkillDocsEpoch !== null
      && liveEpoch !== undefined
      && liveEpoch !== this._deliveredCloudSkillDocsEpoch
    ) {
      return { valid: false, reason: 'epoch_invalidated' };
    }

    const now = Date.now();
    const isSharedThread = this._hasNonOwnerTurnInThread
      || this._threadCloudSkillDocsScope?.visibility === 'shared_common';
    const checkActorState = (actorKey: string | null, isParticipant: boolean): { valid: boolean; reason?: string } => {
      if (!hasAnyDocsInThread) return { valid: true };
      if (isParticipant && (hasPrivateInThread || !this._hasNonOwnerTurnInThread)) {
        return { valid: false, reason: 'participant_requires_shared_rotation' };
      }
      const actorState = (actorKey ? this._deliveredCloudSkillDocsByActor.get(actorKey) : undefined)
        ?? (!isParticipant && this._deliveredCloudSkillDocsByActor.size === 0
          ? (this._deliveredCloudSkillDocsLegacyFallback ?? undefined)
          : undefined);
      if (isSharedThread || isParticipant) {
        if (!actorState) {
          return { valid: false, reason: 'missing_actor_verification' };
        }
        if (liveEpoch !== undefined && actorState.epoch !== liveEpoch) {
          return { valid: false, reason: 'actor_epoch_mismatch' };
        }
        if (
          actorState.lastVerifiedAt === null
          || (now - actorState.lastVerifiedAt) >= CLOUD_SKILL_DOCS_CACHE_TTL_MS
        ) {
          return { valid: false, reason: 'actor_ttl_expired' };
        }
      } else if (actorState) {
        if (liveEpoch !== undefined && actorState.epoch !== liveEpoch) {
          return { valid: false, reason: 'owner_epoch_mismatch' };
        }
        if (
          actorState.lastVerifiedAt === null
          || (now - actorState.lastVerifiedAt) >= CLOUD_SKILL_DOCS_CACHE_TTL_MS
        ) {
          return { valid: false, reason: 'owner_ttl_expired' };
        }
      }
      return { valid: true };
    };

    if (entries) {
      for (const entry of entries) {
        if (entry.peerAudit || entry.delegationReply || entry.commandMode) continue;
        const isParticipant = entry.sharedActor?.effectiveActorRole === 'participant';
        const res = checkActorState(this.resolveEntryCloudSkillActorKey(entry, serverId), isParticipant);
        if (!res.valid) return res;
      }
      return { valid: true };
    }

    const liveOrigin = this.getTurnOriginSummary();
    const liveActorKey = this.resolveCanonicalCloudSkillActorKey(liveOrigin, serverId);
    return checkActorState(liveActorKey, liveOrigin.state === 'participant');
  }

  private activeTurnTargetMachineKey(): string | null {
    if (this._activeDispatchEntries.length === 0) return null;
    return pendingTargetMachineKey(this._activeDispatchEntries[0]);
  }

  private isExternalMcpThreadAudienceAllowed(
    entries?: readonly PendingTransportMessage[],
    override?: { liveOrigin?: ReturnType<TransportSessionRuntime['getTurnOriginSummary']>; liveActorKey?: string | null },
  ): boolean {
    if (this.providerIsolatesCloudDocsHistory() || !this._threadExternalMcpInThread) {
      return true;
    }
    const serverId = this._serverId?.trim() || getSharedContextRuntimeCredentials()?.serverId?.trim() || '';
    const hasNonControlEntries = !entries
      || entries.some((entry) => !entry.peerAudit && !entry.delegationReply && !entry.commandMode);
    if (!hasNonControlEntries) {
      return true;
    }
    const liveOrigin = override?.liveOrigin ?? this.getTurnOriginSummary();
    if (liveOrigin.state === 'mixed') {
      return false;
    }
    if (entries) {
      for (const entry of entries) {
        if (entry.peerAudit || entry.delegationReply || entry.commandMode) continue;
        const entryActorKey = this.resolveEntryCloudSkillActorKey(entry, serverId);
        if (this._threadExternalMcpActorKey !== null && entryActorKey !== this._threadExternalMcpActorKey) {
          return false;
        }
      }
      return true;
    }
    const liveActorKey = override?.liveActorKey !== undefined
      ? override.liveActorKey
      : this.resolveCanonicalCloudSkillActorKey(liveOrigin, serverId);
    return this._threadExternalMcpActorKey === null || liveActorKey === this._threadExternalMcpActorKey;
  }

  private canAppendEntriesToCurrentThread(entries: readonly PendingTransportMessage[]): boolean {
    if (this.hasPendingAskQuestion() && !entries.every((entry) => this.canBypassPendingAskQuestion(entry))) {
      return false;
    }
    if (entries.some((entry) => entry.askQuestionBlocked === true)) {
      return false;
    }
    const activeTarget = this.activeTurnTargetMachineKey();
    if (entries.some((entry) => entry.askAnswer !== true && pendingTargetMachineKey(entry) !== activeTarget)) {
      return false;
    }
    if (!this.isExternalMcpThreadAudienceAllowed(entries)) {
      return false;
    }
    return this.evaluateActiveThreadCloudDocsHistoryValidity(entries).valid;
  }

  private readonly _cloudDocsAppendRevalInflight = new Map<string, Promise<void>>();

  private matchesActiveTurnSnapshot(snapshot: {
    providerSessionId: string | null;
    activeDispatchId: number | null;
    activeTurn: unknown;
    activityGeneration: number;
  }): boolean {
    return this.hasActiveTurnWork()
      && this._providerSessionId === snapshot.providerSessionId
      && this._activeDispatchId === snapshot.activeDispatchId
      && this._activeTurn === snapshot.activeTurn
      && this._activityGeneration === snapshot.activityGeneration;
  }

  /**
   * Synchronously collects only non-control actors whose Cloud Skill Docs validity
   * failed for refreshable cache reasons (TTL expiry or epoch bump), avoiding any
   * async microtask yield on healthy/cached active-turn appends.
   */
  private collectCloudDocsActorsNeedingAppendRevalidation(
    selected: readonly PendingTransportMessage[],
  ): Map<
    string,
    {
      entry: PendingTransportMessage;
      isParticipant: boolean;
      actorState: CloudSkillDocsActorDeliveryState;
      turnOrigin: SdkTurnOriginSummary;
    }
  > {
    const actorsToRefresh = new Map<
      string,
      {
        entry: PendingTransportMessage;
        isParticipant: boolean;
        actorState: CloudSkillDocsActorDeliveryState;
        turnOrigin: SdkTurnOriginSummary;
      }
    >();
    if (this._pendingThreadRotation || this.providerIsolatesCloudDocsHistory()) {
      return actorsToRefresh;
    }

    const serverId = this._serverId?.trim() || getSharedContextRuntimeCredentials()?.serverId?.trim() || '';
    const hasPrivateInThread = this._deliveredPrivateCloudSkillDocsInThread
      || this._threadCloudSkillDocsScope?.visibility === 'actor_private';
    const hasAnyDocsInThread = hasPrivateInThread
      || (this._threadCloudSkillDocsScope !== null && this._threadCloudSkillDocsScope.itemIds.length > 0)
      || this._deliveredCloudSkillDocsHadNonEmpty;
    if (!hasAnyDocsInThread || this._threadCloudSkillDocsScope?.audienceDigest === 'fail_closed') {
      return actorsToRefresh;
    }

    const refreshableReasons = new Set([
      'owner_ttl_expired',
      'actor_ttl_expired',
      'epoch_invalidated',
      'owner_epoch_mismatch',
      'actor_epoch_mismatch',
    ]);

    for (const entry of selected) {
      if (
        entry.peerAudit
        || entry.delegationReply
        || entry.commandMode
        || isDelegationUnsupportedControlText(entry.text)
        || this.hasUnsupportedAppendAttachments(entry.attachments)
      ) {
        continue;
      }
      const validity = this.evaluateActiveThreadCloudDocsHistoryValidity([entry]);
      if (validity.valid || !validity.reason || !refreshableReasons.has(validity.reason)) {
        continue;
      }
      const isParticipant = entry.sharedActor?.effectiveActorRole === 'participant';
      if (isParticipant && (hasPrivateInThread || !this._hasNonOwnerTurnInThread)) {
        continue;
      }
      const actorKey = this.resolveEntryCloudSkillActorKey(entry, serverId);
      if (!actorKey || actorsToRefresh.has(actorKey)) {
        continue;
      }
      const actorState = this._deliveredCloudSkillDocsByActor.get(actorKey)
        ?? (!isParticipant && this._deliveredCloudSkillDocsByActor.size === 0
          ? (this._deliveredCloudSkillDocsLegacyFallback ?? undefined)
          : undefined);
      if (!actorState) {
        continue;
      }
      const turnOrigin = summarizeSdkTurnOrigins([entry]);
      if (turnOrigin.state === 'mixed') {
        continue;
      }
      actorsToRefresh.set(actorKey, { entry, isParticipant, actorState, turnOrigin });
    }
    return actorsToRefresh;
  }

  /**
   * Live-reverify stale Cloud Skill Docs (TTL expiry or epoch bump) before
   * deferring active-turn appends, coalescing concurrent callers per actor/turn
   * and preserving fail-closed invariants for isolation, revocation, and settle races.
   */
  private async revalidateCloudDocsActorsForAppend(
    actorsToRefresh: Map<
      string,
      {
        entry: PendingTransportMessage;
        isParticipant: boolean;
        actorState: CloudSkillDocsActorDeliveryState;
        turnOrigin: SdkTurnOriginSummary;
      }
    >,
    capturedTurnSnapshot: {
      providerSessionId: string | null;
      activeDispatchId: number | null;
      activeTurn: unknown;
      activityGeneration: number;
    },
  ): Promise<AppendQueuedMessagesResult | null> {
    const serverId = this._serverId?.trim() || getSharedContextRuntimeCredentials()?.serverId?.trim() || '';
    const hasPrivateInThread = this._deliveredPrivateCloudSkillDocsInThread
      || this._threadCloudSkillDocsScope?.visibility === 'actor_private';
    const hasAnyDocsInThread = hasPrivateInThread
      || (this._threadCloudSkillDocsScope !== null && this._threadCloudSkillDocsScope.itemIds.length > 0)
      || this._deliveredCloudSkillDocsHadNonEmpty;

    for (const [actorKey, { isParticipant, actorState, turnOrigin }] of actorsToRefresh.entries()) {
      const inflightKey = `${actorKey}::${capturedTurnSnapshot.providerSessionId ?? ''}::${capturedTurnSnapshot.activeDispatchId ?? ''}::${capturedTurnSnapshot.activityGeneration}`;
      let inflight = this._cloudDocsAppendRevalInflight.get(inflightKey);
      if (!inflight) {
        const isSharedPersistentThread = this._hasNonOwnerTurnInThread
          || isParticipant
          || this._threadCloudSkillDocsScope?.visibility === 'shared_common';
        inflight = (async () => {
          const fresh = await fetchTurnScopedCloudSkillDocs({
            sessionId: this._skillSessionId ?? this.sessionKey,
            turnOrigin,
            actorHistoryIsolated: false,
            contextNamespace: this._contextNamespace,
            forceRefresh: actorState.needsReplacement === true,
            timeoutMs: Math.min(getTransportContextBudgetMs(), BOOTSTRAP_BACKEND_FETCH_TIMEOUT_MS),
          });

          if (
            this._pendingThreadRotation
            || !this.matchesActiveTurnSnapshot(capturedTurnSnapshot)
            || (hasAnyDocsInThread && this.getTurnOriginSummary().state === 'mixed')
            || !fresh.index
          ) {
            return;
          }
          const currentEpochAfter = serverId ? readCloudSkillDocsCacheEpoch(serverId) : undefined;
          if (
            fresh.binding?.epoch !== undefined
            && currentEpochAfter !== undefined
            && fresh.binding.epoch !== currentEpochAfter
          ) {
            return;
          }

          const effectiveIndex = isSharedPersistentThread && fresh.index.visibility !== 'shared_common'
            ? {
                docs: [],
                foldedFolders: [],
                totalMatched: 0,
                truncated: false,
                visibility: 'shared_common' as const,
                audienceDigest: 'fail_closed',
              }
            : fresh.index;

          if (this.shouldRotateThreadForCloudSkillDocs({
            providerIsolatesHistory: false,
            isSharedPersistentThread,
            nextIndex: effectiveIndex,
            unverifiedAfterChange: false,
          })) {
            return;
          }
          const verifiedAt = Date.now();
          const nextEpoch = fresh.binding?.epoch ?? currentEpochAfter ?? actorState.epoch ?? null;
          const isRawEmpty = effectiveIndex.docs.length === 0 && effectiveIndex.foldedFolders.length === 0;
          const baseCatalogText = isRawEmpty ? '' : buildStartupCloudSkillDocsText(effectiveIndex);
          const freshFingerprint = computeCloudSkillDocsFingerprint(actorKey, baseCatalogText, isRawEmpty);
          const sharedContextActive = isSharedPersistentThread
            || this._threadCloudSkillDocsScope?.visibility === 'shared_common'
            || effectiveIndex.visibility === 'shared_common';
          if (hasRevokedCloudSkillDocItemsForActiveAppend({
            sharedContextActive,
            prevThreadScope: this._threadCloudSkillDocsScope,
            actorState,
            legacyDeliveredHadNonEmpty: this._deliveredCloudSkillDocsHadNonEmpty,
            freshFingerprint,
            nextIndex: effectiveIndex,
          })) {
            return;
          }

          const needsReplacement = freshFingerprint !== actorState.fingerprint;
          const nextActorItemIds = Array.isArray(actorState.itemIds)
            ? [...actorState.itemIds]
            : actorState.hadNonEmpty === false
              ? []
              : !needsReplacement
                ? collectCloudSkillDocScopeItemIds(effectiveIndex)
                : undefined;

          if (this._deliveredCloudSkillDocsByActor.size >= 16 && !this._deliveredCloudSkillDocsByActor.has(actorKey)) {
            const oldest = this._deliveredCloudSkillDocsByActor.keys().next().value;
            if (oldest !== undefined) this._deliveredCloudSkillDocsByActor.delete(oldest);
          }
          this._deliveredCloudSkillDocsByActor.set(actorKey, {
            fingerprint: actorState.fingerprint,
            epoch: nextEpoch,
            lastVerifiedAt: verifiedAt,
            ...(actorState.hadNonEmpty !== undefined ? { hadNonEmpty: actorState.hadNonEmpty } : {}),
            ...(nextActorItemIds !== undefined ? { itemIds: nextActorItemIds } : {}),
            ...(needsReplacement ? { needsReplacement: true } : {}),
          });
          this._deliveredCloudSkillDocsLegacyFallback = null;
          if (this._deliveredCloudSkillDocsActorKey === null || this._deliveredCloudSkillDocsActorKey === actorKey) {
            this._deliveredCloudSkillDocsActorKey = actorKey;
            this._deliveredCloudSkillDocsFingerprint = actorState.fingerprint;
          }
          this._deliveredCloudSkillDocsEpoch = nextEpoch;
          this._deliveredCloudSkillDocsLastVerifiedAt = verifiedAt;
          if (this._threadCloudSkillDocsScope) {
            this._threadCloudSkillDocsScope = {
              ...(effectiveIndex.visibility
                ? { visibility: effectiveIndex.visibility }
                : this._threadCloudSkillDocsScope.visibility
                  ? { visibility: this._threadCloudSkillDocsScope.visibility }
                  : {}),
              ...(effectiveIndex.audienceDigest
                ? { audienceDigest: effectiveIndex.audienceDigest }
                : this._threadCloudSkillDocsScope.audienceDigest
                  ? { audienceDigest: this._threadCloudSkillDocsScope.audienceDigest }
                  : {}),
              itemIds: [...this._threadCloudSkillDocsScope.itemIds],
            };
          }
          this.persistCloudSkillDocsState();
        })().finally(() => {
          if (this._cloudDocsAppendRevalInflight.get(inflightKey) === inflight) {
            this._cloudDocsAppendRevalInflight.delete(inflightKey);
          }
        });
        this._cloudDocsAppendRevalInflight.set(inflightKey, inflight);
      }

      await inflight;

      if (this._pendingThreadRotation) {
        return { status: 'deferred' };
      }
      if (!this.matchesActiveTurnSnapshot(capturedTurnSnapshot)) {
        return { status: 'stale' };
      }
    }

    return null;
  }

  private shouldRotateThreadForCloudSkillDocs(params: {
    providerIsolatesHistory: boolean;
    isSharedPersistentThread: boolean;
    nextIndex?: Pick<CloudSkillDocIndexResponse, 'docs' | 'foldedFolders' | 'visibility' | 'audienceDigest'> | null;
    unverifiedAfterChange?: boolean;
  }): boolean {
    if (params.providerIsolatesHistory) return false;
    const prevScope = this._threadCloudSkillDocsScope;
    const hasThreadDocs = this._deliveredPrivateCloudSkillDocsInThread
      || this._deliveredCloudSkillDocsHadNonEmpty
      || (prevScope !== null && prevScope.itemIds.length > 0);
    if (!hasThreadDocs) return false;

    if (this._deliveredPrivateCloudSkillDocsInThread && params.isSharedPersistentThread) {
      return true;
    }

    // Regardless of single-owner vs shared thread, if this thread already holds
    // prior Cloud Docs and re-verification fails (`!params.nextIndex`) after an
    // epoch/TTL/audience invalidation (`unverifiedAfterChange`), rotate once to
    // a clean thread instead of stalling ordinary turns in a retry loop.
    if (!params.nextIndex) {
      return params.unverifiedAfterChange === true;
    }

    const sharedContextActive = params.isSharedPersistentThread
      || prevScope?.visibility === 'shared_common'
      || params.nextIndex.visibility === 'shared_common';
    if (!sharedContextActive) {
      if (params.nextIndex.audienceDigest === 'fail_closed') return true;
      if (
        prevScope?.audienceDigest
        && params.nextIndex.audienceDigest
        && prevScope.audienceDigest !== params.nextIndex.audienceDigest
      ) {
        return true;
      }
      return false;
    }
    if (this._deliveredPrivateCloudSkillDocsInThread && params.nextIndex.visibility === 'shared_common') {
      return true;
    }
    if (params.nextIndex.audienceDigest === 'fail_closed') {
      return true;
    }
    if (
      prevScope?.audienceDigest
      && params.nextIndex.audienceDigest
      && prevScope.audienceDigest !== params.nextIndex.audienceDigest
    ) {
      return true;
    }
    if (prevScope && prevScope.itemIds.length > 0) {
      const nextItemSet = new Set(collectCloudSkillDocScopeItemIds(params.nextIndex));
      for (const prevId of prevScope.itemIds) {
        if (!nextItemSet.has(prevId)) return true;
      }
    } else if (!prevScope && this._deliveredCloudSkillDocsHadNonEmpty) {
      return true;
    }
    return false;
  }

  private buildExactStartupMemory(
    namespace: ContextNamespace,
    options?: { managedSkillsOnly?: boolean },
  ): Promise<TransportMemoryRecallArtifact | undefined> {
    return buildTransportStartupMemory(namespace, {
      projectDir: this._projectDir,
      sessionId: this._skillSessionId ?? this.sessionKey,
      providerId: this.provider.id,
      serverId: this._serverId,
      trustedOwnerId: this._trustedOwnerId,
      turnOrigin: this.getTurnOriginSummary(),
      includeManagedSkills: !this._managedSkillsStartupDelivered,
      includeCloudSkillDocs: !this._cloudSkillDocsStartupDelivered,
      actorHistoryIsolated: this.providerIsolatesCloudDocsHistory(),
      ...(options?.managedSkillsOnly ? { managedSkillsOnly: true } : {}),
    });
  }

  private async rotateProviderThreadForAudienceIsolation(options?: { markSharedHistory?: boolean }): Promise<void> {
    const markShared = options?.markSharedHistory === true;
    const baseConfig = this._lastInitConfig;
    if (
      !baseConfig
      || !this.provider.createSession
      || (!this.provider.endSession && (this._providerSessionId || this._pendingCloseOldSessionId))
    ) {
      throw {
        code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
        message: 'Cannot isolate persistent thread history across shared audience transition',
        recoverable: false,
      } satisfies ProviderError;
    }
    this._pendingThreadRotation = true;
    const oldSid = this._providerSessionId ?? this._pendingCloseOldSessionId;
    if (this._providerSessionId) {
      this._pendingCloseOldSessionId = this._providerSessionId;
      this._providerSessionId = null;
    }
    const nextConfig: SessionConfig = {
      ...baseConfig,
      fresh: true,
      resumeId: undefined,
      cloudSkillDocsAlreadyDelivered: false,
      cloudSkillDocsDeliveredActorKey: undefined,
      cloudSkillDocsDeliveredFingerprint: undefined,
      cloudSkillDocsDeliveredEpoch: undefined,
      cloudSkillDocsLastVerifiedAt: undefined,
      cloudSkillDocsDeliveredHadNonEmpty: undefined,
      cloudSkillDocsActorStates: undefined,
      cloudSkillDocsPrivateInThread: false,
      cloudSkillDocsSharedHistory: markShared,
      cloudSkillDocsThreadScope: undefined,
    };
    if (oldSid && this.provider.endSession) {
      try {
        await this.provider.endSession(oldSid);
        this._pendingCloseOldSessionId = null;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        this._skipIdleSilenceWaitOnRetry = true;
        logger.warn({ err, sessionKey: this.sessionKey, oldSid }, 'Transient endSession failure during thread isolation rotation; keeping old thread retired for retry');
        throw {
          code: PROVIDER_ERROR_CODES.CONNECTION_LOST,
          message: `Cannot close previous provider thread for isolation: ${detail}`,
          recoverable: true,
        } satisfies ProviderError;
      }
    }
    this._initializingProviderSessionId = nextConfig.sessionName ?? this.sessionKey;
    try {
      const newSid = await this.provider.createSession(nextConfig);
      this._providerSessionId = newSid;
      this._pendingThreadRotation = false;
      this._lastInitConfig = { ...nextConfig, fresh: false };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this._skipIdleSilenceWaitOnRetry = true;
      logger.warn({ err, sessionKey: this.sessionKey }, 'Transient createSession failure during thread isolation rotation; scheduling recoverable retry');
      throw {
        code: PROVIDER_ERROR_CODES.CONNECTION_LOST,
        message: `Cannot create fresh provider thread for isolation: ${detail}`,
        recoverable: true,
      } satisfies ProviderError;
    } finally {
      this._initializingProviderSessionId = null;
    }
    this._startupMemoryInjected = false;
    this._importantMemoryRefreshReason = 'clear';
    this._knowledgeDocsNeedsRefresh = true;
    this._lastBoundaryImportantMemoryTokens = 0;
    resetSessionKnowledgeState(this._sessionIdentity?.sessionName ?? this.sessionKey);
    this._hasNonOwnerTurnInThread = markShared;
    this._deliveredPrivateCloudSkillDocsInThread = false;
    this._threadCloudSkillDocsScope = null;
    this._cloudSkillDocsStartupDelivered = false;
    this._deliveredCloudSkillDocsFingerprint = null;
    this._deliveredCloudSkillDocsEpoch = null;
    this._deliveredCloudSkillDocsLastVerifiedAt = null;
    this._deliveredCloudSkillDocsActorKey = null;
    this._deliveredCloudSkillDocsHadNonEmpty = false;
    this._deliveredCloudSkillDocsByActor.clear();
    this._deliveredExternalMcpHintByActor.clear();
    this._threadExternalMcpActorKey = null;
    this._threadExternalMcpInThread = false;
    this._deliveredCloudSkillDocsLegacyFallback = null;
    this._startupMemory = this._startupMemory ? (stripUnauthorizedCloudSkillDocs(this._startupMemory) ?? null) : null;
    this._startupMemory = this._startupMemory ? (stripUnauthorizedExternalMcpExtensions(this._startupMemory) ?? null) : null;
    this._lastInjectedPreferenceContextSignature = null;
    this._lastInjectedSupervisionContractSignature = null;
    this._preferenceContextInjectionAttempt = null;
    this._supervisionContractInjectionAttempt = null;
    this._registeredSystemContractSignatures.clear();
    try {
      this._onCloudSkillDocsStartupCleared?.({
        preserveSharedHistory: false,
        sharedHistory: markShared,
        clearPrivateInThread: true,
        clearThreadScope: true,
        clearResumeIds: true,
      });
    } catch (err) {
      logger.warn({ err, sessionKey: this.sessionKey }, 'onCloudSkillDocsStartupCleared callback failed during thread rotation');
    }
  }

  private async reconcileStartupExternalMcpHintForTurn(
    startupMemory: TransportMemoryRecallArtifact | null,
    rawStartupMemory: TransportMemoryRecallArtifact | null,
    options: { suppressMemoryContext: boolean },
  ): Promise<{
    startupMemory: TransportMemoryRecallArtifact | null;
    expectedBinding: ReturnType<typeof buildExpectedExternalMcpExtensionsBinding>;
    pendingCommit: PendingExternalMcpHintCommit | null;
    serverId: string;
    requiresThreadRotation?: boolean;
    rotateAsShared?: boolean;
  }> {
    const serverId = this._serverId?.trim() || getSharedContextRuntimeCredentials()?.serverId?.trim() || '';
    const turnOrigin = this.getTurnOriginSummary();
    const expectedBinding = buildExpectedExternalMcpExtensionsBinding(turnOrigin);
    const cleaned = startupMemory ? (stripUnauthorizedExternalMcpExtensions(startupMemory) ?? null) : null;
    const actorKey = this.resolveCanonicalCloudSkillActorKey(turnOrigin, serverId);
    const rotateAsShared = this._hasNonOwnerTurnInThread
      || turnOrigin.state === 'participant'
      || turnOrigin.state === 'mixed';
    if (!this.isExternalMcpThreadAudienceAllowed(undefined, { liveOrigin: turnOrigin, liveActorKey: actorKey })) {
      return {
        startupMemory: cleaned,
        expectedBinding,
        pendingCommit: null,
        serverId,
        requiresThreadRotation: true,
        rotateAsShared,
      };
    }
    if (options.suppressMemoryContext || this._pendingThreadRotation || turnOrigin.state === 'mixed') {
      return { startupMemory: cleaned, expectedBinding, pendingCommit: null, serverId };
    }
    const bootstrapCatalog = startupMemory?.externalMcpExtensionsCatalog ?? rawStartupMemory?.externalMcpExtensionsCatalog ?? null;
    const bootstrapBinding = startupMemory?.externalMcpExtensionsBinding ?? rawStartupMemory?.externalMcpExtensionsBinding;
    const decision = await reconcileExternalMcpHintDecision({
      actorKey,
      turnOrigin,
      serverId,
      sessionId: this._skillSessionId ?? this.sessionKey,
      deliveredByActor: this._deliveredExternalMcpHintByActor,
      bootstrapCatalog,
      bootstrapBinding,
      expectedBinding,
      timeoutMs: Math.min(getTransportContextBudgetMs(), EXTERNAL_MCP_HINT_FETCH_TIMEOUT_MS),
    });
    if (decision.action === 'mark_verified' && decision.verifiedState) {
      if (this._deliveredExternalMcpHintByActor.size >= 16 && !this._deliveredExternalMcpHintByActor.has(decision.verifiedState.actorKey)) {
        const oldest = this._deliveredExternalMcpHintByActor.keys().next().value;
        if (oldest !== undefined) this._deliveredExternalMcpHintByActor.delete(oldest);
      }
      this._deliveredExternalMcpHintByActor.set(decision.verifiedState.actorKey, decision.verifiedState.state);
      return { startupMemory: cleaned, expectedBinding, pendingCommit: null, serverId };
    }
    if (decision.action !== 'attach' || !decision.catalog || !decision.renderedText || !decision.pendingCommit) {
      return { startupMemory: cleaned, expectedBinding, pendingCommit: null, serverId };
    }
    if (!cleaned) {
      return {
        startupMemory: composeStartupMemoryArtifact({
          reason: 'startup',
          runtimeFamily: 'transport',
          authoritySource: 'processed_local',
          sourceKind: 'local_processed',
          injectionSurface: 'message-preamble',
          items: [],
          startupBaseText: '',
          injectedText: '',
          managedSkillsOnly: true,
          externalMcpExtensionsCatalog: decision.catalog,
          ...(decision.binding ? { externalMcpExtensionsBinding: decision.binding } : {}),
          ...(decision.replacePrevious ? { externalMcpExtensionsReplacePrevious: true } : {}),
        }),
        expectedBinding,
        pendingCommit: decision.pendingCommit,
        serverId,
      };
    }
    return {
      startupMemory: composeStartupMemoryArtifact({
        ...cleaned,
        externalMcpExtensionsCatalog: decision.catalog,
        ...(decision.binding ? { externalMcpExtensionsBinding: decision.binding } : {}),
        ...(decision.replacePrevious ? { externalMcpExtensionsReplacePrevious: true } : {}),
      }),
      expectedBinding,
      pendingCommit: decision.pendingCommit,
      serverId,
    };
  }

  private async reconcileStartupCloudSkillDocsForTurn(
    startupMemory: TransportMemoryRecallArtifact | null,
    options: { suppressMemoryContext: boolean },
  ): Promise<{
    startupMemory: TransportMemoryRecallArtifact | null;
    expectedCloudSkillDocsBinding: CloudSkillDocsBinding | null | undefined;
    pendingCloudSkillDocsCommit: {
      actorKey: string;
      fingerprint: string | null;
      epoch: string | null;
      verifiedAt: number;
      hadNonEmpty: boolean;
      itemIds?: string[];
      privateInThread?: boolean;
      threadScope?: CloudSkillDocsThreadScope;
    } | null;
    cloudDocsServerId: string;
    requiresThreadRotation?: boolean;
    rotateAsShared?: boolean;
  }> {
    const turnOrigin = this.getTurnOriginSummary();
    const currentServerId = this._serverId?.trim() || getSharedContextRuntimeCredentials()?.serverId?.trim() || '';
    const providerIsolatesHistory = this.providerIsolatesCloudDocsHistory();
    if (this._pendingThreadRotation) {
      return {
        startupMemory: startupMemory ? (stripUnauthorizedCloudSkillDocs(startupMemory) ?? null) : null,
        expectedCloudSkillDocsBinding: buildExpectedCloudSkillDocsBinding(turnOrigin),
        pendingCloudSkillDocsCommit: null,
        cloudDocsServerId: currentServerId,
        requiresThreadRotation: true,
        rotateAsShared: this._hasNonOwnerTurnInThread
          || turnOrigin.state === 'participant'
          || turnOrigin.state === 'mixed'
          || this._threadCloudSkillDocsScope?.visibility === 'shared_common',
      };
    }
    if (turnOrigin.state === 'participant' || turnOrigin.state === 'mixed') {
      if (!this._hasNonOwnerTurnInThread) {
        this._hasNonOwnerTurnInThread = true;
        this.persistCloudSkillDocsState();
      }
      if (!providerIsolatesHistory && this._deliveredPrivateCloudSkillDocsInThread) {
        return {
          startupMemory: startupMemory ? (stripUnauthorizedCloudSkillDocs(startupMemory) ?? null) : null,
          expectedCloudSkillDocsBinding: buildExpectedCloudSkillDocsBinding(turnOrigin),
          pendingCloudSkillDocsCommit: null,
          cloudDocsServerId: currentServerId,
          requiresThreadRotation: true,
        };
      }
    }
    const expectedBinding = buildExpectedCloudSkillDocsBinding(turnOrigin);
    if (options.suppressMemoryContext) {
      return {
        startupMemory: null,
        expectedCloudSkillDocsBinding: expectedBinding,
        pendingCloudSkillDocsCommit: null,
        cloudDocsServerId: currentServerId,
      };
    }

    const currentEpoch = currentServerId ? readCloudSkillDocsCacheEpoch(currentServerId) : undefined;
    const isSharedPersistentThread = !providerIsolatesHistory
      && (this._hasNonOwnerTurnInThread || turnOrigin.state === 'participant' || turnOrigin.state === 'mixed');
    const canonicalActorKey = this.resolveCanonicalCloudSkillActorKey(turnOrigin, currentServerId);
    const actorEntry = canonicalActorKey
      ? (this._deliveredCloudSkillDocsByActor.get(canonicalActorKey)
          ?? ((turnOrigin.state === 'owner' || turnOrigin.state === 'none')
              && this._deliveredCloudSkillDocsByActor.size === 0
              ? (this._deliveredCloudSkillDocsLegacyFallback ?? undefined)
              : undefined))
      : undefined;
    const actorDelivered = Boolean(actorEntry);
    const deliveredEpochForActor = actorEntry?.epoch ?? null;
    const deliveredFpForActor = actorEntry?.fingerprint ?? null;
    const deliveredVerifiedAtForActor = actorEntry?.lastVerifiedAt ?? null;
    const deliveredHadNonEmptyForActor = actorEntry?.hadNonEmpty === true;
    const epochChanged = Boolean(
      actorDelivered
      && currentEpoch !== undefined
      && currentEpoch !== deliveredEpochForActor,
    );
    const ttlExpired = Boolean(
      actorDelivered
      && (deliveredVerifiedAtForActor === null || (Date.now() - deliveredVerifiedAtForActor) >= CLOUD_SKILL_DOCS_CACHE_TTL_MS),
    );
    const needsCloudSkillDocs = !actorDelivered || epochChanged || ttlExpired || actorEntry?.needsReplacement === true;
    const existingBinding = startupMemory?.cloudSkillDocsBinding;
    const bootstrapSharedSafe = !isSharedPersistentThread
      || startupMemory?.cloudSkillDocsIndex?.visibility === 'shared_common';
    if (
      startupMemory?.cloudSkillDocsIndex
      && this.shouldRotateThreadForCloudSkillDocs({
        providerIsolatesHistory,
        isSharedPersistentThread,
        nextIndex: startupMemory.cloudSkillDocsIndex,
        unverifiedAfterChange: false,
      })
    ) {
      return {
        startupMemory: startupMemory ? (stripUnauthorizedCloudSkillDocs(startupMemory) ?? null) : null,
        expectedCloudSkillDocsBinding: expectedBinding,
        pendingCloudSkillDocsCommit: null,
        cloudDocsServerId: currentServerId,
        requiresThreadRotation: true,
        rotateAsShared: isSharedPersistentThread
          || this._threadCloudSkillDocsScope?.visibility === 'shared_common'
          || startupMemory.cloudSkillDocsIndex.visibility === 'shared_common',
      };
    }
    const bindingMatches = !actorDelivered && bootstrapSharedSafe && Boolean(
      startupMemory?.cloudSkillDocsIndex
      && expectedBinding
      && existingBinding
      && existingBinding.actorKind === expectedBinding.actorKind
      && existingBinding.authorityDigest === expectedBinding.authorityDigest
      && (currentEpoch === undefined || existingBinding.epoch === undefined || existingBinding.epoch === currentEpoch),
    );

    if (bindingMatches && canonicalActorKey) {
      const bootIndex = startupMemory!.cloudSkillDocsIndex!;
      const bootIsEmpty = bootIndex.docs.length === 0 && bootIndex.foldedFolders.length === 0;
      const bootText = bootIsEmpty ? '' : buildStartupCloudSkillDocsText(bootIndex);
      const bootScopeIds = collectCloudSkillDocScopeItemIds(bootIndex);
      const bootThreadScope: CloudSkillDocsThreadScope = {
        ...(bootIndex.visibility ? { visibility: bootIndex.visibility } : {}),
        ...(bootIndex.audienceDigest ? { audienceDigest: bootIndex.audienceDigest } : {}),
        itemIds: bootScopeIds.length === 0
          ? [...(this._threadCloudSkillDocsScope?.itemIds ?? [])]
          : [...new Set([...(this._threadCloudSkillDocsScope?.itemIds ?? []), ...bootScopeIds])].sort(),
      };
      return {
        startupMemory,
        expectedCloudSkillDocsBinding: expectedBinding,
        pendingCloudSkillDocsCommit: {
          actorKey: canonicalActorKey,
          fingerprint: computeCloudSkillDocsFingerprint(canonicalActorKey, bootText, bootIsEmpty),
          epoch: existingBinding?.epoch ?? currentEpoch ?? null,
          verifiedAt: Date.now(),
          hadNonEmpty: !bootIsEmpty,
          itemIds: bootScopeIds,
          privateInThread: !bootIsEmpty && bootIndex.visibility === 'actor_private',
          threadScope: bootThreadScope,
        },
        cloudDocsServerId: currentServerId,
      };
    }

    let baseArtifact: TransportMemoryRecallArtifact | null = startupMemory;
    if (startupMemory && (startupMemory.cloudSkillDocsIndex || startupMemory.cloudSkillDocsBinding || startupMemory.cloudSkillDocsReplacePrevious)) {
      baseArtifact = stripUnauthorizedCloudSkillDocs(startupMemory) ?? null;
      // If cached _startupMemory carried a stale epoch or already-delivered cloud docs, retire it so later turns do not reuse it.
      if (this._startupMemory === startupMemory) {
        this._startupMemory = baseArtifact;
      }
    }

    if (
      turnOrigin.state === 'mixed'
      && this.shouldRotateThreadForCloudSkillDocs({
        providerIsolatesHistory,
        isSharedPersistentThread: true,
        nextIndex: null,
        unverifiedAfterChange: true,
      })
    ) {
      return {
        startupMemory: baseArtifact,
        expectedCloudSkillDocsBinding: expectedBinding,
        pendingCloudSkillDocsCommit: null,
        cloudDocsServerId: currentServerId,
        requiresThreadRotation: true,
        rotateAsShared: true,
      };
    }

    if (expectedBinding === null || !canonicalActorKey || !needsCloudSkillDocs) {
      return {
        startupMemory: baseArtifact,
        expectedCloudSkillDocsBinding: !needsCloudSkillDocs ? null : expectedBinding,
        pendingCloudSkillDocsCommit: null,
        cloudDocsServerId: currentServerId,
      };
    }

    const fresh = await fetchTurnScopedCloudSkillDocs({
      sessionId: this._skillSessionId ?? this.sessionKey,
      turnOrigin,
      actorHistoryIsolated: providerIsolatesHistory,
      contextNamespace: this._contextNamespace,
      forceRefresh: actorEntry?.needsReplacement === true || (isSharedPersistentThread && !actorDelivered),
      timeoutMs: Math.min(getTransportContextBudgetMs(), BOOTSTRAP_BACKEND_FETCH_TIMEOUT_MS),
    });
    if (!fresh.index) {
      if (this.shouldRotateThreadForCloudSkillDocs({
        providerIsolatesHistory,
        isSharedPersistentThread,
        nextIndex: null,
        unverifiedAfterChange: needsCloudSkillDocs,
      })) {
        return {
          startupMemory: baseArtifact,
          expectedCloudSkillDocsBinding: expectedBinding,
          pendingCloudSkillDocsCommit: null,
          cloudDocsServerId: currentServerId,
          requiresThreadRotation: true,
          rotateAsShared: isSharedPersistentThread
            || this._threadCloudSkillDocsScope?.visibility === 'shared_common',
        };
      }
      return {
        startupMemory: baseArtifact,
        expectedCloudSkillDocsBinding: actorDelivered ? null : expectedBinding,
        pendingCloudSkillDocsCommit: null,
        cloudDocsServerId: currentServerId,
      };
    }

    const effectiveIndex = isSharedPersistentThread && fresh.index.visibility !== 'shared_common'
      ? {
          docs: [],
          foldedFolders: [],
          totalMatched: 0,
          truncated: false,
          visibility: 'shared_common' as const,
          audienceDigest: 'fail_closed',
        }
      : fresh.index;
    if (this.shouldRotateThreadForCloudSkillDocs({
      providerIsolatesHistory,
      isSharedPersistentThread,
      nextIndex: effectiveIndex,
      unverifiedAfterChange: false,
    })) {
      return {
        startupMemory: baseArtifact,
        expectedCloudSkillDocsBinding: expectedBinding,
        pendingCloudSkillDocsCommit: null,
        cloudDocsServerId: currentServerId,
        requiresThreadRotation: true,
        rotateAsShared: isSharedPersistentThread
          || this._threadCloudSkillDocsScope?.visibility === 'shared_common'
          || effectiveIndex.visibility === 'shared_common',
      };
    }

    const verifiedAt = Date.now();
    const isRawEmpty = effectiveIndex.docs.length === 0 && effectiveIndex.foldedFolders.length === 0;
    const baseCatalogText = isRawEmpty ? '' : buildStartupCloudSkillDocsText(effectiveIndex);
    const freshFingerprint = computeCloudSkillDocsFingerprint(canonicalActorKey, baseCatalogText, isRawEmpty);
    const nextEpoch = fresh.binding?.epoch ?? currentEpoch ?? null;
    const freshScopeIds = collectCloudSkillDocScopeItemIds(effectiveIndex);
    const nextThreadScope: CloudSkillDocsThreadScope = {
      ...(effectiveIndex.visibility ? { visibility: effectiveIndex.visibility } : {}),
      ...(effectiveIndex.audienceDigest ? { audienceDigest: effectiveIndex.audienceDigest } : {}),
      itemIds: freshScopeIds.length === 0
        ? [...(this._threadCloudSkillDocsScope?.itemIds ?? [])]
        : [...new Set([...(this._threadCloudSkillDocsScope?.itemIds ?? []), ...freshScopeIds])].sort(),
    };

    if (
      (actorDelivered && freshFingerprint === deliveredFpForActor)
      || (!actorDelivered && isRawEmpty)
    ) {
      const keptHadNonEmpty = isRawEmpty ? false : deliveredHadNonEmptyForActor;
      this._cloudSkillDocsStartupDelivered = true;
      this._deliveredCloudSkillDocsEpoch = nextEpoch;
      this._deliveredCloudSkillDocsFingerprint = freshFingerprint;
      this._deliveredCloudSkillDocsLastVerifiedAt = verifiedAt;
      this._deliveredCloudSkillDocsActorKey = canonicalActorKey;
      this._deliveredCloudSkillDocsHadNonEmpty = keptHadNonEmpty;
      this._deliveredCloudSkillDocsLegacyFallback = null;
      this._threadCloudSkillDocsScope = nextThreadScope;
      if (this._deliveredCloudSkillDocsByActor.size >= 16 && !this._deliveredCloudSkillDocsByActor.has(canonicalActorKey)) {
        const oldest = this._deliveredCloudSkillDocsByActor.keys().next().value;
        if (oldest !== undefined) this._deliveredCloudSkillDocsByActor.delete(oldest);
      }
      this._deliveredCloudSkillDocsByActor.set(canonicalActorKey, {
        fingerprint: freshFingerprint,
        epoch: nextEpoch,
        lastVerifiedAt: verifiedAt,
        hadNonEmpty: keptHadNonEmpty,
        itemIds: freshScopeIds,
      });
      this.persistCloudSkillDocsState();
      return {
        startupMemory: baseArtifact,
        expectedCloudSkillDocsBinding: null,
        pendingCloudSkillDocsCommit: null,
        cloudDocsServerId: currentServerId,
      };
    }

    const replacePrevious = actorDelivered && deliveredHadNonEmptyForActor;
    const freshText = buildStartupCloudSkillDocsText(effectiveIndex, { replacePrevious });
    const pendingCommit = {
      actorKey: canonicalActorKey,
      fingerprint: freshFingerprint,
      epoch: nextEpoch,
      verifiedAt,
      hadNonEmpty: !isRawEmpty,
      itemIds: freshScopeIds,
      privateInThread: !isRawEmpty && effectiveIndex.visibility === 'actor_private',
      threadScope: nextThreadScope,
    };

    if (!baseArtifact) {
      return {
        startupMemory: {
          reason: 'startup',
          runtimeFamily: 'transport',
          authoritySource: 'processed_local',
          sourceKind: 'local_processed',
          injectionSurface: 'message-preamble',
          items: [],
          startupBaseText: '',
          injectedText: freshText,
          managedSkillsOnly: true,
          cloudSkillDocsIndex: effectiveIndex,
          ...(replacePrevious ? { cloudSkillDocsReplacePrevious: true } : {}),
          ...(fresh.binding ? { cloudSkillDocsBinding: fresh.binding } : {}),
        },
        expectedCloudSkillDocsBinding: expectedBinding,
        pendingCloudSkillDocsCommit: pendingCommit,
        cloudDocsServerId: currentServerId,
      };
    }

    return {
      startupMemory: composeStartupMemoryArtifact({
        ...baseArtifact,
        cloudSkillDocsIndex: effectiveIndex,
        ...(replacePrevious ? { cloudSkillDocsReplacePrevious: true } : {}),
        ...(fresh.binding ? { cloudSkillDocsBinding: fresh.binding } : {}),
      }),
      expectedCloudSkillDocsBinding: expectedBinding,
      pendingCloudSkillDocsCommit: pendingCommit,
      cloudDocsServerId: currentServerId,
    };
  }

  private applyContextBootstrap(
    bootstrap: Partial<TransportContextBootstrap> & {
      namespace?: ContextNamespace;
      diagnostics?: string[];
      authoredContextLanguage?: string;
      authoredContextFilePath?: string;
    },
  ): void {
    this._contextBootstrapGeneration += 1;
    this._contextNamespace = bootstrap.namespace;
    this._contextNamespaceDiagnostics = [...(bootstrap.diagnostics ?? [])];
    this._contextRemoteProcessedFreshness = bootstrap.remoteProcessedFreshness;
    this._contextLocalProcessedFreshness = bootstrap.localProcessedFreshness;
    this._contextRetryExhausted = !!bootstrap.retryExhausted;
    this._contextSharedPolicyOverride = bootstrap.sharedPolicyOverride;
    this._contextAuthoredContextLanguage = bootstrap.authoredContextLanguage;
    this._contextAuthoredContextFilePath = bootstrap.authoredContextFilePath;
    if (!this._startupMemoryInjected) {
      let nextStartup = bootstrap.startupMemory ?? null;
      if (nextStartup && this._cloudSkillDocsStartupDelivered) {
        nextStartup = stripUnauthorizedCloudSkillDocs(nextStartup) ?? null;
      }
      if (nextStartup && this._managedSkillsStartupDelivered && isSkillsOnlyStartupArtifact(nextStartup)) {
        const hasUndeliveredCloudDocs = !this._cloudSkillDocsStartupDelivered && hasCloudSkillDocsInStartupArtifact(nextStartup);
        nextStartup = hasUndeliveredCloudDocs ? nextStartup : null;
      }
      this._startupMemory = nextStartup;
    }
    this._onSessionInfoChange?.({
      contextNamespace: this._contextNamespace,
      contextNamespaceDiagnostics: [...this._contextNamespaceDiagnostics],
      contextRemoteProcessedFreshness: this._contextRemoteProcessedFreshness,
      contextLocalProcessedFreshness: this._contextLocalProcessedFreshness,
      contextRetryExhausted: this._contextRetryExhausted,
      contextSharedPolicyOverride: this._contextSharedPolicyOverride,
    });
  }

  private async buildTransportMessageRecallResultWithinBudget(
    message: string,
    authoritySource: ContextAuthorityDecision['authoritySource'],
    excludedSummaryFingerprints: ReadonlySet<string> = new Set(),
  ): Promise<{
    artifact: TransportMemoryRecallArtifact | null;
    statusPayload?: Omit<MemoryContextTimelinePayload, 'relatedToEventId'>;
    summaryReservation?: SummarySyncReservation;
  }> {
    const timeoutMs = getTransportContextBudgetMs();
    let cancelled = false;
    const trimmed = message.trim();
    const query = trimmed.slice(0, 200);
    const recallPromise = this.buildTransportMessageRecallResult(
      message,
      authoritySource,
      excludedSummaryFingerprints,
      { isCancelled: () => cancelled },
    );
    try {
      const outcome = await withTimeoutOutcome(recallPromise, timeoutMs);
      if (!outcome.timedOut) return outcome.value;
      cancelled = true;
      incrementCounter('transport.context.memory_recall_timeout', { provider: this.provider.id });
      logger.warn({
        sessionKey: this.sessionKey,
        provider: this.provider.id,
        timeoutMs,
      }, 'transport message recall timed out; dispatching without recall');
      return {
        artifact: null,
        statusPayload: buildMemoryContextStatusPayload(query, 'failed', 'message', {
          runtimeFamily: 'transport',
          authoritySource,
          sourceKind: 'local_processed',
        }),
      };
    } catch (err) {
      cancelled = true;
      incrementCounter('transport.context.memory_recall_failed', { provider: this.provider.id });
      logger.warn({ err, sessionKey: this.sessionKey }, 'transport message recall failed before status payload; continuing without recall');
      return {
        artifact: null,
        statusPayload: buildMemoryContextStatusPayload(query, 'failed', 'message', {
          runtimeFamily: 'transport',
          authoritySource,
          sourceKind: 'local_processed',
        }),
      };
    }
  }

  private async buildTransportMessageRecallResult(
    message: string,
    authoritySource: ContextAuthorityDecision['authoritySource'],
    excludedSummaryFingerprints: ReadonlySet<string> = new Set(),
    options?: { isCancelled?: () => boolean },
  ): Promise<{
    artifact: TransportMemoryRecallArtifact | null;
    statusPayload?: Omit<MemoryContextTimelinePayload, 'relatedToEventId'>;
    summaryReservation?: SummarySyncReservation;
  }> {
    const trimmed = message.trim();
    const query = trimmed.slice(0, 200);
    if (!trimmed) {
      logger.debug({ sessionKey: this.sessionKey }, 'transport message recall skipped: empty message');
      return { artifact: null };
    }
    if (isSlashControlCommandText(trimmed)) {
      logger.debug({ sessionKey: this.sessionKey }, 'transport message recall skipped: control message');
      return {
        artifact: null,
        statusPayload: buildMemoryContextStatusPayload(query, 'skipped_control_message', 'message', {
          runtimeFamily: 'transport',
          authoritySource,
          sourceKind: 'local_processed',
        }),
      };
    }
    if (!isMemoryDaemonEnabled()) {
      logger.debug({ sessionKey: this.sessionKey }, 'transport message recall skipped: daemon memory disabled');
      return { artifact: null };
    }
    if (this._contextNamespace && !(await isMemoryInjectionEnabled(this._contextNamespace).catch(() => true))) {
      return { artifact: null };
    }
    let semanticSkipReason: 'skipped_short_prompt' | 'skipped_template_prompt' | 'skipped_control_message' | undefined;
    if (trimmed.length < 10) semanticSkipReason = 'skipped_short_prompt';
    else if (isTemplatePrompt(trimmed)) semanticSkipReason = 'skipped_template_prompt';
    else if (isImperativeCommand(trimmed)) semanticSkipReason = 'skipped_control_message';
    let summaryReservation: SummarySyncReservation | undefined;
    try {
      // Broaden candidate pool — the cap rule trims to 3 (up to 5 if all
      // results are strong). See shared/memory-scoring.ts.
      const recallQuery = {
        query,
        namespace: this._contextNamespace,
        currentEnterpriseId: this._contextNamespace?.enterpriseId,
        repo: this._contextNamespace?.projectId ?? this.resolveAuthoredContextRepository(),
        limit: 10,
      };
      // Front-of-turn recall runs in the context-store worker (bounded L3 RPC),
      // off the daemon main thread. Falls back to the in-process path when the
      // worker is not warm / unavailable so recall never blocks the turn.
      const [result, summaryCandidates] = await Promise.all([
        semanticSkipReason
          ? Promise.resolve({ items: [] })
          : searchLocalMemorySemanticFrontOfTurn(recallQuery),
        collectRecentSummarySyncCandidates(this._contextNamespace, {
          currentSessionName: this.sessionKey,
        }),
      ]);
      if (options?.isCancelled?.()) {
        logger.debug({ sessionKey: this.sessionKey, query }, 'transport message recall result ignored after timeout');
        return { artifact: null };
      }
      summaryReservation = reserveUnsyncedSummaryFingerprints(
        this.sessionKey,
        summaryCandidates
          .filter((candidate) => !excludedSummaryFingerprints.has(candidate.fingerprint))
          .map((candidate) => candidate.fingerprint),
      );
      const reservedSummaryFingerprints = new Set(summaryReservation?.fingerprints ?? []);
      const summaryItems = summaryCandidates
        .filter((candidate) => reservedSummaryFingerprints.has(candidate.fingerprint))
        .map((candidate) => candidate.item);
      const summaryContentFingerprints = new Set(
        summaryItems.map((item) => fingerprintRecentSummary(item.summary)),
      );
      // 1) Template-origin legacy summaries never surface through recall.
      // Guard the worker/degrade path: a degraded/unavailable context-store
      // worker can yield a nullish result — recall must never throw and abort the
      // turn (211: "Cannot read properties of undefined (reading 'items')").
      const processed = (result?.items ?? [])
        .filter((item): item is MemorySearchResultItem => item.type === 'processed')
        .filter((item) => !isTemplateOriginSummary(item.summary));
      // 2) Per-session dedup: skip items injected in this session's last
      //    10 turns. Cleared on session.clear.
      const procIds = processed.map((item) => item.id);
      const keepIds = new Set(filterRecentlyInjected(this.sessionKey, procIds));
      const deduped = processed.filter((item) => (
        keepIds.has(item.id)
        && !summaryContentFingerprints.has(fingerprintRecentSummary(item.summary))
      ));
      const dedupedCount = Math.max(0, processed.length - deduped.length);
      // 3) Cap rule: floor 0.5, top 3, extend to 5 iff all >= 0.6.
      const scored = deduped.map((item) => ({ item, score: item.relevanceScore ?? 0 }));
      const finalScored = applyRecallCapRule(scored, {
        minFloor: getContextModelConfig().memoryRecallMinScore,
      });
      const items = finalScored.map((s) => toTransportMemoryRecallItem(s.item));
      if (items.length === 0 && summaryItems.length === 0) {
        logger.debug({ sessionKey: this.sessionKey, query }, 'transport message recall skipped: no processed matches');
        return {
          artifact: null,
          statusPayload: semanticSkipReason
            ? buildMemoryContextStatusPayload(query, semanticSkipReason, 'message', {
                runtimeFamily: 'transport',
                authoritySource,
                sourceKind: 'local_processed',
              })
            : deduped.length === 0 && processed.length > 0
            ? buildMemoryContextStatusPayload(query, 'deduped_recently', 'message', {
                runtimeFamily: 'transport',
                authoritySource,
                sourceKind: 'local_processed',
                matchedCount: processed.length,
                dedupedCount,
              })
            : buildMemoryContextStatusPayload(query, 'no_matches', 'message', {
                runtimeFamily: 'transport',
                authoritySource,
                sourceKind: 'local_processed',
                matchedCount: processed.length,
              }),
        };
      }
      if (options?.isCancelled?.()) {
        rollbackSummarySyncReservation(summaryReservation);
        logger.debug({ sessionKey: this.sessionKey, query }, 'transport message recall injection ignored after timeout');
        return { artifact: null };
      }
      // 4) Record injection into the per-session ring buffer.
      recordRecentInjection(this.sessionKey, items.map((it) => it.id));
      const supportClass = this.provider.capabilities.contextSupport ?? 'full-normalized-context-injection';
      const injectionSurface = supportClass === 'full-normalized-context-injection'
        ? 'normalized-payload'
        : 'degraded-message-side';
      const combinedItems = [...summaryItems, ...items];
      const sections: string[] = [];
      if (summaryItems.length > 0) sections.push(buildStartupProjectMemoryText(attachMemoryShortRefs(summaryItems)));
      if (items.length > 0) sections.push(buildRelatedPastWorkText(attachMemoryShortRefs(items)));
      const injectedText = sections.join('\n\n');
      const sourceKind = resolveSummarySyncSourceKind(combinedItems);
      const payload = buildMemoryContextTimelinePayload(query, combinedItems, 'message', {
        runtimeFamily: 'transport',
        injectionSurface,
        authoritySource,
        sourceKind,
        injectedText,
      });
      if (!payload?.injectedText) {
        rollbackSummarySyncReservation(summaryReservation);
        return { artifact: null };
      }
      return {
        artifact: {
          reason: 'message',
          runtimeFamily: 'transport',
          authoritySource,
          sourceKind,
          injectionSurface,
          query,
          items: combinedItems,
          injectedText,
        },
        summaryReservation,
      };
    } catch (err) {
      rollbackSummarySyncReservation(summaryReservation);
      logger.warn({ err, sessionKey: this.sessionKey }, 'transport message recall failed; continuing without recall');
      return {
        artifact: null,
        statusPayload: buildMemoryContextStatusPayload(query, 'failed', 'message', {
          runtimeFamily: 'transport',
          authoritySource,
          sourceKind: 'local_processed',
        }),
      };
    }
  }

  private emitStartupMemoryContext(
    startupMemory: TransportMemoryRecallArtifact | null,
    preferenceItems: MemoryContextTimelinePreferenceItem[] = [],
  ): void {
    if (this._startupMemoryTimelineEmitted || !startupMemory || startupMemory.items.length === 0) return;
    const payload = buildMemoryContextTimelinePayload(undefined, startupMemory.items, 'startup', {
      runtimeFamily: 'transport',
      injectionSurface: startupMemory.injectionSurface,
      injectedText: startupMemory.injectedText,
      authoritySource: startupMemory.authoritySource,
      sourceKind: startupMemory.sourceKind,
      preferenceItems,
    });
    if (!payload) return;
    timelineEmitter.emit(this.sessionKey, 'memory.context', payload, { source: 'daemon', confidence: 'high' });
    this._startupMemoryTimelineEmitted = true;
  }

  private emitMemoryContextEvent(
    memoryRecall: TransportMemoryRecallArtifact,
    clientMessageId?: string,
  ): void {
    const payload = buildMemoryContextTimelinePayload(memoryRecall.query, memoryRecall.items, memoryRecall.reason, {
      runtimeFamily: 'transport',
      injectionSurface: memoryRecall.injectionSurface,
      injectedText: memoryRecall.injectedText,
      authoritySource: memoryRecall.authoritySource,
      sourceKind: memoryRecall.sourceKind,
    });
    if (!payload) return;
    timelineEmitter.emit(
      this.sessionKey,
      'memory.context',
      {
        ...payload,
        ...(clientMessageId ? { relatedToEventId: `transport-user:${clientMessageId}` } : {}),
      },
      { source: 'daemon', confidence: 'high' },
    );
  }

  private emitMemoryContextStatusEvent(
    payload: Omit<MemoryContextTimelinePayload, 'relatedToEventId'>,
    clientMessageId?: string,
  ): void {
    timelineEmitter.emit(
      this.sessionKey,
      'memory.context',
      {
        ...payload,
        ...(clientMessageId ? { relatedToEventId: `transport-user:${clientMessageId}` } : {}),
      },
      { source: 'daemon', confidence: 'high' },
    );
  }

  async respondApproval(requestId: string, approved: boolean): Promise<void> {
    if (!this._providerSessionId) {
      throw new Error('TransportSessionRuntime not initialized — call initialize() first');
    }
    if (!this.provider.respondApproval) {
      throw new Error(`Provider ${this.provider.id} does not support approval responses`);
    }
    await this.provider.respondApproval(this._providerSessionId, requestId, approved);
  }
}

function toTransportMemoryRecallItem(item: MemorySearchResultItem): TransportMemoryRecallItem {
  return {
    id: item.id,
    type: item.type,
    projectId: item.projectId,
    ...(item.sourceSessionName?.trim() ? { sourceSessionName: item.sourceSessionName.trim() } : {}),
    scope: item.scope,
    ...(item.enterpriseId ? { enterpriseId: item.enterpriseId } : {}),
    ...(item.workspaceId ? { workspaceId: item.workspaceId } : {}),
    ...(item.userId ? { userId: item.userId } : {}),
    summary: item.summary,
    ...(item.projectionClass ? { projectionClass: item.projectionClass } : {}),
    ...(typeof item.hitCount === 'number' ? { hitCount: item.hitCount } : {}),
    ...(typeof item.lastUsedAt === 'number' ? { lastUsedAt: item.lastUsedAt } : {}),
    ...(item.status ? { status: item.status } : {}),
    ...(typeof item.relevanceScore === 'number' ? { relevanceScore: item.relevanceScore } : {}),
    createdAt: item.createdAt,
    ...(typeof item.updatedAt === 'number' ? { updatedAt: item.updatedAt } : {}),
  };
}

function extractDelimitedBlocks(
  text: string,
  startMarker: string,
  endMarker: string,
): { blocks: string[]; withoutBlocks: string } {
  const blocks: string[] = [];
  const retained: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf(startMarker, cursor);
    if (start < 0) {
      retained.push(text.slice(cursor));
      break;
    }
    const end = text.indexOf(endMarker, start + startMarker.length);
    if (end < 0) {
      retained.push(text.slice(cursor));
      break;
    }
    retained.push(text.slice(cursor, start));
    const blockEnd = end + endMarker.length;
    blocks.push(text.slice(start, blockEnd).trim());
    cursor = blockEnd;
  }
  return {
    blocks,
    withoutBlocks: retained.join('').replace(/\n{3,}/g, '\n\n').trim(),
  };
}

function extractPreferenceContextBlocks(text: string): { blocks: string[]; withoutBlocks: string } {
  return extractDelimitedBlocks(text, PREFERENCE_CONTEXT_START, PREFERENCE_CONTEXT_END);
}

function extractPreferenceContextTimelineItems(text: string | undefined): MemoryContextTimelinePreferenceItem[] {
  const blocks = extractPreferenceContextBlocks(text ?? '').blocks;
  const items: MemoryContextTimelinePreferenceItem[] = [];
  const seen = new Set<string>();
  for (const block of blocks) {
    const body = block
      .replace(PREFERENCE_CONTEXT_START, '')
      .replace(PREFERENCE_CONTEXT_END, '')
      .trim();
    for (const line of body.split(/\r?\n/)) {
      const match = line.trim().match(/^-\s+(.+)$/);
      if (!match) continue;
      const text = match[1].trim();
      const key = text.replace(/\s+/g, ' ').toLowerCase();
      if (!text || seen.has(key)) continue;
      seen.add(key);
      items.push({ id: `preference-${items.length + 1}`, text });
    }
  }
  return items;
}

function normalizePreferenceContextSignature(blocks: readonly string[]): string {
  return normalizeStableContextSignature(blocks);
}

function normalizeStableContextSignature(blocks: readonly string[]): string {
  return blocks.map((block) => block.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
}

function isTransportCompactionCompletion(message: AgentMessage): boolean {
  const metadata = message.metadata;
  const command = typeof metadata === 'object' && metadata !== null
    ? (metadata as Record<string, unknown>)[SESSION_CONTROL_METADATA_COMMAND_FIELD]
    : undefined;
  const event = typeof metadata === 'object' && metadata !== null
    ? (metadata as Record<string, unknown>).event
    : undefined;
  // Slash-command adapters such as Qoder/Kimi can only annotate their normal
  // assistant completion. The daemon-authored command metadata is sufficient
  // proof even when the provider cannot emit a synthetic system message.
  if (command === 'compact') return true;
  return message.kind === 'system'
    && message.role === 'system'
    && (event === 'thread/compacted' || event === 'session.history.compact');
}
