/**
 * Context-store worker RPC contract — the SINGLE SOURCE OF TRUTH for the
 * cross-process protocol between the daemon broker
 * (`src/store/context-store-worker-client.ts`) and the context-store process
 * (`src/store/context-store-worker.ts`).
 *
 * Per the project's no-duplicate-constants rule, every op name, error code,
 * priority lane, timeout tier, and backpressure cap lives here and is imported
 * by both sides — there are NO hardcoded RPC-name strings across daemon/worker.
 *
 * Three call layers (see the change's design.md, Decision 1):
 *   - L1 — allowlisted direct store wrappers (1:1 with a `context-store.ts`
 *     export of the same name). The worker calls the real store function ONLY
 *     when the op is in this allowlist AND resolves to a callable export; it
 *     never falls through to an arbitrary object property.
 *   - L2 — aggregate / single-transaction orchestration ops the worker
 *     implements by composing store calls inside one SQLite transaction.
 *   - L3 — bounded front-of-turn recall orchestration ops: collect + rank +
 *     redact + slice happen INSIDE the worker, only `<=limit` items cross back.
 *   - R5 management recall ops: same bounded worker execution, but default to
 *     normal priority so management/MCP search never competes with R1 recall.
 *
 * This module is daemon/server/web-agnostic (no `node:sqlite` import), so the
 * op list is plain strings; the worker validates each L1 op against the real
 * store export surface at dispatch time, and the Foundation test suite asserts
 * every L1 op resolves to a callable `context-store.ts` export.
 */

/** Priority lane for a context-store worker RPC. `high` (front-of-turn recall)
 *  jumps ahead of `normal`; `low` (checkpoint, backfill, lazy embedding fill)
 *  runs only when no `high`/`normal` work is queued. */
export const CONTEXT_STORE_RPC_PRIORITY = {
  high: 'high',
  normal: 'normal',
  low: 'low',
} as const;
export type ContextStoreRpcPriority =
  (typeof CONTEXT_STORE_RPC_PRIORITY)[keyof typeof CONTEXT_STORE_RPC_PRIORITY];

// ── L1: allowlisted direct store wrappers (each maps 1:1 to a context-store.ts export) ──
export const CONTEXT_STORE_L1_OPS = [
  // memory short-ref handle map (ref → id), durable across daemon restarts
  'listMemoryShortRefs',
  'listMemoryShortRefsByRef',
  'upsertMemoryShortRefs',
  // reads
  'getProcessedProjectionById',
  'listProcessedProjections',
  'listProcessedProjectionsByIds',
  'hasProcessedProjectionsInNamespace',
  'queryProcessedProjections',
  'getProcessedProjectionStats',
  'listMemoryProjectSummaries',
  'listProjectionSources',
  'getLocalProcessedFreshness',
  'listDirtyTargets',
  'countDirtyTargets',
  'listContextEvents',
  'queryPendingContextEvents',
  'getStagedEvent',
  'getArchivedEvent',
  'listArchivedEventsForTarget',
  'searchArchiveFts',
  'countStagedTokens',
  'estimateStagedTokenUpperBound',
  'countConsecutiveFailedJobs',
  'listContextNamespaces',
  'getContextNamespaceById',
  'listContextObservations',
  'listStartupContextObservations',
  'getContextObservationById',
  'listObservationPromotionAudits',
  'listPinnedNotes',
  'listReplicationStates',
  'getReplicationState',
  'listLatestRecentSummarySessions',
  'findLatestSessionSummaryNamespace',
  'getLatestRecentSummaryUpdatedAtForTarget',
  'getLatestMasterSummaryUpdatedAt',
  'listAllProcessedProjectionsByNamespace',
  'getContextMeta',
  'getProjectionEmbedding',
  'getProjectionEmbeddings',
  'listProjectionsMissingEmbedding',
  'countProjectionsMissingEmbedding',
  'summarizeCompressionRuns',
  'summarizeTurnUsage',
  'getOrCreateUsageAuthorityId',
  'ensureTurnUsageSyncMetadata',
  'backfillTurnUsageSyncMetadata',
  'selectTurnUsageSyncBatch',
  'getTurnUsageSyncDiagnostics',
  'listCodexCreditSnapshots',
  // writes / mutations
  'recordContextEvent',
  'enqueueContextJob',
  'claimContextJob',
  'releaseClaimedContextJob',
  'releaseOrphanedRunningContextJobs',
  'updateContextJob',
  'deleteStagedEventsByIds',
  'deleteTentativeProjections',
  'retireProcessedProjectionsByIds',
  'purgeSharedMemoryByScope',
  'writeProcessedProjection',
  'writeContextObservation',
  'updateContextObservationText',
  'updateProcessedProjectionSummary',
  'promoteContextObservation',
  'rejectAutomaticObservationPromotion',
  'deleteContextObservation',
  'activateContextObservation',
  'ensureContextNamespace',
  'addPinnedNote',
  'upsertPinnedNote',
  'removePinnedNote',
  'archiveEventsForMaterialization',
  'insertProjectionSources',
  'setReplicationState',
  'setReplicationError',
  'acknowledgeReplicatedProjections',
  'requeueAllProjectionsForReplication',
  'addPendingForceFlushTargets',
  'removePendingForceFlushTarget',
  'pruneStalePendingForceFlushTargets',
  'listPendingForceFlushTargets',
  'clearDirtyTarget',
  'setContextMeta',
  'saveProjectionEmbedding',
  'recordCompressionRun',
  'recordTurnUsage',
  'recordTurnUsageSyncResults',
  'recordTurnUsageSyncRequestFailure',
  'recordCodexCreditSnapshot',
  'recordMemoryHits',
  'pruneLocalMemory',
  'pruneStaleLocalRecentSummaries',
  'pruneArchiveIfDue',
  'pruneCompressionRuns',
  'pruneTurnUsage',
  'restoreArchivedMemory',
  'archiveMemory',
  'deleteMemory',
  'runArchiveBackfillBatch',
  'removeMemoryNoiseProjections',
  'repairMaterializationState',
  'backfillNamespacesAndObservations',
  'repairObservationStore',
  'checkpointWal',
] as const;

// ── L2: aggregate / single-transaction orchestration ops ──
export const CONTEXT_STORE_L2_OPS = [
  /** record event + read dirty/trigger inputs in one RPC; trigger decision and job enqueue stay on the caller */
  'ingestContextEvent',
  /** post-SDK materialization commit bundle in ONE worker SQLite transaction */
  'commitMaterialization',
  /** noise-filter / retry-exhausted batch abandon bundle in ONE worker SQLite transaction */
  'abandonMaterializationBatch',
] as const;

// ── L3: bounded front-of-turn recall orchestration ops (high priority by default) ──
export const CONTEXT_STORE_L3_OPS = [
  'searchLocalMemoryBounded',
  'searchLocalMemorySemanticBounded',
  'selectStartupMemoryBounded',
] as const;

// ── R5: bounded management/MCP recall orchestration ops (normal priority by default) ──
export const CONTEXT_STORE_R5_MANAGEMENT_OPS = [
  'searchLocalMemoryAuthorizedBounded',
] as const;

/** The full allowlist — the ONLY op names the worker will dispatch. */
export const CONTEXT_STORE_RPC_OPS = [
  ...CONTEXT_STORE_L1_OPS,
  ...CONTEXT_STORE_L2_OPS,
  ...CONTEXT_STORE_L3_OPS,
  ...CONTEXT_STORE_R5_MANAGEMENT_OPS,
] as const;

export type ContextStoreL1Op = (typeof CONTEXT_STORE_L1_OPS)[number];
export type ContextStoreL2Op = (typeof CONTEXT_STORE_L2_OPS)[number];
export type ContextStoreL3Op = (typeof CONTEXT_STORE_L3_OPS)[number];
export type ContextStoreR5ManagementOp = (typeof CONTEXT_STORE_R5_MANAGEMENT_OPS)[number];
export type ContextStoreRpcOp = (typeof CONTEXT_STORE_RPC_OPS)[number];

const L1_OP_SET: ReadonlySet<string> = new Set(CONTEXT_STORE_L1_OPS);
const L2_OP_SET: ReadonlySet<string> = new Set(CONTEXT_STORE_L2_OPS);
const L3_OP_SET: ReadonlySet<string> = new Set(CONTEXT_STORE_L3_OPS);
const R5_MANAGEMENT_OP_SET: ReadonlySet<string> = new Set(CONTEXT_STORE_R5_MANAGEMENT_OPS);
const RPC_OP_SET: ReadonlySet<string> = new Set(CONTEXT_STORE_RPC_OPS);

export function isContextStoreRpcOp(op: string): op is ContextStoreRpcOp {
  return RPC_OP_SET.has(op);
}
export function isContextStoreL1Op(op: string): op is ContextStoreL1Op {
  return L1_OP_SET.has(op);
}
export function isContextStoreL2Op(op: string): op is ContextStoreL2Op {
  return L2_OP_SET.has(op);
}
export function isContextStoreL3Op(op: string): op is ContextStoreL3Op {
  return L3_OP_SET.has(op);
}
export function isContextStoreR5ManagementOp(op: string): op is ContextStoreR5ManagementOp {
  return R5_MANAGEMENT_OP_SET.has(op);
}

/** Ops dispatched fire-and-forget (R2): best-effort telemetry and lazy embedding
 *  fill, never awaited on a hot path.
 *  NOTE: `recordTurnUsage` is deliberately NOT here — it is a durable awaited
 *  RPC, not telemetry fire-and-forget. Callers must dispatch it through `run()`
 *  so SQLite work stays off the daemon event loop. */
export const CONTEXT_STORE_FIRE_AND_FORGET_OPS = [
  'recordMemoryHits',
  'saveProjectionEmbedding',
] as const;
/** The ONLY ops `client.fireAndForget()` accepts — narrows the method so a
 *  durable mutation (e.g. `writeContextObservation`) can never be silently
 *  dropped/reordered through the fire-and-forget lane. */
export type ContextStoreFireAndForgetOp = (typeof CONTEXT_STORE_FIRE_AND_FORGET_OPS)[number];
const FIRE_AND_FORGET_SET: ReadonlySet<string> = new Set(
  CONTEXT_STORE_FIRE_AND_FORGET_OPS,
);
export function isFireAndForgetOp(op: string): boolean {
  return FIRE_AND_FORGET_SET.has(op);
}

/** Ops that should run on the LOW lane (only when no high/normal work queued). */
export const CONTEXT_STORE_LOW_PRIORITY_OPS = [
  // Background startup/replication/materialization work. Interactive panel
  // reads explicitly use the high lane and therefore preempt these requests.
  // `ingestContextEvent` is deliberately NOT here: it is the per-event durable
  // write, and one-per-drain-slice on the low lane let a normal-lane burst
  // queue live ingests until the client reported "remained queued".
  'commitMaterialization',
  'abandonMaterializationBatch',
  'selectTurnUsageSyncBatch',
  'recordTurnUsageSyncResults',
  'recordTurnUsageSyncRequestFailure',
  'checkpointWal',
  'runArchiveBackfillBatch',
  'saveProjectionEmbedding',
  'pruneArchiveIfDue',
  'pruneCompressionRuns',
  'pruneTurnUsage',
  'backfillTurnUsageSyncMetadata',
  'backfillNamespacesAndObservations',
  'repairObservationStore',
  // The 15 s master-summary sweep: a housekeeping scan that must never sit in
  // front of a live ingest/enqueue.
  'listLatestRecentSummarySessions',
  'getLatestMasterSummaryUpdatedAt',
] as const;
const LOW_PRIORITY_SET: ReadonlySet<string> = new Set(
  CONTEXT_STORE_LOW_PRIORITY_OPS,
);

/** Default dispatch priority for an op when the caller does not override it. */
export function defaultPriorityForOp(op: ContextStoreRpcOp): ContextStoreRpcPriority {
  if (L3_OP_SET.has(op)) return CONTEXT_STORE_RPC_PRIORITY.high;
  if (LOW_PRIORITY_SET.has(op)) return CONTEXT_STORE_RPC_PRIORITY.low;
  return CONTEXT_STORE_RPC_PRIORITY.normal;
}

/** Diagnostic threshold for worker-side operation timing.  This is deliberately
 * separate from the RPC timeout: it records slow progress without treating a
 * queued or long-but-healthy operation as a worker failure. */
export const CONTEXT_STORE_SLOW_OP_LOG_MS = 1_000;

/** Worker-side per-op execution time above which the worker itself reports a
 * `slow_op` diagnostic to the client. Lower than the client's 1 s response-side
 * threshold and, unlike it, reported even when the op never gets a response
 * before the worker is lost. */
export const CONTEXT_STORE_WORKER_SLOW_OP_MS = 500;

/** Worker → client diagnostic message types (not RPC responses). */
export const CONTEXT_STORE_WORKER_DIAGNOSTIC_TYPE = {
  slowOp: 'slow_op',
} as const;

/** Grace period after an execution timeout before considering a worker stuck.
 * A started RPC may still be making forward progress and must not trigger a
 * destructive respawn immediately; late responses/started acknowledgements
 * refresh the progress clock during this window. */
export const CONTEXT_STORE_STUCK_WORKER_GRACE_MS = 30_000;

// ── Wire protocol ──────────────────────────────────────────────────────────
export interface ContextStoreRpcRequest {
  id: number;
  priority: ContextStoreRpcPriority;
  op: ContextStoreRpcOp;
  /** Arguments applied to the op. MUST be structured-cloneable (no functions). */
  args: unknown[];
}

export interface ContextStoreRpcError {
  code: string;
  message: string;
}

export type ContextStoreRpcResponse =
  | { type: 'started'; id: number; op: ContextStoreRpcOp; startedAtMs: number }
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: ContextStoreRpcError };

/** Stable, serialized error codes shared by worker and client. */
export const CONTEXT_STORE_RPC_ERROR = {
  /** op not in the allowlist or not a callable store export */
  unsupportedOperation: 'unsupported_operation',
  /** pending-request cap exceeded; awaited mutation rejected */
  overloaded: 'context_store_overloaded',
  /** per-RPC client timeout elapsed before a response */
  timeout: 'context_store_timeout',
  /** worker thread exited */
  workerExit: 'context_store_worker_exit',
  /** worker thread emitted an error event */
  workerError: 'context_store_worker_error',
  /** client disposed while the request was pending */
  disposed: 'context_store_disposed',
  /** worker threw while executing the op */
  opFailed: 'context_store_op_failed',
  /** request arguments could not be structured-cloned into the worker */
  cloneError: 'context_store_clone_error',
  /** the production worker owner is spawned but not ready / unavailable, and the
   *  failure policy forbids a main-thread in-process fallback — R3 mutations and
   *  R5 reads reject with this; R4 background callers convert it to requeue/backoff */
  unavailable: 'context_store_unavailable',
  /** the request WAS dispatched into the worker and then the worker died / the
   *  RPC timed out, so the op MAY or MAY NOT have been applied. Only raised for
   *  ops in `CONTEXT_STORE_UNSAFE_RETRY_OPS`, where a blind retry could duplicate
   *  an append or double-consume a lease. Callers MUST NOT auto-retry this. */
  indeterminate: 'context_store_indeterminate',
} as const;
export type ContextStoreRpcErrorCode =
  (typeof CONTEXT_STORE_RPC_ERROR)[keyof typeof CONTEXT_STORE_RPC_ERROR];

/** Retry safety class for an op whose in-flight outcome became UNKNOWN (the
 *  worker died, or the RPC timed out, AFTER the request was already dispatched).
 *  - `safeRetry`   - reads and idempotent writes: replaying is harmless.
 *  - `unsafeRetry` - appends without a natural key, lease/claim/consume ops, and
 *    multi-statement commit bundles: replaying can duplicate a row, double-count
 *    a counter, or re-consume a lease. */
export const CONTEXT_STORE_OP_RETRY_CLASS = {
  safeRetry: 'safe_retry',
  unsafeRetry: 'unsafe_retry',
} as const;
export type ContextStoreOpRetryClass =
  (typeof CONTEXT_STORE_OP_RETRY_CLASS)[keyof typeof CONTEXT_STORE_OP_RETRY_CLASS];

/** Ops whose in-flight outcome MUST NOT be blindly retried (see
 *  `CONTEXT_STORE_OP_RETRY_CLASS.unsafeRetry`). Everything else in the allowlist
 *  is `safeRetry`. A Foundation test asserts every entry here is a real op, so a
 *  typo cannot silently downgrade an op to `safeRetry`. */
export const CONTEXT_STORE_UNSAFE_RETRY_OPS = [
  // appends with no natural key - a replay inserts a duplicate row
  'recordContextEvent',
  'enqueueContextJob',
  'insertProjectionSources',
  'addPinnedNote',
  'recordCompressionRun',
  'recordTurnUsage',
  'recordMemoryHits',
  'ingestContextEvent',
  // lease / claim / consume - a replay double-consumes or re-leases
  'claimContextJob',
  'updateContextJob',
  'selectTurnUsageSyncBatch',
  'recordTurnUsageSyncResults',
  'recordTurnUsageSyncRequestFailure',
  'runArchiveBackfillBatch',
  'archiveEventsForMaterialization',
  'pruneArchiveIfDue',
  // multi-statement commit / abandon bundles - a partial apply must be reconciled, not replayed
  'commitMaterialization',
  'abandonMaterializationBatch',
] as const;
const UNSAFE_RETRY_SET: ReadonlySet<string> = new Set(CONTEXT_STORE_UNSAFE_RETRY_OPS);

/** Retry class for `op`. Unknown/unlisted names are treated as `unsafeRetry`
 *  (fail closed): an unclassified op is assumed side-effecting. */
export function contextStoreOpRetryClass(op: string): ContextStoreOpRetryClass {
  if (UNSAFE_RETRY_SET.has(op)) return CONTEXT_STORE_OP_RETRY_CLASS.unsafeRetry;
  if (RPC_OP_SET.has(op)) return CONTEXT_STORE_OP_RETRY_CLASS.safeRetry;
  return CONTEXT_STORE_OP_RETRY_CLASS.unsafeRetry;
}

/** Observable health state of the context-store worker. Exposed by the client so
 *  the daemon can log and report self-recovery instead of only surfacing errors. */
export const CONTEXT_STORE_WORKER_HEALTH = {
  /** never started (tests / CLI / before `start()`) */
  idle: 'idle',
  /** a generation is spawned but has not completed the ready handshake */
  starting: 'starting',
  /** ready handshake done - the ONLY state that accepts dispatch */
  ready: 'ready',
  /** no live generation; a rebuild is scheduled after the remaining backoff */
  backoff: 'backoff',
  /** no live generation and a rebuild is due now */
  unhealthy: 'unhealthy',
  /** a previous generation is being retired and has NOT confirmed exit yet; no
   *  new generation may be created in this state (single-owner invariant) */
  retiring: 'retiring',
  disposed: 'disposed',
} as const;
export type ContextStoreWorkerHealth =
  (typeof CONTEXT_STORE_WORKER_HEALTH)[keyof typeof CONTEXT_STORE_WORKER_HEALTH];

/** Per-RPC timeout tiers in milliseconds (see spec "Async client reliability").
 *  R1 is the front-of-turn read ceiling, capped against the live transport
 *  context budget at the call site; R2 telemetry is fire-and-forget (no await). */
export const CONTEXT_STORE_RPC_TIMEOUT_MS = {
  /** R1 front-of-turn read upper bound (further capped to the transport budget). */
  r1FrontOfTurnMax: 2000,
  /** R3 management/MCP read + R5 user mutation. */
  r3r5Management: 5000,
  /** R4 background pipeline (materialization, replication). */
  r4Background: 30000,
} as const;

/** Backpressure caps (see spec "Async client reliability"). */
export const CONTEXT_STORE_RPC_BACKPRESSURE = {
  /** max simultaneously-awaited pending requests before mutations are rejected */
  maxAwaitedPending: 128,
  /** max in-flight fire-and-forget entries before telemetry is dropped/coalesced */
  maxFireAndForgetPending: 64,
} as const;

/** Self-heal policy — mirror the timeline-projection worker watchdog.
 *  TWO INDEPENDENT throttle clocks for two distinct fault domains:
 *   - timeout (worker alive-but-slow): `respawnCooldownMs` after N consecutive
 *     awaited timeouts;
 *   - warmup/crash (worker cannot stay up): exponential `warmupBackoff*` after
 *     consecutive generations that died WITHOUT serving a successful op. */
export const CONTEXT_STORE_RPC_SELF_HEAL = {
  /** consecutive timeouts before the watchdog respawns the worker */
  consecutiveTimeoutsBeforeRespawn: 3,
  /** CAP (ms) of the timeout-domain exponential backoff. Historically a flat
   *  cooldown; kept as the cap so a persistently sick worker still converges to
   *  one respawn per minute. */
  respawnCooldownMs: 60_000,
  /** base backoff (ms) for the FIRST timeout-driven respawn; each further
   *  consecutive timeout respawn doubles it, capped at `respawnCooldownMs`.
   *  A flat 60s FIRST delay turned a single transient hang into a 60s hard
   *  outage with zero recovery attempts - the exact field symptom. */
  timeoutBackoffBaseMs: 1_000,
  /** base backoff (ms) for the SECOND+ consecutive warmup/crash respawn failure
   *  (the FIRST failure retries immediately to preserve transient fast-recovery). */
  warmupBackoffBaseMs: 500,
  /** HARD upper bound for a retiring generation to confirm graceful exit before
   *  the owner escalates to SIGKILL. No new generation may spawn while a
   *  retirement is unconfirmed, so this directly bounds the outage. */
  terminateConfirmMs: 5_000,
  /** bounded window to confirm exit AFTER the force kill. If even this elapses
   *  the client stays unavailable / fail-closed rather than risk two DB owners. */
  forceKillConfirmMs: 5_000,
  /** cap (ms) for the warmup/crash exponential backoff. */
  warmupBackoffMaxMs: 60_000,
} as const;

/**
 * Bounded exponential backoff, overflow-safe.
 *
 * `attempt` is 1-based: attempt 1 waits `baseMs`, attempt 2 waits `2*baseMs`,
 * and so on, clamped to `capMs`.
 *
 * MUST NOT be implemented with a bitwise shift. `base << n` coerces to a SIGNED
 * 32-bit integer, so with base 1000 the product wraps negative at n = 22
 * (`1000 << 22 === -100663296`). A negative delay survives `Math.min`, is then
 * clamped to 0 by the remaining-delay calculation, and switches the throttle OFF
 * - the exact opposite of a cap - letting a persistently failing worker enter
 * immediate respawn churn. Float multiplication cannot wrap, and an overflow to
 * `Infinity` collapses onto the cap, which is the intended behaviour.
 */
export function boundedExponentialBackoffMs(baseMs: number, attempt: number, capMs: number): number {
  if (!Number.isFinite(baseMs) || baseMs <= 0) return 0;
  if (!Number.isFinite(attempt) || attempt <= 0) return 0;
  if (!Number.isFinite(capMs) || capMs <= 0) return 0;
  const scaled = baseMs * 2 ** (attempt - 1);
  return Math.min(Number.isFinite(scaled) ? scaled : capMs, capMs);
}

/** Reason a worker generation became unavailable. Keeps the timeout-respawn
 *  cooldown and the warmup/crash backoff independent, and ensures an intentional
 *  dispose never pollutes either failure counter. */
export const CONTEXT_STORE_WORKER_DOWN_REASON = {
  warmupError: 'warmup_error',
  workerError: 'worker_error',
  workerExit: 'worker_exit',
  timeoutRespawn: 'timeout_respawn',
  dispose: 'dispose',
} as const;
export type ContextStoreWorkerDownReason =
  (typeof CONTEXT_STORE_WORKER_DOWN_REASON)[keyof typeof CONTEXT_STORE_WORKER_DOWN_REASON];
