import type { CloudSkillDocIndexResponse, CloudSkillDocsBinding } from './cloud-docs.js';
import type {
  ExternalMcpExtensionsHintBinding,
  ExternalMcpExtensionsHintCatalog,
} from './external-mcp-hint.js';
import type { MemoryScoringWeights } from './memory-scoring.js';
import type { ActivityGeneration } from './session-activity-types.js';
import type {
  AuthoredContextScope,
  MemoryScope,
} from './memory-scope.js';
import type { MemoryOrigin } from './memory-origin.js';

export type CanonicalRepositoryIdentityKind = 'git-origin' | 'local-fallback';

export interface CanonicalRepositoryId {
  kind: CanonicalRepositoryIdentityKind;
  key: string;
  host?: string;
  owner?: string;
  repo?: string;
  originUrl?: string;
  remoteName?: string;
  cwd?: string;
  /** False when SSH alias resolution failed or remained unverified so callers can keep aliases isolated. */
  sshVerified?: boolean;
}

export interface RepositoryAlias {
  aliasKey: string;
  canonicalKey: string;
  reason: 'ssh-https-equivalent' | 'explicit-migration' | 'local-fallback';
  /** Resolved canonical host (including non-default port) when alias was resolved via SSH config. */
  resolvedAliasHost?: string;
  createdAt?: number;
}

export type ContextScope = MemoryScope;

export interface ContextNamespace {
  scope: ContextScope;
  projectId?: string;
  userId?: string;
  workspaceId?: string;
  enterpriseId?: string;
  localTenant?: string;
  canonicalRepoId?: string;
}

export interface SharedScopePolicyOverride {
  allowDegradedProvider?: boolean;
  allowLocalProcessedFallback?: boolean;
  requireFullProviderSupport?: boolean;
}

export interface SharedContextNamespaceResolution {
  namespace: ContextNamespace | null;
  canonicalRepoId: string;
  visibilityState: 'active' | 'pending_removal' | 'removed' | 'unenrolled';
  remoteProcessedFreshness: ContextFreshness;
  retryExhausted: boolean;
  atomicSupersedeSupported?: boolean;
  sharedPolicyOverride?: SharedScopePolicyOverride;
  diagnostics: string[];
}

export type ContextFreshness = 'fresh' | 'stale' | 'missing';

export type ContextSendSurface = 'interactive_ws' | 'watch_http' | 'cli' | 'cron';

export type AuthoredContextBindingMode = 'required' | 'advisory';

export interface RuntimeAuthoredContextBinding {
  bindingId: string;
  documentVersionId: string;
  mode: AuthoredContextBindingMode;
  scope: AuthoredContextScope;
  repository?: string;
  language?: string;
  pathPattern?: string;
  content: string;
  active?: boolean;
  superseded?: boolean;
}

export interface ContextAuthorityDecision {
  namespace: ContextNamespace;
  authoritySource: 'processed_remote' | 'processed_local' | 'staged_local' | 'none';
  freshness: ContextFreshness;
  fallbackAllowed: boolean;
  retryScheduled: boolean;
  providerPolicyOutcome: 'allowed' | 'degraded-allowed' | 'degraded-blocked' | 'unsupported';
  diagnostics: string[];
}

export interface TransportMemoryRecallItem {
  id: string;
  type?: 'raw' | 'processed' | 'observation';
  projectId: string;
  /** Session whose timeline produced this projection, when provenance is known. */
  sourceSessionName?: string;
  scope?: string;
  enterpriseId?: string;
  workspaceId?: string;
  userId?: string;
  summary: string;
  projectionClass?: ProcessedContextClass;
  hitCount?: number;
  lastUsedAt?: number;
  status?: ProcessedContextProjectionStatus;
  relevanceScore?: number;
  createdAt?: number;
  updatedAt?: number;
  sourceKind?: MemoryRecallSourceKind;
}

export type MemoryRecallRuntimeFamily = 'process' | 'transport';
export type MemoryRecallSourceKind = 'local_processed' | 'remote_processed' | 'mixed_processed';
export type MemoryRecallInjectionSurface =
  | 'text-prepend'
  | 'normalized-payload'
  | 'degraded-message-side'
  | 'system-text'
  | 'message-preamble';

export interface TransportManagedSkillEntry {
  id: string;
  text: string;
}

export interface TransportMemoryRecallArtifact {
  reason: 'message' | 'startup';
  injectedText: string;
  items: TransportMemoryRecallItem[];
  query?: string;
  runtimeFamily?: MemoryRecallRuntimeFamily;
  injectionSurface?: MemoryRecallInjectionSurface;
  authoritySource?: ContextAuthorityDecision['authoritySource'];
  sourceKind?: MemoryRecallSourceKind;
  /** True when the artifact only carries Managed Skills (no historical memory items). */
  managedSkillsOnly?: boolean;
  /** Structured Managed Skills entries so authority filtering re-renders from data rather than scraping injectedText. */
  managedSkills?: TransportManagedSkillEntry[];
  /** Structured Cloud Skill Docs index so authority filtering re-renders cleanly without scraping injectedText. */
  cloudSkillDocsIndex?: CloudSkillDocIndexResponse;
  /** Non-secret authority binding for cloudSkillDocsIndex (verified against canonical turn authority before injection). */
  cloudSkillDocsBinding?: CloudSkillDocsBinding;
  /** True when rendering replaces/clears a previously delivered Cloud Skill Docs catalog in this conversation. */
  cloudSkillDocsReplacePrevious?: boolean;
  /** Structured external/remote MCP extension hint catalog so authority filtering re-renders cleanly without scraping injectedText. */
  externalMcpExtensionsCatalog?: ExternalMcpExtensionsHintCatalog;
  /** Non-secret authority binding for externalMcpExtensionsCatalog (verified against canonical turn authority before injection). */
  externalMcpExtensionsBinding?: ExternalMcpExtensionsHintBinding;
  /** True when rendering replaces/clears a previously delivered external MCP extension catalog in this conversation. */
  externalMcpExtensionsReplacePrevious?: boolean;
  /** Pre-rendered startup memory/skills text without cloudSkillDocsIndex or externalMcpExtensionsCatalog, so stripping/recomputing never scrapes injectedText. */
  startupBaseText?: string;
}

/**
 * Where the user-authored identity body sits inside a composed prompt string.
 *
 * The span is recorded by the code that composes the string, from the known
 * lengths of the parts it joined. It is never recovered by searching the text:
 * the composed string also contains user-authored description and authored turn
 * context, which may contain forged identity delimiters. `sha256` binds the span to
 * the exact identity body bytes, so a span that no longer lines up with its text
 * (for example after any intermediate rewrite) is rejected instead of trusted.
 */
export interface IdentitySegmentSpan {
  /** UTF-16 offset of the first identity-body code unit. */
  start: number;
  /** UTF-16 offset just past the identity body. */
  end: number;
  /** Lowercase hex SHA-256 of `text.slice(start, end)` as UTF-8. */
  sha256: string;
}

export interface CompiledAgentContextArtifact {
  /** Stable instructions that can be attached once per provider session/thread. */
  sessionSystemText?: string;
  /** Structured position of the identity body inside `sessionSystemText`. */
  sessionSystemTextIdentity?: IdentitySegmentSpan;
  /** Instructions that may vary per turn, such as authored context selected by file/language. */
  turnSystemText?: string;
  /**
   * Combined legacy view of sessionSystemText + turnSystemText.
   * Normalized providers should prefer the split fields so stable session
   * rules can be cached or injected once without dropping turn-scoped context.
   */
  systemText?: string;
  messagePreamble?: string;
  requiredAuthoredContext: string[];
  advisoryAuthoredContext: string[];
  appliedDocumentVersionIds: string[];
  diagnostics: string[];
}

export type ProviderSupportClass =
  | 'full-normalized-context-injection'
  | 'degraded-message-side-context-mapping'
  | 'unsupported';

export interface ProviderContextPayload {
  userMessage: string;
  assembledMessage: string;
  /** Stable logical delivery identity retained across recoverable dispatch retries. */
  deliveryId?: string;
  /** Runtime-minted transport activity generation for lifecycle attribution. */
  activityGeneration?: ActivityGeneration;
  /**
   * Authoritative session role from the session record. Providers gate
   * Brain-only behaviour on this; it is never inferred from a session name.
   */
  sessionRole?: 'brain' | `w${number}`;
  /**
   * Working directory for THIS turn only, when it differs from the session's
   * own cwd (an open pair's executor/auditor runs in the pair workspace).
   * Honoured by providers declaring `capabilities.turnCwd`; absent means the
   * session's own cwd, which is also what reverts the turn afterwards.
   */
  turnCwd?: string;
  /**
   * True when the active turn was initiated by or tainted by a shared participant
   * lacking host machine authority; providers fail closed if guard evaluation errors.
   */
  participantRestricted?: boolean;
  sessionSystemText?: string;
  turnSystemText?: string;
  /**
   * Compatibility-only combined prompt. Providers that support normalized
   * context should not use this for session-persistent system prompt injection.
   */
  systemText?: string;
  messagePreamble?: string;
  /** Highest `<memory-delta>` sequence number included in this payload; ack only after provider accept. */
  pendingMemoryDeltaUpToSeq?: number;
  pendingKnowledgeDeltaUpToSeq?: number;
  pendingKnowledgeDeltaDeliveredSeqs?: number[];
  attachments?: TransportAttachment[];
  startupMemory?: TransportMemoryRecallArtifact;
  memoryRecall?: TransportMemoryRecallArtifact;
  context: CompiledAgentContextArtifact;
  authority: ContextAuthorityDecision;
  supportClass: ProviderSupportClass;
  diagnostics: string[];
}

export type ContextTargetKind = 'session' | 'project';

export interface ContextTargetRef {
  namespace: ContextNamespace;
  kind: ContextTargetKind;
  sessionName?: string;
}

export interface LocalContextEvent {
  id: string;
  target: ContextTargetRef;
  eventType: string;
  content?: string;
  metadata?: Record<string, unknown>;
  createdAt: number;
}

/**
 * Event types eligible for memory processing.
 * Final assistant responses and user messages qualify.
 * Streaming deltas, tool calls/results, and system events are excluded.
 */
export type MemoryEligibleEventType = 'assistant.text' | 'user.turn' | 'user.message';

/** Event types explicitly excluded from memory processing. */
export const MEMORY_EXCLUDED_EVENT_TYPES = [
  'assistant.delta',
  'tool.call',
  'tool.result',
  'session.state',
] as const;

export function isMemoryEligibleEvent(eventType: string): boolean {
  return eventType === 'assistant.text'
    || eventType === 'assistant.turn'  // legacy mapped from assistant.text
    || eventType === 'user.turn'
    || eventType === 'user.message'
    || eventType === 'decision'
    || eventType === 'constraint'
    || eventType === 'preference';
}

export type ContextJobType = 'materialize_session' | 'materialize_project' | 'replicate_processed_context';
export type ContextJobTrigger = 'idle' | 'threshold' | 'schedule' | 'recovery' | 'manual';
export type ContextJobStatus = 'pending' | 'running' | 'completed' | 'failed' | 'materialization_failed';

export interface ContextDirtyTarget {
  target: ContextTargetRef;
  eventCount: number;
  oldestEventAt: number;
  newestEventAt: number;
  lastTrigger?: ContextJobTrigger;
  pendingJobId?: string;
}

export interface ContextJobRecord {
  id: string;
  target: ContextTargetRef;
  jobType: ContextJobType;
  trigger: ContextJobTrigger;
  status: ContextJobStatus;
  createdAt: number;
  updatedAt: number;
  attemptCount: number;
  error?: string;
}

export type ProcessedContextClass = 'recent_summary' | 'durable_memory_candidate' | 'master_summary';
export type ReplicableProcessedContextClass = Exclude<ProcessedContextClass, 'master_summary'>;

export type ProcessedContextProjectionStatus = 'active' | 'archived' | 'archived_dedup';

export interface ProcessedContextProjection {
  id: string;
  namespace: ContextNamespace;
  class: ProcessedContextClass;
  sourceEventIds: string[];
  summary: string;
  content: Record<string, unknown>;
  contentHash?: string;
  origin?: MemoryOrigin;
  createdAt: number;
  updatedAt: number;
  hitCount?: number;
  lastUsedAt?: number;
  status?: ProcessedContextProjectionStatus;
}

export interface ContextReplicationState {
  namespace: ContextNamespace;
  lastReplicatedAt?: number;
  pendingProjectionIds: string[];
  lastError?: string;
}

export type SharedContextModelSelectionMode = 'auto' | 'manual';

export type SharedContextRuntimeBackend =
  | 'claude-code-sdk'
  | 'codex-sdk'
  | 'agy-sdk'
  | 'opencode-sdk'
  | 'openclaw'
  | 'server-proxy';

export interface ContextModelConfig {
  modelSelectionMode?: SharedContextModelSelectionMode;
  primaryContextBackend: SharedContextRuntimeBackend;
  primaryContextModel: string;
  primaryContextPreset?: string;
  primaryContextSdk?: string;
  backupContextBackend?: SharedContextRuntimeBackend;
  backupContextModel?: string;
  backupContextPreset?: string;
  backupContextSdk?: string;
  /** Minimum interval between materialization runs per target (ms). Default 10000. */
  materializationMinIntervalMs?: number;
  /** Minimum composite recall score required for related-history injection. Range [0, 1]. */
  memoryRecallMinScore?: number;
  /** Advanced scoring weights for memory relevance ranking. Normalized to sum to 1.0. */
  memoryScoringWeights?: Partial<MemoryScoringWeights>;
  enablePersonalMemorySync?: boolean;
}

export interface ContextMemorySettingsPatch {
  enablePersonalMemorySync?: boolean;
  memoryRecallMinScore?: number;
  memoryScoringWeights?: Partial<MemoryScoringWeights>;
}

export interface ContextMemoryStatsView {
  totalRecords: number;
  matchedRecords: number;
  recentSummaryCount: number;
  durableCandidateCount: number;
  projectCount: number;
  stagedEventCount: number;
  dirtyTargetCount: number;
  pendingJobCount: number;
  /** The isolated local store could not answer this request; retry is safe. */
  localUnavailable?: boolean;
}

export interface ContextMemoryProjectView {
  projectId: string;
  displayName?: string;
  totalRecords: number;
  recentSummaryCount: number;
  durableCandidateCount: number;
  pendingEventCount?: number;
  updatedAt?: number;
}

export interface ContextMemoryRecordView {
  id: string;
  /** Daemon-issued, persisted projection handle when this record is addressable. */
  ref?: string;
  scope: MemoryScope;
  projectId: string;
  ownerUserId?: string;
  createdByUserId?: string;
  updatedByUserId?: string;
  summary: string;
  projectionClass: ProcessedContextClass;
  sourceEventCount: number;
  updatedAt: number;
  hitCount?: number;
  lastUsedAt?: number;
  status?: ProcessedContextProjectionStatus;
}

export interface ContextPendingEventView {
  id: string;
  projectId: string;
  sessionName?: string;
  eventType: string;
  content?: string;
  createdAt: number;
}

export interface ContextMemoryView {
  stats: ContextMemoryStatsView;
  records: ContextMemoryRecordView[];
  pendingRecords?: ContextPendingEventView[];
  projects?: ContextMemoryProjectView[];
}

export interface ProcessedContextReplicationBody {
  namespace: ContextNamespace;
  projections: Array<
    Omit<ProcessedContextProjection, 'class'> & {
      class: ReplicableProcessedContextClass;
      supersedeTargetId?: string;
    }
  >;
}
import type { TransportAttachment } from './transport-attachments.js';
