import type { SessionIncognitoConfig } from '../../shared/session-incognito-types.js';
/**
 * TransportProvider — second-layer abstraction between IM.codes and external agent services.
 *
 * Each provider (OpenClaw, MiniMax, CC SDK, etc.) implements the TransportProvider interface.
 * The connection mode determines how the daemon manages sessions and message history.
 *
 * Three connection modes:
 *   - persistent  (OpenClaw):        Long-lived WS, provider owns sessions.
 *   - per-request (MiniMax/DeepSeek): HTTP per request, daemon self-manages history.
 *   - local-sdk   (CC SDK/Codex SDK): Local SDK calls, shared session ownership.
 */

import type { AgentMessage, MessageDelta, ToolCallEvent } from '../../shared/agent-message.js';
import type { NativeAgentAdmissionMode, NativeAgentFence, NativeCollaborationGate } from '../../shared/native-collaboration-policy.js';

/** Must the IM.codes session behind this provider session run with native agent tools withheld? */
export type NativeAgentFenceResolver = (providerSessionId: string, sessionName?: string) => boolean;
import type { TransportEffortLevel } from '../../shared/effort-levels.js';
import type { SessionContextBootstrapState } from '../../shared/session-context-bootstrap.js';
import type { ProviderLimitSignal } from '../../shared/delegation-availability.js';
import type { ProviderQuotaMeta } from '../../shared/provider-quota.js';
import type { TransportAttachment } from '../../shared/transport-attachments.js';
import type { LocalAuthContext } from './local-auth-context.js';
import type { MemoryMcpProviderStatusView } from '../../shared/memory-ws.js';
import type { DshLlmConfig } from '../../shared/deepseek-harness.js';
import type { HermesPresetConfig, HermesPresetRouteSnapshot } from '../../shared/hermes-agent.js';
import type { PiLlmConfig } from '../../shared/pi-agent.js';
import type { KimiLlmConfig, OpencodePresetConfig } from '../../shared/cc-presets.js';
import type {
  AgentDelegationActiveNotificationMode,
  AgentDelegationNotificationResult,
} from '../../shared/agent-delegation.js';
import type {
  ProviderContextPayload,
  ProviderSupportClass,
  SharedScopePolicyOverride,
} from '../../shared/context-types.js';
import type { CrossVendorHandoffPack } from '../../shared/cross-vendor-handoff.js';
import {
  SDK_TURN_LOST_RECOVERY_REASON as SHARED_SDK_TURN_LOST_RECOVERY_REASON,
  isSdkTurnLostRecoveryPhase as isSharedSdkTurnLostRecoveryPhase,
  sanitizeSdkTurnLostRecoveryMetadata as sanitizeSharedSdkTurnLostRecoveryMetadata,
  type SdkTurnLostClassifier as SharedSdkTurnLostClassifier,
  type SdkTurnLostRecoveryMetadata as SharedSdkTurnLostRecoveryMetadata,
  type SdkTurnLostRecoveryPhase as SharedSdkTurnLostRecoveryPhase,
  type SdkTurnLostReplayDecision as SharedSdkTurnLostReplayDecision,
  type ActivityGeneration,
  type ProviderActiveWorkSnapshot,
} from '../../shared/session-activity-types.js';

// Re-export shared types used by consumers of this module so they can import from one place.
export type { AgentMessage, MessageDelta, ToolCallEvent };

// ── String constants ────────────────────────────────────────────────────────

/** All valid connection mode values — import instead of hardcoding the string. */
export const CONNECTION_MODES = {
  PERSISTENT:  'persistent',
  PER_REQUEST: 'per-request',
  LOCAL_SDK:   'local-sdk',
} as const;

/** All valid session ownership values — import instead of hardcoding the string. */
export const SESSION_OWNERSHIP = {
  PROVIDER: 'provider',
  LOCAL:    'local',
  SHARED:   'shared',
} as const;

/**
 * Common provider error codes. Import instead of hardcoding.
 *
 * Defined in `shared/` so shared supervision code can classify provider
 * failures without depending on the agent layer; re-exported here so every
 * existing importer keeps working unchanged.
 */
import { PROVIDER_ERROR_CODES } from '../../shared/provider-error-codes.js';
export { PROVIDER_ERROR_CODES, type ProviderErrorCode } from '../../shared/provider-error-codes.js';

/** Why the runtime asked a provider to stop its active turn. */
export const PROVIDER_CANCEL_ORIGINS = {
  USER: 'user',
  EXTERNAL_COMPLETION: 'external_completion',
  STALE_WATCHDOG: 'stale_watchdog',
} as const;

/** Why text is being admitted to an already-active provider turn. */
export const PROVIDER_ACTIVE_TURN_DELIVERY_KINDS = {
  DELEGATION_REPLY: 'delegation_reply',
  QUEUED_MESSAGE: 'queued_message',
  /** Direct node-to-node MCP append; never entered the ordinary pending FIFO. */
  MCP_MESSAGE: 'mcp_message',
} as const;

// ── Derived types ───────────────────────────────────────────────────────────

/** Connection mode determines how the transport manages the agent lifecycle. */
export type ConnectionMode = typeof CONNECTION_MODES[keyof typeof CONNECTION_MODES];

/** Who owns the session state and is responsible for history management. */
export type SessionOwnership = typeof SESSION_OWNERSHIP[keyof typeof SESSION_OWNERSHIP];

/** Error code from a provider operation. */
export type ProviderCancelOrigin = typeof PROVIDER_CANCEL_ORIGINS[keyof typeof PROVIDER_CANCEL_ORIGINS];
export type ProviderActiveTurnDeliveryKind =
  typeof PROVIDER_ACTIVE_TURN_DELIVERY_KINDS[keyof typeof PROVIDER_ACTIVE_TURN_DELIVERY_KINDS];

export interface ProviderCancelOptions {
  origin: ProviderCancelOrigin;
  /** Bounded machine-readable reason owned by the runtime, never raw provider output. */
  reason?: string;
}

/** Machine-readable recovery reason for Codex SDK app-server lost foreground turns. */
export const SDK_TURN_LOST_REASON = SHARED_SDK_TURN_LOST_RECOVERY_REASON;
export const SDK_TURN_LOST_RECOVERY_REASON = SDK_TURN_LOST_REASON;

/** Agent status used for privacy-safe lost-turn recovery timeline phases. */
export const SDK_TURN_LOST_RECOVERY_STATUS = 'sdk_turn_lost_recovery' as const;

export const SDK_TURN_LOST_RECOVERY_PHASES = {
  DETECTED: 'detected',
  RECOVERING: 'recovering',
  RECOVERED: 'recovered',
  FAILED: 'failed',
} as const;

export const SDK_TURN_LOST_RECOVERY_CLASSIFIERS = {
  IDLE_MISSING_TURN: 'idle_missing_turn',
  NOT_LOADED_WITH_ACTIVE_LEASE: 'not_loaded_with_active_lease',
  START_GRACE_EXPIRED_NO_CURRENT_TURN: 'start_grace_expired_no_current_turn',
} as const;

export const SDK_TURN_LOST_REPLAY_DECISIONS = {
  PENDING: 'pending',
  SAFE_REPLAY: 'safe_replay',
  UNSAFE_SIDE_EFFECT: 'unsafe_side_effect',
  UNSAFE_TERMINAL: 'unsafe_terminal',
  UNSAFE_AMBIGUOUS: 'unsafe_ambiguous',
  BUDGET_EXHAUSTED: 'budget_exhausted',
  FAILED: 'failed',
  NOT_APPLICABLE: 'not_applicable',
} as const;

export type SdkTurnLostRecoveryReason = typeof SDK_TURN_LOST_RECOVERY_REASON;
export type SdkTurnLostRecoveryPhase = SharedSdkTurnLostRecoveryPhase;
export type SdkTurnLostRecoveryClassifier =
  typeof SDK_TURN_LOST_RECOVERY_CLASSIFIERS[keyof typeof SDK_TURN_LOST_RECOVERY_CLASSIFIERS];
export type SdkTurnLostClassifier = SharedSdkTurnLostClassifier;
export type SdkTurnLostReplayDecision = SharedSdkTurnLostReplayDecision;
export type SdkTurnLostRecoveryMetadata = SharedSdkTurnLostRecoveryMetadata;

export type SdkTurnLostProviderError = ProviderError & {
  details: SdkTurnLostRecoveryMetadata;
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function isSdkTurnLostRecoveryDetails(value: unknown): value is SdkTurnLostRecoveryMetadata {
  return sanitizeSharedSdkTurnLostRecoveryMetadata(value) !== null;
}

export function isSdkTurnLostProviderError(error: ProviderError | null | undefined): error is SdkTurnLostProviderError {
  return !!error && error.recoverable === true && isSdkTurnLostRecoveryDetails(error.details);
}

// ── Supporting types ────────────────────────────────────────────────────────

export type ProviderCompactExecution = 'sdk-rpc' | 'slash-command' | 'unsupported';
export type ProviderCompactCompletion =
  | 'rpc-result'
  | 'provider-event'
  | 'rpc-result-or-provider-event'
  | 'command-result'
  | 'status-only'
  | 'none';
export type ProviderCompactCancellation = 'provider-cancel' | 'local-cancel' | 'timeout-only' | 'none';

export const BACKGROUND_SUBAGENT_WAKE_MODES = {
  /** The provider keeps the parent turn/query alive and delivers child terminals itself. */
  NATIVE: 'native',
  /** IM.codes must start a hidden continuation turn after an idle parent receives a child terminal. */
  RUNTIME: 'runtime',
  /** No reliable background-subagent terminal channel is available. */
  UNSUPPORTED: 'unsupported',
} as const;

export type BackgroundSubagentWakeMode =
  typeof BACKGROUND_SUBAGENT_WAKE_MODES[keyof typeof BACKGROUND_SUBAGENT_WAKE_MODES];

export interface ProviderCompactCapability {
  /** How this provider executes the `/compact` control command. */
  execution: ProviderCompactExecution;
  /** Provider-native slash command used when execution is `slash-command`. */
  providerCommand?: `/${string}`;
  /** Whether the execution strategy is backed by this locked SDK/protocol version. */
  verified: boolean;
  /** Where completion signals come from, if any. */
  completion: ProviderCompactCompletion;
  /** Whether an in-flight compact can be cancelled or only locally abandoned. */
  cancellation: ProviderCompactCancellation;
  /** Human-readable reason for unsupported or unverified behavior. */
  reason?: string;
  /**
   * After a compaction the provider re-sends the complete session system text
   * (merged user/project/session identity, runtime instructions) outside the
   * compacted history, so no summary can drop or paraphrase it. Required before
   * the daemon compacts a session on its own (automatic compaction).
   */
  reassertsSessionSystemText?: boolean;
}

/**
 * Proof-backed provider acceptance for a caller-supplied stable delivery id.
 *
 * This is intentionally structured rather than a generic boolean: consumers
 * may rely on it only when the adapter proves that the same id is accepted at
 * most once across a daemon/provider-client restart. Runtime type, provider
 * name, queue support, or the mere presence of a delivery id are not proof.
 */
export interface ProviderRestartDurableDeliveryIdCapability {
  restartDurable: true;
  replayAfterAcceptance: 'deduplicated';
}

export function hasRestartDurableDeliveryIdAcceptance(
  capability: ProviderRestartDurableDeliveryIdCapability | undefined,
): capability is ProviderRestartDurableDeliveryIdCapability {
  return capability?.restartDurable === true
    && capability.replayAfterAcceptance === 'deduplicated';
}

/**
 * Provider capability flags.
 * Consumers MUST check the relevant flag before calling optional interface methods.
 */
export interface ProviderCapabilities {
  /** Provider can stream partial output via onDelta. */
  streaming: boolean;
  /** Provider supports tool-call events (onToolCall). */
  toolCalling: boolean;
  /** Provider can request human approval (onApprovalRequest / respondApproval). */
  approval: boolean;
  /** Provider supports reconnecting to an existing remote session (restoreSession). */
  sessionRestore: boolean;
  /** Provider maintains conversation history across multiple turns. */
  multiTurn: boolean;
  /** Provider can accept file/image attachments in send(). */
  attachments: boolean;
  /** Provider persists and applies `createSession({ systemPrompt })` across turns natively. */
  sessionSystemPrompt?: boolean;
  /** Provider supports configurable reasoning/thinking effort. */
  reasoningEffort?: boolean;
  /**
   * Provider exposes a service tier that a viewer can switch per session --
   * Codex's "Fast" (`priority`) tier being the one that spends plan usage faster.
   */
  serviceTier?: boolean;
  /**
   * The provider starts every turn in `ProviderContextPayload.turnCwd` when it
   * is set (and in the session's own cwd otherwise). Providers without it get
   * the pair workspace as a `cwd:` preamble line instead.
   */
  turnCwd?: boolean;
  /** Supported effort levels when reasoningEffort is true. */
  supportedEffortLevels?: readonly TransportEffortLevel[];
  /** How well this provider can honor normalized shared-context payloads. */
  contextSupport?: ProviderSupportClass;
  /** Provider-specific `/compact` execution support. */
  compact?: ProviderCompactCapability;
  /** How a completed background subagent re-enters an already-idle parent session. */
  backgroundSubagentWake?: BackgroundSubagentWakeMode;
  /** Whether a delegation reply can enter the provider's currently active turn without cancellation or FIFO queueing. */
  activeDelegationNotification?: AgentDelegationActiveNotificationMode;
  /** Proof-backed restart-stable delivery-id acceptance. Never infer this capability. */
  restartDurableDeliveryId?: ProviderRestartDurableDeliveryIdCapability;
  /**
   * How this provider keeps task-bearing native agent tools out of IM.codes
   * managed work (shared/native-collaboration-policy.ts). Required: a provider
   * that cannot state it does not compile, and `unenforceable` providers cannot
   * host supervised work.
   */
  nativeAgentAdmission: NativeAgentAdmissionMode;
  /** True ONLY when this provider strictly isolates turn-injected preambles (`messagePreamble`)
   *  so one actor's private context never persists into another actor's later turns on the same session. */
  actorHistoryIsolation?: boolean;
}

export interface ProviderDelegationNotification {
  notificationId: string;
  delegationId: string;
  sourceSessionName: string;
  text: string;
  /**
   * Delegation replies may preempt; ordinary queued messages must enter at the
   * provider's next safe in-turn boundary instead. Omitted means a delegation
   * reply for backwards-compatible provider callers.
   */
  deliveryKind?: ProviderActiveTurnDeliveryKind;
}

/**
 * Provider-specific connection configuration.
 * Additional keys are allowed for provider-specific options.
 */
export interface ProviderConfig {
  /** Base URL for the provider's API or WebSocket endpoint. */
  url?: string;
  /** API key for authentication. */
  apiKey?: string;
  /** Auth token (alternative to apiKey for token-based auth). */
  token?: string;
  /** Identifier of the agent/model to use on the provider side. */
  agentId?: string;
  /** Allow arbitrary provider-specific options. */
  [key: string]: unknown;
}

/** Parameters for creating a new session on the provider. */
export interface SessionConfig extends SessionIncognitoConfig {
  /** Local-only AG lifecycle barrier. Must persist start evidence before a native
   * process can be spawned; never serialized to a provider protocol. */
  beforeNativeSessionStart?: () => Promise<void>;
  /** Local session key used by the daemon to identify this session. */
  sessionKey: string;
  /** Exact IM.codes session name whose identity is injected into managed MCP servers. */
  sessionName?: string;
  /** Stable logical owner id for session-owned child resources. */
  sessionInstanceId?: string;
  /** Current runtime authority id for session-owned child resources. */
  runtimeEpoch?: string;
  /** Runtime-bound project name for project-scoped managed MCP servers. */
  projectName?: string;
  /** Runtime-bound server id for daemon-dependent managed MCP tools. */
  serverId?: string;
  /** Authenticated account owner identity for managed Skill bindings. */
  trustedOwnerId?: string;
  /** Exact provider identity injected into managed MCP authorization context. */
  providerId?: string;
  /** Force a brand-new provider conversation; do not reuse provider-side continuity. */
  fresh?: boolean;
  /** Environment variables to pass through for SDK-backed local providers. */
  env?: Record<string, string>;
  /** Provider-neutral authenticated local context resolved at launch boundary. */
  authContext?: LocalAuthContext;
  /** Working directory for providers that need local project context. */
  cwd?: string;
  /** Provider-side agent/model identifier (overrides ProviderConfig.agentId). */
  agentId?: string;
  /** Explicit session model selection for providers whose agentId selects an agent, not a model (e.g. openclaw). */
  model?: string;
  /** Human-readable label for this session. */
  label?: string;
  /** Persona/system prompt injection — used for session description/role. */
  description?: string;
  /** Runtime/system prompt injection that should not be surfaced as user-facing description. */
  systemPrompt?: string;
  /** Active custom provider preset name (`ccPreset`), if any. */
  ccPreset?: string | null;
  /** Resolved user/project/session Agent identity contract; stable and prefix-cacheable. */
  identityPrompt?: string;
  /** Non-protected plain baseline of `identityPrompt` used on last-hop ACL revocation fallback. */
  identityPlainPrompt?: string;
  /** Opaque authorization snapshot bound to `identityPrompt`. */
  identityAuthSnapshot?: import('../daemon/session-identity-resolver.js').IdentityAuthorizationSnapshot | null;
  /** Ephemeral launch credential bridging pre-upsert identity resolution during launch/restart. */
  identityLaunchToken?: string;
  /** Resolved shared-context namespace for the live send path. */
  contextNamespace?: ProviderContextPayload['authority']['namespace'];
  /** Diagnostics describing how the runtime namespace was derived. */
  contextNamespaceDiagnostics?: string[];
  /** Shared processed-state freshness resolved during session bootstrap. */
  contextRemoteProcessedFreshness?: ProviderContextPayload['authority']['freshness'];
  /** Local processed-state freshness resolved during session bootstrap. */
  contextLocalProcessedFreshness?: ProviderContextPayload['authority']['freshness'];
  /** Whether shared retry has already been exhausted for the current namespace bootstrap. */
  contextRetryExhausted?: boolean;
  /** Persisted control-plane policy override for the resolved shared namespace. */
  contextSharedPolicyOverride?: SharedScopePolicyOverride;
  /** Language code for authored context applicability matching. */
  contextAuthoredContextLanguage?: string;
  /** File path for authored context applicability matching. */
  contextAuthoredContextFilePath?: string;
  /** Provider-specific SDK/CLI settings object or settings file path. */
  settings?: string | Record<string, unknown>;
  /**
   * DeepSeek Harness (dsh) LLM config. Route metadata is materialized into the
   * overlay and credential data is supplied only to the child environment.
   */
  llm?: DshLlmConfig;
  /** Pi coding-agent custom provider route, supplied only to the child process. */
  piLlm?: PiLlmConfig;
  /** Kimi CLI ACP custom provider route, materialized into an isolated 0600 share config. */
  kimiLlm?: KimiLlmConfig;
  /** Hermes Agent CC Preset route, materialized without secrets into a scoped HERMES_HOME. */
  hermesPreset?: HermesPresetConfig;
  /** OpenCode BYOK CC Preset route, injected via inline config without raw secrets. */
  opencodePreset?: OpencodePresetConfig;
  /** Parent session key for sub-sessions. */
  parentSessionKey?: string;
  /** If binding to an already-existing remote session, use this key directly. */
  bindExistingKey?: string;
  /** Provider-specific durable conversation/session identifier used for resume. */
  resumeId?: string;
  /** Known OpenCode backend owner (`v1-cli`, `v2-cli`, `embedded`) for deterministic resume routing. */
  openCodeStorageOwner?: 'v1-cli' | 'v2-cli' | 'embedded';
  /** Reasoning/thinking effort for future turns. */
  effort?: TransportEffortLevel;
  /** Skip the sessions.create RPC — session already exists on provider (auto-sync bind). */
  skipCreate?: boolean;
  /** When true, fail explicitly instead of silently starting a fresh conversation if resume fails. */
  strictResume?: boolean;
  /** When true, the runtime must NOT re-inject startup memory on the next turn
   *  (session is being restored or restarted without /clear; the provider
   *  already received startup memory in a prior run). The runtime still emits
   *  the timeline status card so the UI knows it was deliberately skipped. */
  startupMemoryAlreadyInjected?: boolean;
  /** Independent of `startupMemoryAlreadyInjected`: when true, Cloud Skill Docs
   *  index has already been delivered in a prior run of this provider conversation
   *  and skips re-injection unless invalidated by an epoch change or compaction. */
  cloudSkillDocsAlreadyDelivered?: boolean;
  /** Last delivered Cloud Skill Docs rendered fingerprint (paired with `cloudSkillDocsAlreadyDelivered`). */
  cloudSkillDocsDeliveredFingerprint?: string;
  /** Last delivered/verified Cloud Skill Docs cache epoch (paired with `cloudSkillDocsAlreadyDelivered`). */
  cloudSkillDocsDeliveredEpoch?: string;
  /** Epoch ms when Cloud Skill Docs state was last verified with server/cache. */
  cloudSkillDocsLastVerifiedAt?: number;
  /** Canonical actor/session key for the legacy top-level delivered Cloud Skill Docs fields. */
  cloudSkillDocsDeliveredActorKey?: string;
  /** True when the last delivered Cloud Skill Docs catalog was non-empty. */
  cloudSkillDocsDeliveredHadNonEmpty?: boolean;
  /** Per-actor persisted Cloud Skill Docs delivery state restored across daemon restarts. */
  cloudSkillDocsActorStates?: Record<string, import('../../shared/cloud-docs.js').CloudSkillDocsActorDeliveryState>;
  /** True when the restored persistent thread has previously hosted participant or mixed turns. */
  cloudSkillDocsSharedHistory?: boolean;
  /** True once actor_private Cloud Skill Docs have entered this persistent provider thread. */
  cloudSkillDocsPrivateInThread?: boolean;
  /** Persistent thread Cloud Skill Docs scope (visibility/audienceDigest/itemIds) for contraction & audience rotation. */
  cloudSkillDocsThreadScope?: import('../../shared/cloud-docs.js').CloudSkillDocsThreadScope;
  /** One-shot cross-vendor context, delivered as message-side preamble. */
  pendingHandoff?: CrossVendorHandoffPack;
}

/** Structured error emitted by a provider. */
export interface ProviderError {
  /** Machine-readable error code. Use values from PROVIDER_ERROR_CODES. */
  code: string;
  /** Human-readable description. */
  message: string;
  /** Whether the caller may retry after this error without reconnecting. */
  recoverable: boolean;
  /** Optional structured details. Recovery details must be privacy-whitelisted; do not store raw provider payloads here. */
  details?: unknown;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function isSdkTurnLostRecoveryPhase(value: unknown): value is SdkTurnLostRecoveryPhase {
  return isSharedSdkTurnLostRecoveryPhase(value);
}

/**
 * Whitelist sanitizer for the typed Codex SDK lost-turn recovery contract.
 *
 * This intentionally copies only bounded metadata needed for routing/recovery
 * diagnostics. It never projects raw thread/read responses, raw turn objects,
 * prompts, tool input/output, provider payloads, environment values, secrets,
 * or arbitrary error strings from provider details.
 */
export function sanitizeSdkTurnLostRecoveryMetadata(input: unknown): SdkTurnLostRecoveryMetadata | null {
  return sanitizeSharedSdkTurnLostRecoveryMetadata(input);
}

export function isSdkTurnLostRecovery(error: unknown): error is SdkTurnLostProviderError {
  const candidate = record(error);
  if (!candidate) return false;
  const details = sanitizeSdkTurnLostRecoveryMetadata(candidate.details);
  if (!details) return false;
  if (candidate.code !== PROVIDER_ERROR_CODES.SDK_TURN_LOST
    && candidate.code !== PROVIDER_ERROR_CODES.PROVIDER_ERROR) {
    return false;
  }
  return typeof candidate.message === 'string' && typeof candidate.recoverable === 'boolean';
}

/** Info about a remote session returned by listSessions(). */
export interface RemoteSessionInfo {
  /** Provider-side session key or identifier. */
  key: string;
  /** Human-readable session name. */
  displayName?: string;
  /** Provider-side working directory when session identity is directory-scoped. */
  directory?: string;
  /** Agent/model the session is associated with. */
  agentId?: string;
  /** Unix epoch milliseconds of the last update. */
  updatedAt?: number;
  /** Context window usage as a percentage (0–100), if available. */
  percentUsed?: number;
}

export interface RemoteSessionListOptions {
  /** Restrict results to one working directory when the provider supports it. */
  directory?: string;
}

/** Approval request emitted when the agent needs human permission to proceed. */
export interface ApprovalRequest {
  /** Unique identifier for this approval request. */
  id: string;
  /** Human-readable description of what the agent wants to do. */
  description: string;
  /** Name of the tool requesting approval, if applicable. */
  tool?: string;
  /** Provider that originated this approval request, when provider-scoped validation is available. */
  provider?: string;
  /** Provider turn generation that originated this request. */
  providerGeneration?: number;
  /** Provider-native tool use identifier used to prevent cross-request approval reuse. */
  providerToolUseId?: string;
  /** Bounded, redacted preview of the provider-native tool input. */
  inputPreview?: string;
}

/** Provider-reported session metadata updates (e.g. learned resume/thread ID). */
export interface SessionInfoUpdate extends SessionContextBootstrapState {
  /** Durable session/thread identifier used for restoring continuity. */
  resumeId?: string;
  /** Known OpenCode backend owner (`v1-cli`, `v2-cli`, `embedded`) when established by provider create/restore. */
  openCodeStorageOwner?: 'v1-cli' | 'v2-cli' | 'embedded';
  /** Human-readable active model identifier, if known. */
  model?: string;
  /** Non-secret route snapshot from the running Hermes delegate confirming the model switch. */
  hermesRouteSnapshot?: HermesPresetRouteSnapshot;
  /** Human-readable plan label, if known. */
  planLabel?: string;
  /** Human-readable quota summary label, if known. */
  quotaLabel?: string;
  /** Human-readable quota progress / reset label, if known. */
  quotaUsageLabel?: string;
  /** Structured quota metadata for recomputing display labels. */
  quotaMeta?: ProviderQuotaMeta;
  /**
   * Canonical provider limit verdict, mapped by the provider's own adapter.
   *
   * Separate from `quotaMeta` because they answer different questions.
   * `quotaMeta` is display telemetry -- percentages and reset clocks -- and
   * cannot say whether the provider is REFUSING us: Claude leaves
   * `usedPercent` undefined while healthy, so thresholding it would be a
   * policy we invented rather than a verdict the vendor stated.
   */
  limitSignal?: ProviderLimitSignal;
  /** Current reasoning/thinking effort, if known. */
  effort?: TransportEffortLevel;
  /**
   * Provider service tier for this session, when the provider has one. Codex
   * calls its `priority` tier "Fast"; it is reported so a viewer can see that a
   * session is spending plan usage faster than they may have intended.
   */
  serviceTier?: string;
}

/** Provider-reported transient execution status (e.g. compacting). */
export interface ProviderStatusUpdate {
  /** Machine-readable transient status. Null clears any previously active status. */
  status: string | null;
  /** Human-readable label shown in the footer/status line. Null clears the label. */
  label?: string | null;
  /**
   * Explicit outcome of a provider-reported compaction bracket when the SDK
   * exposes it (`committed` invalidates runtime injection caches even if the
   * turn later fails/cancels; `failed` clears optimistic compacting state).
   */
  compactionOutcome?: 'committed' | 'failed';
  /**
   * Set when the provider verified this `compactionOutcome === 'committed'`
   * against the active session, connection generation, and tracked compaction ID.
   */
  compactionSessionVerified?: boolean;
}

/** Evidence passed from a transport runtime to a provider rollout backstop. */
export interface ProviderRolloutCompletionReconcileOptions {
  /** Minimum age of terminal rollout evidence before recovery may settle it. */
  minCompleteAgeMs?: number;
  /** Injectable wall clock for deterministic health-poll tests. */
  nowMs?: number;
  /**
   * True only when the runtime still exposes an in-progress status but owns no
   * send/dispatch entries. This lets a provider distinguish an orphaned UI
   * state from a healthy pre-start/bootstrap window.
   */
  runtimeHasNoDispatchOwnership?: boolean;
  /** Runtime generation that currently owns the visible activity state. */
  runtimeActivityGeneration?: ActivityGeneration;
  /** True while the runtime still owns a send/dispatch for that generation. */
  runtimeHasActiveDispatchOwnership?: boolean;
  /**
   * True only after the active runtime dispatch crossed into provider.send().
   * This excludes the healthy context-bootstrap window before a new provider
   * turn has actually started.
   */
  runtimeActiveDispatchProviderStarted?: boolean;
}

/** Provider-reported token/context usage update. */
export interface ProviderUsageUpdate {
  /** Provider message id used to keep a late usage frame correlated to its turn. */
  messageId?: string;
  /**
   * The provider has supplied a stable usage snapshot for an already-completed
   * message. Relays must persist this correction instead of treating it as a
   * transient live meter update.
   */
  finalized?: boolean;
  /** Provider-native usage fields normalized enough for the daemon relay. */
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
    cached_input_tokens?: number;
    model_context_window?: number;
    [key: string]: unknown;
  };
  /** Active model for resolving display context-window limits. */
  model?: string;
}

// ── TransportProvider interface ─────────────────────────────────────────────

/**
 * TransportProvider is the adapter interface between IM.codes and an external agent service.
 *
 * Implement this interface for each provider (e.g. OpenClaw, MiniMax, CC SDK).
 * The session-manager selects the appropriate provider based on the agent type and
 * routes messages through it instead of through a tmux process.
 *
 * Lifecycle:
 *   1. connect(config)  — initialise and validate; not necessarily a physical connection.
 *   2. createSession()  — obtain a session ID from the provider.
 *   3. send()           — send user messages; receive deltas/completions via callbacks.
 *   4. endSession()     — clean up a single session.
 *   5. disconnect()     — release all provider resources and stop background activity.
 */
/** A tool call about to run, as far as the provider knows it. */
export interface ToolExecutionRequest {
  toolName: string;
  input: unknown;
  cwd?: string;
  toolUseId?: string;
  description?: string;
  inputPreview?: string;
  providerSessionId?: string;
  dispatchId?: number | null;
}
export type ToolExecutionGuardDecision = { allow: true } | { allow: false; reason: string };
export type ToolExecutionGuard = (
  providerSessionId: string,
  request: ToolExecutionRequest,
) => ToolExecutionGuardDecision | Promise<ToolExecutionGuardDecision>;

export interface ProviderActiveWorkSnapshotOptions {
  /** When true, sample external background task log/progress sources (diagnostic/health-poll paths only). */
  sampleBackgroundProgress?: boolean;
}

export interface TransportProvider {
  /** Unique stable identifier for this provider implementation (e.g. 'openclaw', 'minimax'). */
  readonly id: string;

  /** How this provider manages its connection. See CONNECTION_MODES. */
  readonly connectionMode: ConnectionMode;

  /** Who is responsible for session state and history. See SESSION_OWNERSHIP. */
  readonly sessionOwnership: SessionOwnership;

  /** Declare which optional capabilities this provider supports. */
  readonly capabilities: ProviderCapabilities;

  /**
   * Switch this session's service tier. Only meaningful when the provider
   * declares the `serviceTier` capability; the tier belongs to the session, so
   * this never changes the machine's defaults.
   */
  setServiceTier?(sessionId: string, tier: string): Promise<void>;

  /**
   * Invalidate the provider's cached stable system text without replacing its
   * durable conversation. Codex implements this by resuming the same thread
   * with new baseInstructions before the next turn.
   */
  /** Read-only provider-native compaction watermark, checked before context
   * assembly so complete role contracts are restored instead of old refs. */
  checkSessionCompaction?(sessionId: string): Promise<boolean>;
  refreshSessionSystemText?(sessionId: string): void;

  // ── Core methods — all providers must implement ──────────────────────────

  /**
   * Initialise the provider with the given configuration.
   * For persistent providers this may open a WebSocket; for per-request providers
   * this typically just validates config and sets internal state.
   * @throws {ProviderError} if configuration is invalid or the initial handshake fails.
   */
  connect(config: ProviderConfig): Promise<void>;

  /**
   * Release all resources held by this provider and stop any background activity
   * (keep-alive timers, background reconnect loops, etc.).
   * Safe to call multiple times.
   */
  disconnect(): Promise<void>;

  /**
   * Send a user message to the given session.
   * @param sessionId  - The session ID returned by createSession().
   * @param message    - The user's text message.
   * @param attachments - Optional file/image attachments (only when capabilities.attachments is true).
   */
  send(sessionId: string, payload: string | ProviderContextPayload, attachments?: TransportAttachment[], extraSystemPrompt?: string): Promise<void>;

  /**
   * Deliver a completed delegation into the currently active provider turn.
   * Implementations must never cancel the turn or enqueue an ordinary future
   * user message. A stale result means the active turn ended before admission.
   */
  notifyActiveDelegation?(
    sessionId: string,
    notification: ProviderDelegationNotification,
  ): Promise<AgentDelegationNotificationResult>;

  /**
   * Best-effort cancellation of the current in-flight turn for a session.
   * Providers that support interruption should implement this.
   */
  cancel?(sessionId: string, options?: ProviderCancelOptions): Promise<void>;
  /** Strong terminal proof for Stop-and-send; a local watchdog is not proof. */
  cancelAndWait?(sessionId: string): Promise<void>;

  /**
   * Register a callback to receive incremental output deltas while the agent is streaming.
   * Only meaningful when capabilities.streaming is true.
   * @returns Unsubscribe function that removes the callback.
   */
  onDelta(cb: (sessionId: string, delta: MessageDelta) => void): () => void;

  /**
   * Register a callback to receive the final completed message after the agent finishes a turn.
   * @returns Unsubscribe function that removes the callback.
   */
  onComplete(cb: (sessionId: string, message: AgentMessage) => void): () => void;

  /**
   * Register a callback to receive provider errors scoped to a session.
   * @returns Unsubscribe function that removes the callback.
   */
  onError(cb: (sessionId: string, error: ProviderError) => void): () => void;

  /** True when the session currently has an unanswered interactive question waiting on user input (optionally matching `expectedToolUseId`). */
  hasPendingQuestion?(sessionId: string, expectedToolUseId?: string): boolean;

  /**
   * Strongly-typed active-work snapshot for lifecycle gating.
   * This is separate from provider diagnostics: diagnostics are debug JSON,
   * while this snapshot is a small contract that runtimes may use to defer
   * clean idle/queue drain while provider-owned tool or background work is open.
   */
  getActiveWorkSnapshot?(sessionId: string, options?: ProviderActiveWorkSnapshotOptions): ProviderActiveWorkSnapshot | null;

  /**
   * Effective provider-side session admission/RPC timeout budget in ms, when
   * bounded (e.g. ACP session/new, loadSession, resumeSession).
   */
  getSessionRpcTimeoutMs?(): number;

  /**
   * Create a new session on the provider.
   * @param config - Session creation parameters.
   * @returns The provider-assigned session ID to pass to subsequent calls.
   */
  createSession(config: SessionConfig): Promise<string>;

  /**
   * End a session and release any provider-side resources associated with it.
   * @param sessionId - The session ID returned by createSession().
   */
  endSession(sessionId: string): Promise<void>;

  // ── Optional methods — gated by capabilities ─────────────────────────────

  /**
   * Detach local routing/resources without closing the provider-owned durable
   * conversation. Used when a stale initialization loses authority while a
   * replacement runtime may already be attached to the same conversation.
   */
  detachSession?(sessionId: string): Promise<void>;

  /**
   * Register a callback for discrete tool-call events.
   * Only call when capabilities.toolCalling is true.
   */
  onToolCall?(cb: (sessionId: string, tool: ToolCallEvent) => void): void;

  /**
   * Install the daemon's native-collaboration gate. Only providers declaring
   * `capabilities.nativeAgentAdmission === 'pre_execution_gate'` consult it,
   * before every native agent tool call.
   */
  setNativeCollaborationGate?(gate: NativeCollaborationGate): void;

  /**
   * Optional pre-execution veto for shell tools, installed by the daemon transport
   * relay. Only a provider with a real pre-tool hook (claude-code-sdk) can
   * honour a refusal; the others rely on the daemon's after-the-fact report.
   */
  setToolExecutionGuard?(guard: ToolExecutionGuard): void;

  /**
   * Optional resolver indicating whether a provider route's active turn currently
   * belongs to a shared participant lacking host authority. When true, guard
   * evaluation errors fail closed instead of falling back to allow.
   */
  setParticipantTurnResolver?(resolver: (providerSessionId: string) => boolean): void;

  /**
   * Install the daemon's fence resolver: does the IM.codes session served by
   * this provider session currently require native agent tools withheld?
   * `session_fence` providers consult it on the same authoritative path that
   * launches, loads or sends, BEFORE any user/task bytes reach the agent, and
   * pass the IM.codes session name whenever they know it (a launch that runs
   * before the daemon registers the provider route). A resolver that throws
   * means fenced.
   */
  setNativeAgentFenceResolver?(resolver: NativeAgentFenceResolver): void;

  /**
   * The native-agent fence of the live runtime serving this provider session
   * (`session_fence` providers). `decided_at_next_launch` may be returned only
   * when nothing is loaded or running AND this provider's own send path will
   * install the fence from the resolver before any bytes are sent; otherwise
   * report the fence actually live. Anything unknown is `provider_default`.
   */
  getNativeAgentFence?(providerSessionId: string): Promise<NativeAgentFence>;

  /**
   * Register a callback for provider session metadata changes.
   * Used by SDK-backed providers that learn durable resume IDs after the first turn.
   */
  onSessionInfo?(cb: (sessionId: string, info: SessionInfoUpdate) => void): () => void;

  /**
   * Register a callback for transient provider status changes (e.g. compacting).
   * Used by SDK-backed providers that can surface phases before a final response arrives.
   */
  onStatus?(cb: (sessionId: string, status: ProviderStatusUpdate) => void): () => void;

  /**
   * Register a callback for token/context usage updates that can arrive
   * independently from final assistant messages. Used by transports such as
   * Codex SDK where tokenUsage notifications may race before or after
   * item/turn completion.
   */
  onUsage?(cb: (sessionId: string, update: ProviderUsageUpdate) => void): () => void;

  /**
   * Register a callback for approval requests from the agent.
   * Only call when capabilities.approval is true.
   */
  onApprovalRequest?(cb: (sessionId: string, req: ApprovalRequest) => void): void;

  /**
   * Respond to a pending approval request.
   * Only call when capabilities.approval is true.
   * @param sessionId - The session the approval belongs to.
   * @param requestId - The ApprovalRequest.id to respond to.
   * @param approved  - Whether the user granted or denied the request.
   */
  respondApproval?(sessionId: string, requestId: string, approved: boolean): Promise<void>;

  /**
   * Attempt to reconnect to an existing remote session by its provider-side ID.
   * Only call when capabilities.sessionRestore is true.
   * @returns true if the session was successfully restored, false if not found or expired.
   */
  restoreSession?(sessionId: string): Promise<boolean>;

  /**
   * Update provider-side model/agent selection for an existing session record.
   * Used by local-sdk providers that apply model choice on each send.
   */
  setSessionAgentId?(sessionId: string, agentId: string): void;

  /** Confirm native model selection. LIVE means effective now; NEXT_START
   * includes an ACKed selection pending behind the current captured turn.
   * Absence keeps the existing next-start setter contract. */
  applySessionModel?(sessionId: string, agentId: string): Promise<import('../../shared/session-model-control.js').SessionModelApplied>;

  /**
   * Update provider-side reasoning/thinking effort for an existing session record.
   * Used by local-sdk providers that apply the effort on subsequent turns.
   */
  setSessionEffort?(sessionId: string, effort: TransportEffortLevel): void;

  /**
   * Enumerate all remote sessions visible to this provider.
   * Useful for session-picker UIs and resuming orphaned sessions.
   * Only call when capabilities.sessionRestore is true.
   */
  listSessions?(options?: RemoteSessionListOptions): Promise<RemoteSessionInfo[]>;

  /**
   * Optional runtime check indicating whether the provider can enumerate
   * sessions right now. Returning false triggers permanent unbound restore
   * backoff rather than treating missing session discovery as transient.
   */
  canListSessions?(): boolean;

  /**
   * Return the list of models available for this provider.
   *
   * Providers that support a model picker MUST implement this method.
   * The result is used by `transport.list_models` → web model-picker.
   * Implementations should cache results (≥ 30s TTL) to avoid hammering
   * the underlying SDK on every UI open.
   *
   * @param force  When true, bypass any internal cache and re-probe.
   */
  listModels?(force?: boolean): Promise<ProviderModelList>;

  /**
   * Refresh live authentication and model discovery state in-place after an
   * external login completes, without dropping active sessions.
   *
   * When `options.source === 'retry'`, the refresh was triggered by a runtime
   * retry after `AUTH_FAILED` rather than a confirmed interactive login flow,
   * so providers must re-probe actual auth state instead of blindly marking
   * auth confirmed.
   */
  refreshAuthAfterLogin?(options?: { source?: 'login' | 'retry' }): Promise<void>;

  /**
   * Report the provider's live managed-MCP registration state when available.
   * The daemon status surface uses this instead of assuming provider readiness.
   */
  getMemoryMcpStatus?(): MemoryMcpProviderStatusView;

  /**
   * Return provider-owned live state for a bound session, if the provider can
   * expose it safely. This is diagnostic-only and must not include prompts,
   * user text, API keys, environment variables, or raw MCP configuration.
   */
  getSessionDiagnostics?(sessionId: string): Record<string, unknown> | null;

  /**
   * Return effective per-session capability overrides (such as dynamically
   * advertised slash commands for `/compact`), falling back to `this.capabilities`.
   */
  getSessionCapabilities?(sessionId: string): Partial<ProviderCapabilities> | null | undefined;
}

/** A single model entry returned by listModels(). */
export interface ProviderModelInfo {
  id: string;
  name?: string;
  description?: string;
  free?: boolean;
  supportsReasoningEffort?: boolean;
  /** Exact per-model effort values reported by the provider, in provider order. */
  supportedEffortLevels?: readonly TransportEffortLevel[];
}

/** Shape returned by TransportProvider.listModels(). */
export interface ProviderModelList {
  models: ProviderModelInfo[];
  defaultModel?: string;
  /** True when the provider is authenticated and returned real model data. */
  isAuthenticated?: boolean;
  /** Origin of `models` when a provider falls back to a bundled static catalog. */
  modelCatalogSource?: 'live' | 'static-fallback';
  /** Human-readable probe error — shown in the picker when models is empty. */
  error?: string;
}

export function normalizeProviderPayload(
  payload: string | ProviderContextPayload,
  attachments?: TransportAttachment[],
  extraSystemPrompt?: string,
): ProviderContextPayload {
  if (typeof payload !== 'string') {
    if (extraSystemPrompt?.trim()) {
      throw new Error('Normalized provider payload must not be combined with legacy extraSystemPrompt');
    }
    return payload;
  }
  const systemText = extraSystemPrompt?.trim() || undefined;
  return {
    userMessage: payload,
    assembledMessage: payload,
    sessionSystemText: undefined,
    turnSystemText: undefined,
    systemText,
    messagePreamble: undefined,
    attachments,
    context: {
      sessionSystemText: undefined,
      turnSystemText: undefined,
      systemText,
      messagePreamble: undefined,
      requiredAuthoredContext: [],
      advisoryAuthoredContext: [],
      appliedDocumentVersionIds: [],
      diagnostics: [],
    },
    authority: {
      namespace: {
        scope: 'personal',
        projectId: 'legacy-send',
      },
      authoritySource: 'none',
      freshness: 'missing',
      fallbackAllowed: true,
      retryScheduled: false,
      providerPolicyOutcome: 'allowed',
      diagnostics: systemText ? ['legacy-extra-system-prompt'] : ['legacy-message-only'],
    },
    supportClass: 'full-normalized-context-injection',
    diagnostics: systemText ? ['legacy-extra-system-prompt'] : ['legacy-message-only'],
  };
}
