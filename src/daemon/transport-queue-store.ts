import { extractCronScheduleId } from '../../shared/cron-types.js';
import { isIncognitoSessionName } from '../../shared/session-incognito-context.js';
import {
  buildTargetMachinePreamble,
  extractTargetMachineNodeIdFromPreamble,
  extractTargetMachinePreamble,
} from '../../shared/machine-reference.js';
import { isControlledNodeId } from '../../shared/controlled-node-identity.js';
import { readQueueDeliveryPolicy, type TransportAppendFallbackReason } from '../../shared/session-send-delivery.js';
import { MEMORY_MCP_SEND_DELIVERY_MODES } from '../../shared/memory-mcp-contracts.js';
import { matchTaskPairNudgeTarget, TASK_PAIR_NUDGE_ID_PREFIX } from '../../shared/task-pair.js';
import { resolveImcodesHome } from '../util/windows-daemon-lock.js';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

import {
  FAILED_QUEUE_ENTRY_STATUSES,
  LIVE_QUEUE_ENTRY_STATUSES,
  type QueueDropReason,
  type QueueDeliveryFact,
  type QueueEntryStatus,
  type QueueFailureReason,
  type QueuePlacement,
  type QueueProjectionEntry,
  type QueueResetReason,
  type QueueSnapshot,
  type QueueStoredEntry,
  type QueueSupervisionReference,
} from '../../shared/transport-queue-types.js';
import { transportQueueStaleThresholdMs } from '../../shared/transport-queue-types.js';
import { buildQueueProjectionEntry } from '../../shared/transport-queue-privacy.js';
import { OWNER_MACHINE_AUTHORITY_FIELD, SHARED_MACHINE_AUTHORITY_FIELD } from '../../shared/shared-machine-authority.js';
const AUTHORITY_ISSUE_SEQ_FIELD = 'authorityIssueSeq' as const;
import { resolveTransportConversationKey } from '../agent/transport-resume-opts.js';
import { getSession } from '../store/session-store.js';
import { finalizeSqliteLegacyScrub } from '../store/sqlite-secure-scrub.js';
import { suppressSqliteExperimentalWarning } from '../util/suppress-sqlite-warning.js';
import { assertNotRealImcodesPathInTests } from '../util/test-home-guard.js';

const require = createRequire(import.meta.url);
suppressSqliteExperimentalWarning();
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
type DatabaseSyncInstance = InstanceType<typeof DatabaseSync>;

/** Resolve at construction time so a test can install its isolated home after
 * this module has been imported without ever opening the production queue. */
function defaultDbPath(): string {
  return join(resolveImcodesHome(), 'transport-queue.sqlite');
}
export const MAX_QUEUE_HANDOFF_ATTEMPTS = 3;
const QUEUE_CANCELLATION_TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;
/** How long terminal failed/expired/capacity_evicted/cancelled queue entries are retained. */
export const FAILED_QUEUE_ENTRY_RETENTION_MS = 24 * 60 * 60 * 1000;
/** How long an accepted session.send commandId is remembered across restarts. */
export const SESSION_COMMAND_LEDGER_TTL_MS = 24 * 60 * 60 * 1000;
const SESSION_COMMAND_LEDGER_PRUNE_INTERVAL_MS = 10 * 60 * 1000;
/** How long provider deliveryId -> provider messageId bindings are kept for restart dedup. */
export const PROVIDER_DELIVERY_MESSAGE_ID_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Number of durable sweeps allowed before an ownerless queue is terminally dropped. */
export const MAX_ORPHAN_QUEUE_RESTORE_ATTEMPTS = 3;

export function shouldQuarantineUnrestorableQueueSession(attempt: number): boolean {
  return Number.isFinite(attempt) && attempt >= MAX_ORPHAN_QUEUE_RESTORE_ATTEMPTS;
}

export type QueueSweepDecision =
  | 'rehydrate_bound_runtime'
  | 'count_orphan_attempt'
  | 'skip_no_live_rows'
  | 'restore_runtime';

/**
 * What the periodic durable-queue sweep does with one session that has queue
 * rows. A restore is only worth attempting when there is live work to drain:
 * a session whose rows are all terminal (failed/expired) has nothing to
 * deliver, and its runtime is rebuilt on demand by the next send anyway.
 */
export function classifyQueueSweepCandidate(input: {
  hasLiveRows: boolean;
  hasBoundRuntime: boolean;
  restorableSession: boolean;
}): QueueSweepDecision {
  if (input.hasLiveRows && input.hasBoundRuntime) return 'rehydrate_bound_runtime';
  if (!input.restorableSession) return 'count_orphan_attempt';
  if (!input.hasLiveRows) return 'skip_no_live_rows';
  return 'restore_runtime';
}

export interface CronPreCheckCallbackRecord {
  tokenHash: string;
  serverId: string;
  jobId: string;
  jobName: string;
  executionId: string | null;
  projectName: string;
  targetRole: string;
  targetSessionName: string;
  completionPolicy: string | null;
  onlyWhenIdle: boolean | null;
  actionJson: string;
  createdAt: number;
  expiresAt: number;
  consumedAt: number | null;
}

export interface TransportQueueStoreOptions {
  dbPath?: string;
  database?: DatabaseSyncInstance;
  busyTimeoutMs?: number;
}

/**
 * The RUNTIME a queue row is addressed to.
 *
 * A session name is a reusable handle; queued work belongs to the instance that
 * was live when it was queued. Rows carry this so a later session reusing the
 * name cannot drain another runtime's messages.
 */
export interface QueueRecipientIdentity {
  sessionInstanceId: string;
  runtimeEpoch: string;
}

/** Usable identity, or null. A blank field is not a wildcard. */
export function normalizeQueueRecipient(
  recipient: Partial<QueueRecipientIdentity> | null | undefined,
): QueueRecipientIdentity | null {
  const sessionInstanceId = recipient?.sessionInstanceId?.trim();
  const runtimeEpoch = recipient?.runtimeEpoch?.trim();
  return sessionInstanceId && runtimeEpoch ? { sessionInstanceId, runtimeEpoch } : null;
}

export interface EnqueueTransportQueueEntryInput {
  sessionName: string;
  /** Bound at enqueue from the live SessionRecord. */
  recipient?: QueueRecipientIdentity;
  text: string;
  clientMessageId?: string;
  commandId?: string;
  placement?: QueuePlacement;
  now?: number;
  activityGeneration?: number | string;
  replacesClientMessageId?: string;
  privateMaterialJson?: string;
  authorityIssueSeq?: number;
  supervisionReference?: QueueSupervisionReference;
  /** Keep this entry exempt from FIFO capacity eviction across all queue producers. */
  nonEvictable?: boolean;
  /** Comparable occurrence order timestamp so late older cron callbacks never overwrite newer queued fires. */
  cronOrder?: number;
  /** Maximum live pending rows allowed when enforcing capacity eviction or rejection inside SQLite. */
  maxPendingEntries?: number;
  /** When true and capacity is full, refuse instead of evicting any existing row. */
  preserveExistingOnFull?: boolean;
}

export interface ProcessCronQueueRecord {
  sessionName: string;
  commandId: string;
  scheduleId: string;
  executionId: string | null;
  sessionInstanceId: string | null;
  runtimeEpoch: string | null;
  cronOrder: number;
  text: string;
  userMessageMetadataJson: string | null;
  createdAt: number;
}

export interface EnqueueProcessCronResult {
  persisted: boolean;
  staleCronSuperseded: boolean;
  superseded: Array<{ commandId: string; executionId: string | null }>;
}

export interface EnqueueTransportQueueEntryResult {
  queueSnapshot: QueueSnapshot;
  dropSnapshot?: QueueSnapshot;
  /** A prior durable user cancellation won the enqueue race. */
  cancelled?: boolean;
  /** Queue is full and no evictable entry may be removed cleanly. */
  capacityExhausted?: boolean;
  /** Exact clientMessageId evicted by this enqueue, if any. */
  evictedClientMessageId?: string;
  /** True when an incoming cron entry was older than an already queued entry for the same schedule. */
  staleCronSuperseded?: boolean;
  /** Canonical commandIds of older queued cron rows superseded by this enqueue. */
  supersededCronCommandIds?: string[];
  /** Client message IDs of older queued cron rows superseded by this enqueue. */
  supersededCronClientMessageIds?: string[];
  /** Paired clientMessageId + canonical commandId of older queued cron rows superseded by this enqueue. */
  supersededCronEntries?: Array<{ clientMessageId: string; commandId: string }>;
}

export interface CancelQueuedMessageResult {
  status: 'accepted' | 'identity_mismatch';
  snapshot: QueueSnapshot;
}

export interface LegacyQueueOwnershipEvidence {
  /** Stable creation time of the persisted SessionRecord claiming this name. */
  sessionCreatedAt: number;
}

export interface AdoptLegacyRecipientResult {
  status: 'pending' | 'adopted' | 'already_bound' | 'identity_conflict';
  migrated: number;
  /** Rows deleted because they provably predate the current SessionRecord. */
  purged?: number;
}

export interface DiscardTransportQueueStateResult {
  queueEntries: number;
  privateMaterials: number;
  deliveryTombstones: number;
  cancellationTombstones: number;
  queueMeta: number;
  rebound: boolean;
}

export interface HandoffTransportQueueEntry {
  entry: QueueProjectionEntry;
  handoffId: string;
  privateMaterialJson?: string;
}

export interface FinalizeTransportQueueSentResult {
  snapshot: QueueSnapshot;
  deliveryFacts: QueueDeliveryFact[];
}

export interface QueueDegradedDiagnostic {
  degraded: true;
  degradedReason: 'sqlite_busy_or_locked' | 'sqlite_error' | 'queue_authority_corrupt';
  errorClass: string;
}

export interface LiveTransportQueueSession {
  sessionName: string;
  pendingCount: number;
  oldestQueuedAt: number;
}

export interface StaleDelegationQueueEntry {
  sessionName: string;
  clientMessageId: string;
  createdAt: number;
  text: string;
}

export type QueueSafeMutationResult<T> =
  | { ok: true; result: T }
  | { ok: false; snapshot: QueueSnapshot; diagnostic: QueueDegradedDiagnostic };

function normalizeSessionName(sessionName: string): string {
  const trimmed = sessionName.trim();
  if (!trimmed) throw new Error('transport queue sessionName is required');
  return trimmed;
}

function requireNonEmpty(value: string, label: string): string {
  if (!value) throw new Error(`transport queue ${label} is required`);
  return value;
}

function nowMs(input?: number): number {
  return typeof input === 'number' && Number.isFinite(input) ? input : Date.now();
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function escapeSqlLikePattern(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

function parseSupervisionReference(value: unknown): QueueSupervisionReference | undefined {
  const raw = readString(value);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<QueueSupervisionReference>;
    const taskId = typeof parsed.taskId === 'string' ? parsed.taskId.trim() : '';
    const assignmentId = typeof parsed.assignmentId === 'string' ? parsed.assignmentId.trim() : '';
    if (!taskId || !assignmentId) return undefined;
    if (parsed.kind === 'exact_integration') {
      const revision = typeof parsed.revision === 'string' ? parsed.revision.trim() : '';
      return revision ? { kind: parsed.kind, taskId, assignmentId, revision } : undefined;
    }
    if (parsed.kind === 'implementation_blocker') {
      const revision = typeof parsed.revision === 'string' ? parsed.revision.trim() : '';
      const exactError = typeof parsed.exactError === 'string' ? parsed.exactError.trim() : '';
      return revision && exactError ? { kind: parsed.kind, taskId, assignmentId, revision, exactError } : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function safeSqliteDiagnostic(err: unknown): QueueDegradedDiagnostic {
  const message = err instanceof Error ? err.message : String(err);
  const isBusyOrLocked = /\b(SQLITE_BUSY|SQLITE_LOCKED|busy|locked)\b/i.test(message);
  const isCorrupt = /\b(SQLITE_CORRUPT|corrupt|malformed)\b/i.test(message);
  return {
    degraded: true,
    degradedReason: isCorrupt ? 'queue_authority_corrupt' : (isBusyOrLocked ? 'sqlite_busy_or_locked' : 'sqlite_error'),
    errorClass: err instanceof Error ? err.name : 'Error',
  };
}

function parseStoredEntry(row: Record<string, unknown>): QueueStoredEntry {
  const attachmentsJson = readString(row.attachmentsJson);
  const sharedActorJson = readString(row.sharedActorJson);
  return {
    sessionName: requireNonEmpty(String(row.sessionName ?? ''), 'row.sessionName'),
    queueEpoch: requireNonEmpty(String(row.queueEpoch ?? ''), 'row.queueEpoch'),
    queueAuthorityId: requireNonEmpty(String(row.queueAuthorityId ?? ''), 'row.queueAuthorityId'),
    clientMessageId: requireNonEmpty(String(row.clientMessageId ?? ''), 'row.clientMessageId'),
    ...(readString(row.commandId) ? { commandId: readString(row.commandId) } : {}),
    ...readQueueDeliveryPolicy(row),
    text: String(row.text ?? ''),
    status: String(row.status ?? 'queued') as QueueStoredEntry['status'],
    placement: String(row.placement ?? 'normal') as QueuePlacement,
    ordinal: Number(row.ordinal ?? 0),
    createdAt: Number(row.createdAt ?? 0),
    updatedAt: Number(row.updatedAt ?? 0),
    pendingMessageVersion: Number(row.pendingMessageVersion ?? 0),
    ...(readString(row.activityGeneration) ? { activityGeneration: readString(row.activityGeneration) } : {}),
    ...(readString(row.replacesClientMessageId) ? { replacesClientMessageId: readString(row.replacesClientMessageId) } : {}),
    ...(readString(row.failureReason) ? { failureReason: readString(row.failureReason) as QueueFailureReason } : {}),
    ...(readString(row.dropReason) ? { dropReason: readString(row.dropReason) as QueueDropReason } : {}),
    ...(readString(row.resetReason) ? { resetReason: readString(row.resetReason) as QueueResetReason } : {}),
    ...(attachmentsJson ? { attachments: JSON.parse(attachmentsJson) as QueueStoredEntry['attachments'] } : {}),
    ...(sharedActorJson ? { sharedActor: JSON.parse(sharedActorJson) as QueueStoredEntry['sharedActor'] } : {}),
    ...(readString(row.handoffId) ? { handoffId: readString(row.handoffId) } : {}),
    ...(readNumber(row.handoffStartedAt) !== undefined ? { handoffStartedAt: readNumber(row.handoffStartedAt) } : {}),
    ...(readNumber(row.handoffExpiresAt) !== undefined ? { handoffExpiresAt: readNumber(row.handoffExpiresAt) } : {}),
    ...(readNumber(row.handoffAttempt) !== undefined ? { handoffAttempt: readNumber(row.handoffAttempt) } : {}),
    ...(readString(row.privateMaterialRef) ? { privateMaterialRef: readString(row.privateMaterialRef) } : {}),
    ...(parseSupervisionReference(row.supervisionReferenceJson)
      ? { supervisionReference: parseSupervisionReference(row.supervisionReferenceJson) }
      : {}),
  };
}

interface RamQueueAuthorities {
  ownerMachineAuthority?: string;
  sharedMachineAuthority?: string;
  authorityIssueSeq?: number;
}

export interface ProviderDeliveryMessageIdBindingInput {
  sessionName?: string;
  providerId: string;
  providerSessionId: string;
  deliveryId: string;
}

export class TransportQueueStore {
  private readonly db: DatabaseSyncInstance;
  private readonly ownsDb: boolean;
  private closed = false;
  private lastSessionCommandPruneAt = 0;
  private lastProviderDeliveryPruneAt = 0;
  /**
   * Both owner and participant machine authority JWTs stay strictly in daemon RAM
   * (never persisted to SQLite). Keyed by session + message id + normalized recipient identity.
   */
  private readonly memoryAuthorities = new Map<string, RamQueueAuthorities>();

  constructor(options: TransportQueueStoreOptions = {}) {
    if (options.database) {
      this.db = options.database;
      this.ownsDb = false;
    } else {
      const dbPath = options.dbPath?.trim()
        || process.env.IMCODES_TRANSPORT_QUEUE_DB_PATH?.trim()
        || (process.env.VITEST ? ':memory:' : defaultDbPath());
      assertNotRealImcodesPathInTests(dbPath, 'transport-queue.sqlite');
      if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
      this.db = new DatabaseSync(dbPath);
      this.ownsDb = true;
    }
    this.initialize(options.busyTimeoutMs);
  }

  close(): void {
    this.memoryAuthorities.clear();
    if (this.ownsDb && !this.closed) this.db.close();
    this.closed = true;
  }

  private initialize(busyTimeoutMs = 5000): void {
    const boundedBusyTimeout = Math.max(0, Math.min(60_000, Math.floor(busyTimeoutMs)));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = ${boundedBusyTimeout};
      PRAGMA secure_delete = ON;

      CREATE TABLE IF NOT EXISTS queue_meta (
        session_name TEXT PRIMARY KEY,
        queue_epoch TEXT NOT NULL,
        queue_authority_id TEXT NOT NULL,
        pending_message_version INTEGER NOT NULL DEFAULT 0,
        next_ordinal INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        recipient_session_instance_id TEXT,
        recipient_runtime_epoch TEXT
      );

      CREATE TABLE IF NOT EXISTS queue_entries (
        session_name TEXT NOT NULL,
        client_message_id TEXT NOT NULL,
        command_id TEXT,
        text TEXT NOT NULL,
        status TEXT NOT NULL,
        placement TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        activity_generation TEXT,
        replaces_client_message_id TEXT,
        failure_reason TEXT,
        drop_reason TEXT,
        reset_reason TEXT,
        attachments_json TEXT,
        shared_actor_json TEXT,
        handoff_id TEXT,
        handoff_started_at INTEGER,
        handoff_expires_at INTEGER,
        handoff_attempt INTEGER,
        private_material_ref TEXT,
        supervision_reference_json TEXT,
        non_evictable INTEGER NOT NULL DEFAULT 0,
        recipient_session_instance_id TEXT,
        recipient_runtime_epoch TEXT,
        PRIMARY KEY (session_name, client_message_id)
      );

      -- Logical system registrations survive native/runtime replacement. They
      -- are private material, never a queue projection or public session DTO.
      CREATE TABLE IF NOT EXISTS session_system_contracts (
        session_name TEXT NOT NULL,
        session_instance_id TEXT NOT NULL,
        owner_key TEXT NOT NULL,
        contract_id TEXT NOT NULL,
        body TEXT NOT NULL,
        PRIMARY KEY (session_name, session_instance_id, owner_key, contract_id)
      );

      CREATE TABLE IF NOT EXISTS queue_private_material (
        session_name TEXT NOT NULL,
        client_message_id TEXT NOT NULL,
        material_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        recipient_session_instance_id TEXT,
        recipient_runtime_epoch TEXT,
        PRIMARY KEY (session_name, client_message_id)
      );

      CREATE TABLE IF NOT EXISTS queue_delivery_tombstones (
        session_name TEXT NOT NULL,
        queue_epoch TEXT NOT NULL,
        client_message_id TEXT NOT NULL,
        delivery_frame_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        recipient_session_instance_id TEXT,
        recipient_runtime_epoch TEXT,
        provider_conversation_key TEXT,
        PRIMARY KEY (session_name, queue_epoch, client_message_id)
      );

      CREATE TABLE IF NOT EXISTS queue_cancellation_tombstones (
        session_name TEXT NOT NULL,
        client_message_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        recipient_session_instance_id TEXT,
        recipient_runtime_epoch TEXT,
        PRIMARY KEY (session_name, client_message_id)
      );

      -- Cron dispatches arrive over a reconnectable WS. Keep the logical
      -- occurrence key outside process memory so a retry after daemon restart
      -- cannot execute the same action twice.
      CREATE TABLE IF NOT EXISTS cron_dispatch_ledger (
        job_id TEXT NOT NULL,
        execution_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (job_id, execution_id)
      );

      -- session.send commandIds the daemon has already accepted. The in-memory
      -- dedup forgets after minutes / on restart, while the server and browser
      -- can legitimately re-deliver an old command after a reconnect; without
      -- this a replayed command (e.g. "/model X") executes a second time.
      CREATE TABLE IF NOT EXISTS session_command_ledger (
        session_name TEXT NOT NULL,
        command_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_name, command_id)
      );
      CREATE INDEX IF NOT EXISTS idx_session_command_ledger_created_at
        ON session_command_ledger (created_at);

      CREATE TABLE IF NOT EXISTS queue_security_migrations (
        name TEXT PRIMARY KEY,
        completed_at INTEGER NOT NULL
      );

      -- Durable mapping from stable outbound deliveryId -> provider-specific messageId
      -- (for providers whose wire messageID embeds monotonic timestamps rather than fixed hashes).
      CREATE TABLE IF NOT EXISTS provider_delivery_message_ids (
        provider_id TEXT NOT NULL,
        provider_session_id TEXT NOT NULL,
        delivery_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (provider_id, provider_session_id, delivery_id)
      );
      CREATE INDEX IF NOT EXISTS idx_provider_delivery_message_ids_updated_at
        ON provider_delivery_message_ids (updated_at);

      -- One-time local callback tokens for async long-running cron preCheck scripts.
      CREATE TABLE IF NOT EXISTS cron_precheck_callbacks (
        token_hash TEXT PRIMARY KEY,
        server_id TEXT NOT NULL DEFAULT '',
        job_id TEXT NOT NULL,
        job_name TEXT NOT NULL,
        execution_id TEXT,
        project_name TEXT NOT NULL,
        target_role TEXT NOT NULL,
        target_session_name TEXT NOT NULL,
        completion_policy TEXT,
        only_when_idle INTEGER,
        action_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_cron_precheck_callbacks_expires_at
        ON cron_precheck_callbacks (expires_at, consumed_at);

      -- Durable idle-wait queue for process-session cron commands, bound to sessionInstanceId.
      CREATE TABLE IF NOT EXISTS process_cron_queue (
        session_name TEXT NOT NULL,
        command_id TEXT NOT NULL,
        schedule_id TEXT NOT NULL,
        execution_id TEXT,
        session_instance_id TEXT,
        runtime_epoch TEXT,
        cron_order INTEGER NOT NULL,
        text TEXT NOT NULL,
        user_message_metadata_json TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_name, command_id)
      );
      CREATE INDEX IF NOT EXISTS idx_process_cron_queue_session_order
        ON process_cron_queue (session_name, created_at);
    `);
    this.migrateRecipientIdentityColumns();
    this.migrateSupervisionReferenceColumn();
    this.migrateNonEvictableColumn();
    this.migrateDeliveryConversationColumn();
    this.migrateCronDispatchLedgerColumns();
    this.scrubPersistedAuthorities();
  }

  private isFileBackedDb(): boolean {
    const rows = this.db.prepare('PRAGMA database_list').all() as Array<{ name?: string; file?: string }>;
    const main = rows.find((r) => r.name === 'main');
    return typeof main?.file === 'string' && main.file.trim().length > 0;
  }

  private authorityKey(
    sessionName: string,
    clientMessageId: string,
    recipient: QueueRecipientIdentity | null | undefined,
  ): string {
    return `${sessionName}\u0000${clientMessageId}\u0000${recipient?.sessionInstanceId ?? ''}\u0000${recipient?.runtimeEpoch ?? ''}`;
  }

  private applyAdoptedPrivateMemoryActions(
    sessionName: string,
    recipient: QueueRecipientIdentity,
    actions: {
      deletedLegacyPrivateIds: ReadonlySet<string>;
      migratedLegacyPrivateIds: ReadonlySet<string>;
      rotatedSameInstancePrivateIds: ReadonlySet<string>;
    },
  ): void {
    for (const clientMessageId of actions.deletedLegacyPrivateIds) {
      // Clear ONLY the deleted legacy (null/null) authority entry; same-instance rotated rows retain theirs.
      this.memoryAuthorities.delete(this.authorityKey(sessionName, clientMessageId, null));
    }
    if (actions.migratedLegacyPrivateIds.size > 0) {
      this.migrateMemoryAuthorities(sessionName, recipient, {
        clientMessageIds: actions.migratedLegacyPrivateIds,
        matchLegacy: true,
      });
    }
    if (actions.rotatedSameInstancePrivateIds.size > 0) {
      this.migrateMemoryAuthorities(sessionName, recipient, {
        clientMessageIds: actions.rotatedSameInstancePrivateIds,
        matchSameInstanceDifferentEpoch: true,
      });
    }
  }

  scrubAllMemoryAuthorities(): void {
    this.memoryAuthorities.clear();
  }

  private clearMemoryAuthorities(sessionName: string, clientMessageId?: string): void {
    const prefix = clientMessageId
      ? `${sessionName}\u0000${clientMessageId}\u0000`
      : `${sessionName}\u0000`;
    for (const key of this.memoryAuthorities.keys()) {
      if (key.startsWith(prefix)) this.memoryAuthorities.delete(key);
    }
  }

  private migrateMemoryAuthorities(
    sessionName: string,
    toRecipient: QueueRecipientIdentity,
    options: {
      fromRecipient?: QueueRecipientIdentity | null;
      clientMessageIds?: ReadonlySet<string>;
      matchLegacy?: boolean;
      matchSameInstanceDifferentEpoch?: boolean;
    } = {},
  ): void {
    const prefix = `${sessionName}\u0000`;
    const updates: Array<{ oldKey: string; newKey: string; value: RamQueueAuthorities }> = [];
    for (const [key, value] of this.memoryAuthorities.entries()) {
      if (!key.startsWith(prefix)) continue;
      const parts = key.slice(prefix.length).split('\u0000');
      if (parts.length < 3) continue;
      const clientMessageId = parts[0]!;
      const inst = parts[1]!;
      const epoch = parts.slice(2).join('\u0000');
      if (options.clientMessageIds && !options.clientMessageIds.has(clientMessageId)) continue;
      const exactFromMatch = options.fromRecipient !== undefined
        && inst === (options.fromRecipient?.sessionInstanceId ?? '')
        && epoch === (options.fromRecipient?.runtimeEpoch ?? '');
      const legacyMatch = options.matchLegacy === true && inst === '' && epoch === '';
      const sameInstEpochMatch = options.matchSameInstanceDifferentEpoch === true
        && inst === toRecipient.sessionInstanceId
        && epoch !== ''
        && epoch !== toRecipient.runtimeEpoch;
      if (!exactFromMatch && !legacyMatch && !sameInstEpochMatch) continue;
      const newKey = this.authorityKey(sessionName, clientMessageId, toRecipient);
      if (newKey !== key) updates.push({ oldKey: key, newKey, value });
    }
    for (const item of updates) {
      this.memoryAuthorities.delete(item.oldKey);
      this.memoryAuthorities.set(item.newKey, item.value);
    }
  }

  private extractAuthoritiesForRam(
    materialJson: string,
    extraAuthorityIssueSeq?: number,
  ): { sanitizedJson: string; authorities?: RamQueueAuthorities } {
    try {
      const parsed = JSON.parse(materialJson) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        && (OWNER_MACHINE_AUTHORITY_FIELD in parsed
          || SHARED_MACHINE_AUTHORITY_FIELD in parsed
          || AUTHORITY_ISSUE_SEQ_FIELD in parsed
          || (typeof extraAuthorityIssueSeq === 'number' && Number.isFinite(extraAuthorityIssueSeq)))) {
        const authorities: RamQueueAuthorities = {};
        const rawOwner = parsed[OWNER_MACHINE_AUTHORITY_FIELD];
        if (typeof rawOwner === 'string' && rawOwner.trim()) {
          authorities.ownerMachineAuthority = rawOwner.trim();
        }
        const rawShared = parsed[SHARED_MACHINE_AUTHORITY_FIELD];
        if (typeof rawShared === 'string' && rawShared.trim()) {
          authorities.sharedMachineAuthority = rawShared.trim();
        }
        const rawSeq = typeof extraAuthorityIssueSeq === 'number' && Number.isFinite(extraAuthorityIssueSeq)
          ? extraAuthorityIssueSeq
          : (typeof parsed[AUTHORITY_ISSUE_SEQ_FIELD] === 'number' && Number.isFinite(parsed[AUTHORITY_ISSUE_SEQ_FIELD])
              ? parsed[AUTHORITY_ISSUE_SEQ_FIELD]
              : undefined);
        const hasToken = Boolean(authorities.ownerMachineAuthority || authorities.sharedMachineAuthority);
        if (hasToken && rawSeq !== undefined) {
          authorities.authorityIssueSeq = rawSeq;
        }
        delete parsed[OWNER_MACHINE_AUTHORITY_FIELD];
        delete parsed[SHARED_MACHINE_AUTHORITY_FIELD];
        delete parsed[AUTHORITY_ISSUE_SEQ_FIELD];
        return { sanitizedJson: JSON.stringify(parsed), ...(hasToken ? { authorities } : {}) };
      }
    } catch {
      // Leave unparseable payloads untouched.
    }
    return { sanitizedJson: materialJson };
  }

  private scrubPersistedAuthorities(): void {
    const scrubKey = 'authority_ram_only_scrub_v1';
    const done = Boolean(this.db.prepare('SELECT 1 FROM queue_security_migrations WHERE name = ?').get(scrubKey));
    const rows = this.db.prepare(`
      SELECT session_name AS sessionName, client_message_id AS clientMessageId, material_json AS materialJson
      FROM queue_private_material
      WHERE material_json LIKE ? OR material_json LIKE ?
    `).all(`%${OWNER_MACHINE_AUTHORITY_FIELD}%`, `%${SHARED_MACHINE_AUTHORITY_FIELD}%`) as Array<{
      sessionName: string;
      clientMessageId: string;
      materialJson: string;
    }>;
    let scrubbedCount = 0;
    for (const row of rows) {
      const extracted = this.extractAuthoritiesForRam(row.materialJson);
      if (extracted.sanitizedJson !== row.materialJson) {
        const res = this.db.prepare(`
          UPDATE queue_private_material SET material_json = ?
          WHERE session_name = ? AND client_message_id = ?
        `).run(extracted.sanitizedJson, row.sessionName, row.clientMessageId);
        scrubbedCount += Number(res.changes ?? 0);
      }
    }
    finalizeSqliteLegacyScrub({
      db: this.db,
      isFileBacked: this.isFileBackedDb(),
      scrubbedRows: scrubbedCount,
      alreadyCompleted: done,
      markCompleted: () => {
        this.db.prepare(`
          INSERT OR REPLACE INTO queue_security_migrations (name, completed_at) VALUES (?, ?)
        `).run(scrubKey, Date.now());
      },
      clearCompleted: () => {
        this.db.prepare('DELETE FROM queue_security_migrations WHERE name = ?').run(scrubKey);
      },
    });
  }

  /** Atomically accept one server cron occurrence; retries are no-ops. */
  claimCronDispatch(jobIdInput: string, executionIdInput: string, now = Date.now()): boolean {
    const jobId = jobIdInput.trim();
    const executionId = executionIdInput.trim();
    if (!jobId || !executionId) return true;
    const result = this.db.prepare(`
      INSERT INTO cron_dispatch_ledger (job_id, execution_id, created_at, state, detail, updated_at)
      VALUES (?, ?, ?, 'accepted', NULL, ?)
      ON CONFLICT (job_id, execution_id) DO NOTHING
    `).run(jobId, executionId, now, now);
    return Number(result.changes ?? 0) === 1;
  }

  /** Inspect durable ledger status (`accepted` | `delivered` | `failed`) for duplicate/recovery probes. */
  getCronDispatchRecord(
    jobIdInput: string,
    executionIdInput: string,
  ): { state: 'accepted' | 'delivered' | 'failed'; detail: string | null } | null {
    const jobId = jobIdInput.trim();
    const executionId = executionIdInput.trim();
    if (!jobId || !executionId) return null;
    const row = this.db.prepare(
      'SELECT state, detail FROM cron_dispatch_ledger WHERE job_id = ? AND execution_id = ?',
    ).get(jobId, executionId) as { state?: unknown; detail?: unknown } | undefined;
    if (!row) return null;
    const rawState = typeof row.state === 'string' ? row.state : 'accepted';
    const state = rawState === 'delivered' || rawState === 'failed' ? rawState : 'accepted';
    return {
      state,
      detail: typeof row.detail === 'string' ? row.detail : null,
    };
  }

  /** Record that a structured send execution is in flight so early supersede events are retained until deliveries commit. */
  markCronSendPending(jobIdInput: string, executionIdInput: string, now = Date.now()): void {
    const jobId = jobIdInput.trim();
    const executionId = executionIdInput.trim();
    if (!jobId || !executionId) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare(
        'SELECT detail FROM cron_dispatch_ledger WHERE job_id = ? AND execution_id = ?',
      ).get(jobId, executionId) as { detail?: unknown } | undefined;
      const initialPending = JSON.stringify({ pendingSend: true, pendingSuperseded: [], pendingDelivered: [] });
      if (!row) {
        this.db.prepare(`
          INSERT INTO cron_dispatch_ledger (job_id, execution_id, created_at, state, detail, updated_at)
          VALUES (?, ?, ?, 'accepted', ?, ?)
        `).run(jobId, executionId, now, initialPending, now);
      } else if (typeof row.detail !== 'string' || !row.detail.trim()) {
        this.db.prepare(`
          UPDATE cron_dispatch_ledger SET detail = ?, updated_at = ?
          WHERE job_id = ? AND execution_id = ?
        `).run(initialPending, now, jobId, executionId);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction may already be rolled back */ }
      throw err;
    }
  }

  /**
   * Commit structured send deliveries into `cron_dispatch_ledger.detail`, merging any
   * recipient supersede events that arrived before dispatch returned.
   */
  commitCronSendDeliveries(
    jobIdInput: string,
    executionIdInput: string,
    dispatchId: string,
    deliveries: Array<{ target: string; messageId?: string; status: 'delivered' | 'queued' | 'failed' | 'superseded'; error?: string }>,
    supersededDetail: string,
    now = Date.now(),
  ): {
    dispatchId: string;
    deliveries: Array<{ target: string; messageId?: string; status: 'delivered' | 'queued' | 'failed' | 'superseded'; error?: string }>;
    allSuperseded: boolean;
    hasIssues: boolean;
    mergedPreSuperseded: boolean;
    detail: string;
  } {
    const jobId = jobIdInput.trim();
    const executionId = executionIdInput.trim();
    const merged = deliveries.map((d) => ({ ...d }));
    let mergedPreSuperseded = false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare(
        'SELECT detail FROM cron_dispatch_ledger WHERE job_id = ? AND execution_id = ?',
      ).get(jobId, executionId) as { detail?: unknown } | undefined;
      if (row && typeof row.detail === 'string') {
        try {
          const parsed = JSON.parse(row.detail) as {
            pendingSend?: unknown;
            pendingSuperseded?: unknown;
            pendingDelivered?: unknown;
          };
          if (parsed?.pendingSend === true) {
            // Apply early delivered facts FIRST so real deliveries are never overwritten by supersede.
            if (Array.isArray(parsed.pendingDelivered)) {
              const earlyDelivered = new Set(parsed.pendingDelivered.filter((t): t is string => typeof t === 'string'));
              for (const delivery of merged) {
                if (earlyDelivered.has(delivery.target) && delivery.status === 'queued') {
                  delivery.status = 'delivered';
                }
              }
            }
            if (Array.isArray(parsed.pendingSuperseded)) {
              const earlyTargets = new Set(parsed.pendingSuperseded.filter((t): t is string => typeof t === 'string'));
              for (const delivery of merged) {
                if (earlyTargets.has(delivery.target) && delivery.status === 'queued') {
                  delivery.status = 'superseded';
                  delivery.error = supersededDetail;
                  mergedPreSuperseded = true;
                }
              }
            }
          }
        } catch {
          // Non-JSON detail ignored.
        }
      }
      const allSuperseded = merged.length > 0 && merged.every((d) => d.status === 'superseded');
      const hasIssues = merged.some((d) => d.status === 'superseded' || d.status === 'failed');
      const detail = allSuperseded ? supersededDetail : JSON.stringify({ dispatchId, deliveries: merged });
      if (jobId && executionId) {
        if (!row) {
          this.db.prepare(`
            INSERT INTO cron_dispatch_ledger (job_id, execution_id, created_at, state, detail, updated_at)
            VALUES (?, ?, ?, 'delivered', ?, ?)
          `).run(jobId, executionId, now, detail, now);
        } else {
          this.db.prepare(`
            UPDATE cron_dispatch_ledger SET state = 'delivered', detail = ?, updated_at = ?
            WHERE job_id = ? AND execution_id = ?
          `).run(detail, now, jobId, executionId);
        }
      }
      this.db.exec('COMMIT');
      return { dispatchId, deliveries: merged, allSuperseded, hasIssues, mergedPreSuperseded, detail };
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction may already be rolled back */ }
      throw err;
    }
  }

  /** Atomically transition a queued structured send recipient in SQLite ledger to `delivered`. */
  recordCronSendRecipientDelivered(
    jobIdInput: string,
    executionIdInput: string,
    targetName: string,
    now = Date.now(),
  ): boolean {
    const jobId = jobIdInput.trim();
    const executionId = executionIdInput.trim();
    if (!jobId || !executionId || !targetName) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare(
        'SELECT detail FROM cron_dispatch_ledger WHERE job_id = ? AND execution_id = ?',
      ).get(jobId, executionId) as { detail?: unknown } | undefined;
      if (!row || typeof row.detail !== 'string') {
        this.db.exec('COMMIT');
        return false;
      }
      let parsed: {
        pendingSend?: unknown;
        pendingDelivered?: unknown;
        pendingSuperseded?: unknown;
        dispatchId?: unknown;
        deliveries?: unknown;
      };
      try {
        parsed = JSON.parse(row.detail) as typeof parsed;
      } catch {
        this.db.exec('COMMIT');
        return false;
      }
      if (parsed?.pendingSend === true) {
        const deliveredList = Array.isArray(parsed.pendingDelivered)
          ? parsed.pendingDelivered.filter((t): t is string => typeof t === 'string')
          : [];
        const supersededList = Array.isArray(parsed.pendingSuperseded)
          ? parsed.pendingSuperseded.filter((t): t is string => typeof t === 'string')
          : [];
        if (!deliveredList.includes(targetName)) {
          deliveredList.push(targetName);
          const remainingSuperseded = supersededList.filter((t) => t !== targetName);
          this.db.prepare(`
            UPDATE cron_dispatch_ledger SET detail = ?, updated_at = ?
            WHERE job_id = ? AND execution_id = ?
          `).run(JSON.stringify({ pendingSend: true, pendingSuperseded: remainingSuperseded, pendingDelivered: deliveredList }), now, jobId, executionId);
        }
        this.db.exec('COMMIT');
        return true;
      }
      if (!Array.isArray(parsed?.deliveries)) {
        this.db.exec('COMMIT');
        return false;
      }
      let updated = false;
      const deliveries = parsed.deliveries.map((item) => {
        if (!item || typeof item !== 'object') return item;
        const d = item as { target?: unknown; status?: unknown };
        if (d.target === targetName && d.status === 'queued') {
          updated = true;
          return { ...d, status: 'delivered' };
        }
        return d;
      });
      if (updated) {
        this.db.prepare(`
          UPDATE cron_dispatch_ledger SET detail = ?, updated_at = ?
          WHERE job_id = ? AND execution_id = ?
        `).run(JSON.stringify({ ...parsed, deliveries }), now, jobId, executionId);
      }
      this.db.exec('COMMIT');
      return updated;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction may already be rolled back */ }
      throw err;
    }
  }

  /**
   * Atomically mark a queued structured send recipient as `superseded` in SQLite ledger.
   * Returns `null` when a send is still pending registration (pre-recorded in `pendingSuperseded`)
   * or when the recipient is already delivered/superseded.
   */
  applyCronSendRecipientSuperseded(
    jobIdInput: string,
    executionIdInput: string,
    targetName: string,
    supersededDetail: string,
    now = Date.now(),
  ):
    | {
        kind: 'send';
        jobId: string;
        executionId: string;
        dispatchId: string;
        deliveries: Array<{ target: string; messageId?: string; status: 'delivered' | 'queued' | 'failed' | 'superseded'; error?: string }>;
        allSuperseded: boolean;
        status: 'skipped_ok' | 'partial' | 'dispatched';
        detail: string;
      }
    | { kind: 'command'; jobId: string; executionId: string; status: 'skipped_ok'; detail: string }
    | null {
    const jobId = jobIdInput.trim();
    const executionId = executionIdInput.trim();
    if (!jobId || !executionId) return null;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare(
        'SELECT detail FROM cron_dispatch_ledger WHERE job_id = ? AND execution_id = ?',
      ).get(jobId, executionId) as { detail?: unknown } | undefined;
      if (!row || typeof row.detail !== 'string' || !row.detail.trim()) {
        this.db.exec('COMMIT');
        return { kind: 'command', jobId, executionId, status: 'skipped_ok', detail: supersededDetail };
      }
      let parsed: {
        pendingSend?: unknown;
        pendingDelivered?: unknown;
        pendingSuperseded?: unknown;
        dispatchId?: unknown;
        deliveries?: unknown;
      };
      try {
        parsed = JSON.parse(row.detail) as typeof parsed;
      } catch {
        this.db.exec('COMMIT');
        return { kind: 'command', jobId, executionId, status: 'skipped_ok', detail: supersededDetail };
      }
      if (parsed?.pendingSend === true) {
        const deliveredList = Array.isArray(parsed.pendingDelivered)
          ? parsed.pendingDelivered.filter((t): t is string => typeof t === 'string')
          : [];
        if (deliveredList.includes(targetName)) {
          this.db.exec('COMMIT');
          return null;
        }
        const list = Array.isArray(parsed.pendingSuperseded)
          ? parsed.pendingSuperseded.filter((t): t is string => typeof t === 'string')
          : [];
        if (!list.includes(targetName)) list.push(targetName);
        this.db.prepare(`
          UPDATE cron_dispatch_ledger SET detail = ?, updated_at = ?
          WHERE job_id = ? AND execution_id = ?
        `).run(JSON.stringify({ pendingSend: true, pendingSuperseded: list, pendingDelivered: deliveredList }), now, jobId, executionId);
        this.db.exec('COMMIT');
        return null;
      }
      if (!Array.isArray(parsed?.deliveries)) {
        this.db.exec('COMMIT');
        return { kind: 'command', jobId, executionId, status: 'skipped_ok', detail: supersededDetail };
      }
      let matched = false;
      const deliveries = parsed.deliveries.map((item) => {
        const d = item as { target: string; messageId?: string; status: 'delivered' | 'queued' | 'failed' | 'superseded'; error?: string };
        if (d.target === targetName && d.status === 'queued') {
          matched = true;
          return { ...d, status: 'superseded' as const, error: supersededDetail };
        }
        return d;
      });
      if (!matched) {
        this.db.exec('COMMIT');
        return null;
      }
      const dispatchId = typeof parsed.dispatchId === 'string' ? parsed.dispatchId : '';
      const allSuperseded = deliveries.length > 0 && deliveries.every((d) => d.status === 'superseded');
      const hasIssues = deliveries.some((d) => d.status === 'superseded' || d.status === 'failed');
      const detail = allSuperseded ? supersededDetail : JSON.stringify({ dispatchId, deliveries });
      this.db.prepare(`
        UPDATE cron_dispatch_ledger SET state = 'delivered', detail = ?, updated_at = ?
        WHERE job_id = ? AND execution_id = ?
      `).run(detail, now, jobId, executionId);
      this.db.exec('COMMIT');
      return {
        kind: 'send',
        jobId,
        executionId,
        dispatchId,
        deliveries,
        allSuperseded,
        status: allSuperseded ? 'skipped_ok' : hasIssues ? 'partial' : 'dispatched',
        detail,
      };
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction may already be rolled back */ }
      throw err;
    }
  }

  /** Mark an accepted cron execution as actually delivered to its target session/workflow. */
  markCronDispatchDelivered(
    jobIdInput: string,
    executionIdInput: string,
    detail?: string | null,
    now = Date.now(),
  ): void {
    const jobId = jobIdInput.trim();
    const executionId = executionIdInput.trim();
    if (!jobId || !executionId) return;
    this.db.prepare(`
      UPDATE cron_dispatch_ledger
         SET state = 'delivered',
             detail = COALESCE(?, detail),
             updated_at = ?
       WHERE job_id = ? AND execution_id = ?
    `).run(detail ?? null, now, jobId, executionId);
  }

  /** Mark an un-delivered cron execution as permanently failed (never clobbering an already-delivered row). */
  markCronDispatchFailed(
    jobIdInput: string,
    executionIdInput: string,
    detail?: string | null,
    now = Date.now(),
  ): void {
    const jobId = jobIdInput.trim();
    const executionId = executionIdInput.trim();
    if (!jobId || !executionId) return;
    this.db.prepare(`
      UPDATE cron_dispatch_ledger
         SET state = 'failed',
             detail = COALESCE(?, detail),
             updated_at = ?
       WHERE job_id = ? AND execution_id = ? AND state = 'accepted'
    `).run(detail ?? null, now, jobId, executionId);
  }

  /**
   * Release an unexecuted dispatch claim when skipped before any side effect
   * (e.g. `onlyWhenIdle` -> `skipped_busy`), so a server-initiated retry with the same
   * executionId can execute once the target becomes idle. Never removes a delivered row.
   */
  releaseCronDispatch(jobIdInput: string, executionIdInput: string): void {
    const jobId = jobIdInput.trim();
    const executionId = executionIdInput.trim();
    if (!jobId || !executionId) return;
    this.db.prepare("DELETE FROM cron_dispatch_ledger WHERE job_id = ? AND execution_id = ? AND state = 'accepted'").run(jobId, executionId);
  }

  /** Persist a single-use async preCheck callback token binding across daemon restarts. */
  registerCronPreCheckCallback(input: {
    tokenHash: string;
    serverId?: string;
    jobId: string;
    jobName: string;
    executionId?: string | null;
    projectName: string;
    targetRole: string;
    targetSessionName: string;
    completionPolicy?: string | null;
    onlyWhenIdle?: boolean | null;
    actionJson: string;
    createdAt?: number;
    expiresAt: number;
  }): void {
    const createdAt = input.createdAt ?? Date.now();
    const onlyWhenIdle = typeof input.onlyWhenIdle === 'boolean' ? (input.onlyWhenIdle ? 1 : 0) : null;
    this.db.prepare(`
      INSERT INTO cron_precheck_callbacks (
        token_hash, server_id, job_id, job_name, execution_id, project_name, target_role,
        target_session_name, completion_policy, only_when_idle, action_json,
        created_at, expires_at, consumed_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `).run(
      input.tokenHash,
      input.serverId ?? '',
      input.jobId,
      input.jobName,
      input.executionId ?? null,
      input.projectName,
      input.targetRole,
      input.targetSessionName,
      input.completionPolicy ?? null,
      onlyWhenIdle,
      input.actionJson,
      createdAt,
      input.expiresAt,
    );
  }

  /** Atomically consume an active, unexpired single-use preCheck callback token. */
  consumeCronPreCheckCallback(
    tokenHash: string,
    now = Date.now(),
  ): CronPreCheckCallbackRecord | null {
    if (!tokenHash) return null;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare(`
        SELECT token_hash, server_id, job_id, job_name, execution_id, project_name, target_role,
               target_session_name, completion_policy, only_when_idle, action_json,
               created_at, expires_at, consumed_at
          FROM cron_precheck_callbacks
         WHERE token_hash = ? AND consumed_at IS NULL AND expires_at > ?
      `).get(tokenHash, now) as Record<string, unknown> | undefined;
      if (!row) {
        this.db.exec('COMMIT');
        return null;
      }
      const upd = this.db.prepare(`
        UPDATE cron_precheck_callbacks
           SET consumed_at = ?
         WHERE token_hash = ? AND consumed_at IS NULL AND expires_at > ?
      `).run(now, tokenHash, now);
      this.db.exec('COMMIT');
      if (Number(upd.changes ?? 0) !== 1) return null;
      return this.mapCronPreCheckCallbackRow(row, now);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Remove/invalidate a pending callback token (e.g. launcher script failed immediately). */
  invalidateCronPreCheckCallback(tokenHash: string): void {
    if (!tokenHash) return;
    this.db.prepare('DELETE FROM cron_precheck_callbacks WHERE token_hash = ?').run(tokenHash);
  }

  /** Atomically claim expired unconsumed callback registrations so timeout alerts fire at most once. */
  claimExpiredCronPreCheckCallbacks(
    now = Date.now(),
    limit = 20,
  ): CronPreCheckCallbackRecord[] {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.db.prepare(`
        SELECT token_hash, server_id, job_id, job_name, execution_id, project_name, target_role,
               target_session_name, completion_policy, only_when_idle, action_json,
               created_at, expires_at, consumed_at
          FROM cron_precheck_callbacks
         WHERE consumed_at IS NULL AND expires_at <= ?
         ORDER BY expires_at ASC
         LIMIT ?
      `).all(now, limit) as Array<Record<string, unknown>>;
      const claimed: CronPreCheckCallbackRecord[] = [];
      if (rows.length > 0) {
        const markStmt = this.db.prepare(`
          UPDATE cron_precheck_callbacks
             SET consumed_at = ?
           WHERE token_hash = ? AND consumed_at IS NULL
        `);
        for (const row of rows) {
          const tokenHash = String(row.token_hash);
          const res = markStmt.run(now, tokenHash);
          if (Number(res.changes ?? 0) === 1) {
            claimed.push(this.mapCronPreCheckCallbackRow(row, now));
          }
        }
      }
      const pruneCutoff = now - SESSION_COMMAND_LEDGER_TTL_MS;
      this.db.prepare('DELETE FROM cron_precheck_callbacks WHERE consumed_at IS NOT NULL AND consumed_at < ?').run(pruneCutoff);
      this.db.exec('COMMIT');
      return claimed;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private mapCronPreCheckCallbackRow(
    row: Record<string, unknown>,
    consumedAt: number,
  ): CronPreCheckCallbackRecord {
    const rawOnlyWhenIdle = row.only_when_idle;
    return {
      tokenHash: String(row.token_hash),
      serverId: typeof row.server_id === 'string' ? row.server_id : '',
      jobId: String(row.job_id),
      jobName: String(row.job_name),
      executionId: typeof row.execution_id === 'string' ? row.execution_id : null,
      projectName: String(row.project_name),
      targetRole: String(row.target_role),
      targetSessionName: String(row.target_session_name),
      completionPolicy: typeof row.completion_policy === 'string' ? row.completion_policy : null,
      onlyWhenIdle: rawOnlyWhenIdle === null || rawOnlyWhenIdle === undefined ? null : Number(rawOnlyWhenIdle) === 1,
      actionJson: String(row.action_json),
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
      consumedAt,
    };
  }

  /**
   * Atomically record that this daemon accepted `commandId` for `sessionName`.
   * Returns false when it was already accepted inside the retention window, i.e.
   * the caller is looking at a replay and must not execute it again. Expired
   * rows are pruned lazily and never block a fresh claim.
   */
  claimSessionCommand(sessionNameInput: string, commandIdInput: string, now = Date.now()): boolean {
    const sessionName = sessionNameInput.trim();
    const commandId = commandIdInput.trim();
    if (!sessionName || !commandId) return true;
    const cutoff = now - SESSION_COMMAND_LEDGER_TTL_MS;
    if (now - this.lastSessionCommandPruneAt >= SESSION_COMMAND_LEDGER_PRUNE_INTERVAL_MS) {
      this.lastSessionCommandPruneAt = now;
      this.db.prepare('DELETE FROM session_command_ledger WHERE created_at < ?').run(cutoff);
    }
    const claimed = this.db.prepare(`
      INSERT INTO session_command_ledger (session_name, command_id, created_at)
      VALUES (?, ?, ?)
      ON CONFLICT (session_name, command_id) DO UPDATE SET created_at = excluded.created_at
        WHERE session_command_ledger.created_at < ?
    `).run(sessionName, commandId, now, cutoff);
    return Number(claimed.changes ?? 0) === 1;
  }

  /**
   * Look up a durably bound provider wire messageId for a stable deliveryId.
   * Leading `sessionName` lets the incognito store proxy route private sessions to `:memory:`.
   */
  readProviderDeliveryMessageId(input: ProviderDeliveryMessageIdBindingInput): string | null {
    const providerId = input.providerId.trim();
    const providerSessionId = input.providerSessionId.trim();
    const deliveryId = input.deliveryId.trim();
    if (!providerId || !providerSessionId || !deliveryId) return null;
    const row = this.db.prepare(`
      SELECT message_id AS messageId
      FROM provider_delivery_message_ids
      WHERE provider_id = ? AND provider_session_id = ? AND delivery_id = ?
      LIMIT 1
    `).get(providerId, providerSessionId, deliveryId) as { messageId?: unknown } | undefined;
    return typeof row?.messageId === 'string' && row.messageId.trim() ? row.messageId.trim() : null;
  }

  /** Persist a binding from `(providerId, providerSessionId, deliveryId)` to wire `messageId`. */
  writeProviderDeliveryMessageId(
    input: ProviderDeliveryMessageIdBindingInput & { messageId: string; now?: number },
  ): void {
    const providerId = input.providerId.trim();
    const providerSessionId = input.providerSessionId.trim();
    const deliveryId = input.deliveryId.trim();
    const messageId = input.messageId.trim();
    if (!providerId || !providerSessionId || !deliveryId || !messageId) return;
    const now = input.now ?? Date.now();
    if (now - this.lastProviderDeliveryPruneAt >= SESSION_COMMAND_LEDGER_PRUNE_INTERVAL_MS) {
      this.lastProviderDeliveryPruneAt = now;
      this.db.prepare('DELETE FROM provider_delivery_message_ids WHERE updated_at < ?')
        .run(now - PROVIDER_DELIVERY_MESSAGE_ID_TTL_MS);
    }
    this.db.prepare(`
      INSERT INTO provider_delivery_message_ids (provider_id, provider_session_id, delivery_id, message_id, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (provider_id, provider_session_id, delivery_id) DO UPDATE SET
        message_id = excluded.message_id,
        updated_at = excluded.updated_at
    `).run(providerId, providerSessionId, deliveryId, messageId, now);
  }

  /**
   * Tombstones written before conversation stamping carry NULL: proof that a
   * message was delivered, never proof of WHICH provider conversation holds it.
   */
  private migrateNonEvictableColumn(): void {
    const columns = this.db.prepare('PRAGMA table_info(queue_entries)').all() as { name?: unknown }[];
    if (!columns.some((column) => String(column.name ?? '') === 'non_evictable')) {
      this.db.exec('ALTER TABLE queue_entries ADD COLUMN non_evictable INTEGER NOT NULL DEFAULT 0');
    }
  }

  private migrateDeliveryConversationColumn(): void {
    const columns = this.db.prepare('PRAGMA table_info(queue_delivery_tombstones)').all() as { name?: unknown }[];
    if (!columns.some((column) => String(column.name ?? '') === 'provider_conversation_key')) {
      this.db.exec('ALTER TABLE queue_delivery_tombstones ADD COLUMN provider_conversation_key TEXT');
    }
  }

  private migrateCronDispatchLedgerColumns(): void {
    const columns = this.db.prepare('PRAGMA table_info(cron_dispatch_ledger)').all() as { name?: unknown }[];
    const names = new Set(columns.map((column) => String(column.name ?? '')));
    if (!names.has('state')) {
      this.db.exec("ALTER TABLE cron_dispatch_ledger ADD COLUMN state TEXT NOT NULL DEFAULT 'accepted'");
    }
    if (!names.has('detail')) {
      this.db.exec('ALTER TABLE cron_dispatch_ledger ADD COLUMN detail TEXT');
    }
    if (!names.has('updated_at')) {
      this.db.exec('ALTER TABLE cron_dispatch_ledger ADD COLUMN updated_at INTEGER');
    }
  }

  /**
   * The provider conversation the named session holds at the moment a delivery
   * is recorded. Runtime epochs are relabeled across same-instance relaunches
   * (see rebindRecipientRuntimeEpoch) and cannot tell a resumed conversation
   * from a reset one; this stamp is written once and never relabeled. Unknown
   * (no live record, or the provider has not reported its id yet) stays NULL,
   * which never proves a conversation.
   */
  private deliveryConversationKey(sessionName: string): string | null {
    try {
      return resolveTransportConversationKey(getSession(sessionName)) ?? null;
    } catch {
      return null;
    }
  }

  private migrateSupervisionReferenceColumn(): void {
    const columns = this.db.prepare('PRAGMA table_info(queue_entries)').all() as { name?: unknown }[];
    if (!columns.some((column) => String(column.name ?? '') === 'supervision_reference_json')) {
      this.db.exec('ALTER TABLE queue_entries ADD COLUMN supervision_reference_json TEXT');
    }
  }

  /**
   * Bounded migration for databases written before recipient identity existed.
   *
   * A queue row is addressed to a RUNTIME, not to a name. Existing rows carry no
   * identity, so they are left NULL and quarantined by `queueBelongsTo` below --
   * never handed to a session that merely reuses the name. Adding the columns is
   * idempotent, so repeated daemon starts are a no-op.
   */
  private migrateRecipientIdentityColumns(): void {
    const tables = ['queue_meta', 'queue_entries', 'queue_private_material', 'queue_delivery_tombstones', 'queue_cancellation_tombstones'];
    for (const table of tables) {
      const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name?: unknown }[];
      const present = new Set(columns.map((column) => String(column.name ?? '')));
      for (const column of ['recipient_session_instance_id', 'recipient_runtime_epoch']) {
        if (present.has(column)) continue;
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
      }
    }
  }

  mutateSafely<T>(
    sessionNameInput: string,
    source: string,
    mutation: () => T,
  ): QueueSafeMutationResult<T> {
    try {
      return { ok: true, result: mutation() };
    } catch (err) {
      const diagnostic = safeSqliteDiagnostic(err);
      return {
        ok: false,
        snapshot: this.readSnapshotSafely(sessionNameInput, source),
        diagnostic,
      };
    }
  }

  /** The native runtime epoch is intentionally NOT a read key: /clear and
   * daemon restore recreate it. Logical instance + known scope are the owner. */
  readSessionSystemContracts(sessionName: string, instance: string, owner: string): Map<string,string> {
    const live = getSession(sessionName);
    if (live?.sessionInstanceId && live.sessionInstanceId !== instance) return new Map();
    const rows = this.db.prepare(`SELECT contract_id AS id, body FROM session_system_contracts
      WHERE session_name = ? AND session_instance_id = ? AND owner_key = ?`).all(sessionName,instance,owner) as Array<{id:string;body:string}>;
    return new Map(rows.map(row => [row.id,row.body]));
  }

  /** Registration/replacement/withdrawal is atomic and durable BEFORE provider
   * admission. An old runtime may not resurrect a withdrawn registration. */
  writeSessionSystemContracts(sessionName: string, instance: string, owner: string,
    epoch: string | undefined, contracts: ReadonlyArray<{contractId:string;body:string}>): void {
    const live = getSession(sessionName);
    if (live && (live.sessionInstanceId !== instance || epoch && live.runtimeEpoch !== epoch)) {
      throw new Error('System contract registration belongs to a replaced session runtime');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const contract of contracts) {
        if (contract.body.trim()) this.db.prepare(`INSERT INTO session_system_contracts
          (session_name,session_instance_id,owner_key,contract_id,body) VALUES (?,?,?,?,?)
          ON CONFLICT(session_name,session_instance_id,owner_key,contract_id) DO UPDATE SET body=excluded.body`)
          .run(sessionName,instance,owner,contract.contractId,contract.body);
        else this.db.prepare(`DELETE FROM session_system_contracts WHERE session_name = ?
          AND session_instance_id = ? AND owner_key = ? AND contract_id = ?`)
          .run(sessionName,instance,owner,contract.contractId);
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  private deleteSessionQueueStateRows(sessionName: string): Omit<DiscardTransportQueueStateResult, 'rebound'> {
    this.clearMemoryAuthorities(sessionName);
    return {
      queueEntries: Number(this.db.prepare('DELETE FROM queue_entries WHERE session_name = ?').run(sessionName).changes ?? 0),
      privateMaterials: Number(this.db.prepare('DELETE FROM queue_private_material WHERE session_name = ?').run(sessionName).changes ?? 0),
      deliveryTombstones: Number(this.db.prepare('DELETE FROM queue_delivery_tombstones WHERE session_name = ?').run(sessionName).changes ?? 0),
      cancellationTombstones: Number(this.db.prepare('DELETE FROM queue_cancellation_tombstones WHERE session_name = ?').run(sessionName).changes ?? 0),
      queueMeta: Number(this.db.prepare('DELETE FROM queue_meta WHERE session_name = ?').run(sessionName).changes ?? 0),
    };
  }

  /**
   * Last-resort self-healing for a reusable session name whose durable queue is
   * owned by a different canonical recipient. We still never hand the old rows
   * to the new runtime; instead we drop that session's queue authority and, when
   * possible, immediately bind an empty queue to the current recipient so future
   * sends/reconnects cannot stay wedged on the stale owner.
   */
  discardSessionQueueState(
    sessionNameInput: string,
    recipient?: QueueRecipientIdentity | null,
    now = Date.now(),
  ): DiscardTransportQueueStateResult {
    const sessionName = normalizeSessionName(sessionNameInput);
    const bound = normalizeQueueRecipient(recipient);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const discarded = this.deleteSessionQueueStateRows(sessionName);
      if (bound) {
        this.db.prepare(`
          INSERT INTO queue_meta (
            session_name, queue_epoch, queue_authority_id, pending_message_version, next_ordinal, updated_at,
            recipient_session_instance_id, recipient_runtime_epoch
          ) VALUES (?, ?, ?, 1, 0, ?, ?, ?)
        `).run(sessionName, randomUUID(), randomUUID(), now, bound.sessionInstanceId, bound.runtimeEpoch);
      }
      this.db.exec('COMMIT');
      return { ...discarded, rebound: Boolean(bound) };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private ensureMeta(
    sessionName: string,
    now = Date.now(),
    recipient?: QueueRecipientIdentity | null,
  ): { queueEpoch: string; queueAuthorityId: string; pendingMessageVersion: number; nextOrdinal: number } {
    const session = normalizeSessionName(sessionName);
    const bound = normalizeQueueRecipient(recipient);
    const existing = this.db.prepare(`
      SELECT queue_epoch AS queueEpoch, queue_authority_id AS queueAuthorityId,
        pending_message_version AS pendingMessageVersion, next_ordinal AS nextOrdinal,
        recipient_session_instance_id AS recipientSessionInstanceId,
        recipient_runtime_epoch AS recipientRuntimeEpoch
      FROM queue_meta WHERE session_name = ?
    `).get(session) as {
      queueEpoch: string; queueAuthorityId: string; pendingMessageVersion: number; nextOrdinal: number;
      recipientSessionInstanceId?: string | null; recipientRuntimeEpoch?: string | null;
    } | undefined;
    if (existing) {
      // Adopt an identity only for a row that has none (a legacy row, or one
      // minted before the recipient was known). An existing DIFFERENT identity is
      // not overwritten here -- startup/recovery may discard that stale queue,
      // but ordinary metadata reads must not silently drain another runtime.
      if (bound && !existing.recipientSessionInstanceId && !existing.recipientRuntimeEpoch) {
        this.db.prepare(`
          UPDATE queue_meta SET recipient_session_instance_id = ?, recipient_runtime_epoch = ?, updated_at = ?
          WHERE session_name = ?
        `).run(bound.sessionInstanceId, bound.runtimeEpoch, now, session);
      }
      return existing;
    }
    const meta = {
      queueEpoch: randomUUID(),
      queueAuthorityId: randomUUID(),
      pendingMessageVersion: 0,
      nextOrdinal: 0,
    };
    this.db.prepare(`
      INSERT INTO queue_meta (
        session_name, queue_epoch, queue_authority_id, pending_message_version, next_ordinal, updated_at,
        recipient_session_instance_id, recipient_runtime_epoch
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      session, meta.queueEpoch, meta.queueAuthorityId, meta.pendingMessageVersion, meta.nextOrdinal, now,
      bound?.sessionInstanceId ?? null, bound?.runtimeEpoch ?? null,
    );
    return meta;
  }

  private bumpVersion(sessionName: string, now = Date.now()): { queueEpoch: string; queueAuthorityId: string; pendingMessageVersion: number } {
    this.ensureMeta(sessionName, now);
    this.db.prepare(`
      UPDATE queue_meta
      SET pending_message_version = pending_message_version + 1, updated_at = ?
      WHERE session_name = ?
    `).run(now, sessionName);
    const meta = this.ensureMeta(sessionName, now);
    return {
      queueEpoch: meta.queueEpoch,
      queueAuthorityId: meta.queueAuthorityId,
      pendingMessageVersion: meta.pendingMessageVersion,
    };
  }

  enqueue(input: EnqueueTransportQueueEntryInput): QueueSnapshot {
    return this.enqueueWithCapacityEviction(input).queueSnapshot;
  }

  enqueueWithCapacityEviction(
    input: EnqueueTransportQueueEntryInput,
    evictClientMessageIdInput?: string,
  ): EnqueueTransportQueueEntryResult {
    const sessionName = normalizeSessionName(input.sessionName);
    const now = nowMs(input.now);
    const clientMessageId = input.clientMessageId?.trim() || randomUUID();
    const evictClientMessageId = evictClientMessageIdInput?.trim() || undefined;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const recipient = normalizeQueueRecipient(input.recipient);
      let meta = this.ensureMeta(sessionName, now, recipient);
      this.db.prepare('DELETE FROM queue_cancellation_tombstones WHERE created_at < ?')
        .run(now - QUEUE_CANCELLATION_TOMBSTONE_TTL_MS);
      // Deletion may overtake the async send path even though the browser put
      // the frames on one socket in order. The tombstone is the durable winner
      // of that race: a late callback with the SAME message id must not recreate
      // work the user already cancelled.
      // Cancellation belongs to the stable logical session instance, not one
      // transient runtime generation. A late callback from the epoch that was
      // just rotated out must not resurrect the same clientMessageId. A reused
      // session name has a different sessionInstanceId and never matches.
      const cancellationGate = recipient
        ? {
            sql: '(recipient_session_instance_id IS ? AND recipient_runtime_epoch IS NOT NULL)',
            params: [recipient.sessionInstanceId],
          }
        : this.recipientPredicate(null);
      const cancelled = this.db.prepare(`
        SELECT 1 FROM queue_cancellation_tombstones
        WHERE session_name = ? AND client_message_id = ? AND ${cancellationGate.sql}
        LIMIT 1
      `).get(sessionName, clientMessageId, ...cancellationGate.params);
      if (cancelled) {
        this.db.exec('COMMIT');
        return { queueSnapshot: this.readSnapshot(sessionName, 'enqueue_cancelled'), cancelled: true };
      }
      const metaRecipient = this.db.prepare(`
        SELECT recipient_session_instance_id AS sessionInstanceId
        FROM queue_meta WHERE session_name = ?
      `).get(sessionName) as { sessionInstanceId?: string | null } | undefined;
      if (recipient && metaRecipient?.sessionInstanceId
        && metaRecipient.sessionInstanceId !== recipient.sessionInstanceId) {
        // A same-name replacement must not enter the old aggregate or be stuck
        // forever behind it. Drop the stale queue state and continue with a
        // freshly-bound empty queue for the current recipient. This may lose old
        // queued rows/tombstones for this session name, but never delivers them
        // to the wrong runtime.
        this.deleteSessionQueueStateRows(sessionName);
        meta = this.ensureMeta(sessionName, now, recipient);
      }
      // Cron executions are identified by `cron:<scheduleId>:...`. A busy
      // target may receive many fires before becoming idle; retain only the
      // newest pending fire for each schedule and drop superseded private material.
      // This is durable, so the rule also holds across a daemon restart.
      const cronSchedule = extractCronScheduleId(input.commandId);
      let preservedNonEvictable = Boolean(input.nonEvictable || cronSchedule);
      const supersededCronCommandIds: string[] = [];
      const supersededCronClientMessageIds: string[] = [];
      const supersededCronEntries: Array<{ clientMessageId: string; commandId: string }> = [];
      if (cronSchedule) {
        const incomingOrder = typeof input.cronOrder === 'number' && Number.isFinite(input.cronOrder)
          ? input.cronOrder
          : now;
        const existingCronRows = this.db.prepare(`
          SELECT
            e.client_message_id AS clientMessageId,
            e.command_id AS commandId,
            e.created_at AS createdAt,
            CASE WHEN json_valid(p.material_json) THEN json_extract(p.material_json, '$.cronOrder') END AS cronOrder
          FROM queue_entries e
          LEFT JOIN queue_private_material p
            ON p.session_name = e.session_name AND p.client_message_id = e.client_message_id
          WHERE e.session_name = ? AND e.status = 'queued'
            AND e.command_id LIKE ?
        `).all(sessionName, `cron:${cronSchedule}:%`) as Array<{
          clientMessageId: string;
          commandId: string | null;
          createdAt: number;
          cronOrder: number | null;
        }>;
        const hasNewerQueued = existingCronRows.some((row) => {
          const existingOrder = typeof row.cronOrder === 'number' && Number.isFinite(row.cronOrder)
            ? row.cronOrder
            : row.createdAt;
          return existingOrder > incomingOrder;
        });
        if (hasNewerQueued) {
          this.db.exec('COMMIT');
          return {
            queueSnapshot: this.readSnapshot(sessionName, 'enqueue'),
            staleCronSuperseded: true,
          };
        }
        if (existingCronRows.length > 0) {
          this.db.prepare(`
            UPDATE queue_entries
            SET status = 'expired', failure_reason = 'expired', drop_reason = 'superseded',
              handoff_id = NULL, handoff_started_at = NULL, handoff_expires_at = NULL, updated_at = ?
            WHERE session_name = ? AND status = 'queued'
              AND command_id LIKE ?
          `).run(now, sessionName, `cron:${cronSchedule}:%`);
          for (const row of existingCronRows) {
            this.db.prepare('DELETE FROM queue_private_material WHERE session_name = ? AND client_message_id = ?')
              .run(sessionName, row.clientMessageId);
            supersededCronClientMessageIds.push(row.clientMessageId);
            if (row.commandId) {
              supersededCronCommandIds.push(row.commandId);
              supersededCronEntries.push({ clientMessageId: row.clientMessageId, commandId: row.commandId });
            }
          }
        }
      }
      let effectiveEvictClientMessageId: string | undefined;
      if (evictClientMessageId && evictClientMessageId === clientMessageId) {
        effectiveEvictClientMessageId = evictClientMessageId;
        const existingSameId = this.db.prepare(`
          SELECT non_evictable AS nonEvictable
          FROM queue_entries
          WHERE session_name = ? AND client_message_id = ?
          LIMIT 1
        `).get(sessionName, effectiveEvictClientMessageId) as { nonEvictable?: number } | undefined;
        if (Number(existingSameId?.nonEvictable ?? 0) === 1) {
          preservedNonEvictable = true;
        }
        this.db.prepare('DELETE FROM queue_entries WHERE session_name = ? AND client_message_id = ?').run(sessionName, effectiveEvictClientMessageId);
        this.db.prepare('DELETE FROM queue_private_material WHERE session_name = ? AND client_message_id = ?').run(sessionName, effectiveEvictClientMessageId);
      } else {
        const liveCountRow = this.db.prepare(`
          SELECT COUNT(*) AS cnt
          FROM queue_entries
          WHERE session_name = ? AND status IN ('queued', 'handoff_inflight', 'dispatching')
        `).get(sessionName) as { cnt?: number } | undefined;
        const liveCount = Number(liveCountRow?.cnt ?? 0);
        const capReached = Boolean(
          evictClientMessageId
          || (input.maxPendingEntries !== undefined && liveCount >= input.maxPendingEntries),
        );
        if (capReached) {
          if (input.preserveExistingOnFull) {
            this.db.exec('COMMIT');
            return { queueSnapshot: this.readSnapshot(sessionName, 'enqueue'), capacityExhausted: true };
          }
          if (evictClientMessageId) {
            const candidate = this.db.prepare(`
              SELECT non_evictable AS nonEvictable
              FROM queue_entries
              WHERE session_name = ? AND client_message_id = ? AND status = 'queued'
              LIMIT 1
            `).get(sessionName, evictClientMessageId) as { nonEvictable?: number } | undefined;
            if (candidate && Number(candidate.nonEvictable ?? 0) === 0) {
              effectiveEvictClientMessageId = evictClientMessageId;
            }
          }
          if (!effectiveEvictClientMessageId) {
            const oldestEvictable = this.db.prepare(`
              SELECT client_message_id AS clientMessageId
              FROM queue_entries
              WHERE session_name = ? AND status = 'queued' AND non_evictable = 0
              ORDER BY ordinal ASC, created_at ASC, client_message_id ASC
              LIMIT 1
            `).get(sessionName) as { clientMessageId?: string } | undefined;
            if (oldestEvictable?.clientMessageId) {
              effectiveEvictClientMessageId = oldestEvictable.clientMessageId;
            } else {
              this.db.exec('COMMIT');
              return { queueSnapshot: this.readSnapshot(sessionName, 'enqueue'), capacityExhausted: true };
            }
          }
          this.db.prepare('DELETE FROM queue_entries WHERE session_name = ? AND client_message_id = ? AND non_evictable = 0').run(sessionName, effectiveEvictClientMessageId);
          this.db.prepare('DELETE FROM queue_private_material WHERE session_name = ? AND client_message_id = ?').run(sessionName, effectiveEvictClientMessageId);
        }
      }
      const ordinal = meta.nextOrdinal;
      this.db.prepare('UPDATE queue_meta SET next_ordinal = next_ordinal + 1, updated_at = ? WHERE session_name = ?').run(now, sessionName);
      this.db.prepare(`
        INSERT INTO queue_entries (
          session_name, client_message_id, command_id, text, status, placement, ordinal,
          created_at, updated_at, activity_generation, replaces_client_message_id, private_material_ref,
          supervision_reference_json, non_evictable, recipient_session_instance_id, recipient_runtime_epoch
        ) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        sessionName,
        clientMessageId,
        input.commandId?.trim() || null,
        input.text,
        input.placement ?? 'normal',
        ordinal,
        now,
        now,
        input.activityGeneration === undefined ? null : String(input.activityGeneration),
        input.replacesClientMessageId?.trim() || null,
        input.privateMaterialJson === undefined ? null : clientMessageId,
        input.supervisionReference ? JSON.stringify(input.supervisionReference) : null,
        preservedNonEvictable ? 1 : 0,
        recipient?.sessionInstanceId ?? null,
        recipient?.runtimeEpoch ?? null,
      );
      let extractedAuthorities: RamQueueAuthorities | undefined;
      if (input.privateMaterialJson !== undefined) {
        const extracted = this.extractAuthoritiesForRam(input.privateMaterialJson, input.authorityIssueSeq);
        extractedAuthorities = extracted.authorities;
        this.db.prepare(`
          INSERT OR REPLACE INTO queue_private_material (
            session_name, client_message_id, material_json, updated_at,
            recipient_session_instance_id, recipient_runtime_epoch
          ) VALUES (?, ?, ?, ?, ?, ?)
        `).run(
          sessionName, clientMessageId, extracted.sanitizedJson, now,
          recipient?.sessionInstanceId ?? null, recipient?.runtimeEpoch ?? null,
        );
      }
      const version = this.bumpVersion(sessionName, now);
      this.db.exec('COMMIT');
      if (effectiveEvictClientMessageId) this.clearMemoryAuthorities(sessionName, effectiveEvictClientMessageId);
      if (input.privateMaterialJson !== undefined) {
        const ramKey = this.authorityKey(sessionName, clientMessageId, recipient);
        if (extractedAuthorities) this.memoryAuthorities.set(ramKey, extractedAuthorities);
        else this.memoryAuthorities.delete(ramKey);
      }
      return {
        queueSnapshot: this.readSnapshot(sessionName, 'enqueue', version),
        ...(effectiveEvictClientMessageId && effectiveEvictClientMessageId !== clientMessageId
          ? {
              dropSnapshot: this.readSnapshot(sessionName, 'drop', { ...version, dropReason: 'capacity_evicted' }),
              evictedClientMessageId: effectiveEvictClientMessageId,
            }
          : {}),
        ...(supersededCronCommandIds.length > 0 ? { supersededCronCommandIds } : {}),
        ...(supersededCronClientMessageIds.length > 0 ? { supersededCronClientMessageIds } : {}),
        ...(supersededCronEntries.length > 0 ? { supersededCronEntries } : {}),
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** List durable live rows even when no in-memory runtime/resend holder exists. */
  listLiveQueueSessions(): LiveTransportQueueSession[] {
    const rows = this.db.prepare(`
      SELECT session_name AS sessionName,
        COUNT(*) AS pendingCount,
        MIN(created_at) AS oldestQueuedAt
      FROM queue_entries
      WHERE status IN ('queued', 'handoff_inflight', 'dispatching')
      GROUP BY session_name
      ORDER BY oldestQueuedAt ASC, sessionName ASC
    `).all() as Array<{ sessionName: string; pendingCount: number; oldestQueuedAt: number }>;
    return rows.map((row) => ({
      sessionName: String(row.sessionName),
      pendingCount: Number(row.pendingCount),
      oldestQueuedAt: Number(row.oldestQueuedAt),
    }));
  }

  /** Whether durable queue has strictly queued (not yet dispatched) user entries for a session. */
  hasQueuedEntries(sessionName: string): boolean {
    const row = this.db.prepare(
      `SELECT 1 FROM queue_entries WHERE session_name = ? AND status = 'queued' LIMIT 1`,
    ).get(sessionName);
    return Boolean(row);
  }

  /** Session names with active mid-dispatch rows (`handoff_inflight` or `dispatching`). */
  listActiveDispatchSessionNames(): string[] {
    const rows = this.db.prepare(
      `SELECT DISTINCT session_name AS sessionName FROM queue_entries WHERE status IN ('handoff_inflight', 'dispatching')`,
    ).all() as Array<{ sessionName: string }>;
    return rows.map((row) => String(row.sessionName));
  }

  /** Sessions with any durable rows, including terminal failures left by a
   * crashed test/runtime. The lifecycle sweep uses this to quarantine an
   * ownerless session's complete row set, not only its still-live messages. */
  listQueueSessionsForReconciliation(): LiveTransportQueueSession[] {
    const rows = this.db.prepare(`
      SELECT session_name AS sessionName,
        COUNT(*) AS pendingCount,
        MIN(created_at) AS oldestQueuedAt
      FROM queue_entries
      GROUP BY session_name
      ORDER BY oldestQueuedAt ASC, sessionName ASC
    `).all() as Array<{ sessionName: string; pendingCount: number; oldestQueuedAt: number }>;
    return rows.map((row) => ({
      sessionName: String(row.sessionName),
      pendingCount: Number(row.pendingCount),
      oldestQueuedAt: Number(row.oldestQueuedAt),
    }));
  }

  /**
   * Move stale Brain→agent delegation rows to a terminal failed state. The
   * returned rows let the caller emit one sender notice; terminal state makes
   * the operation idempotent across every periodic sweep and restart.
   */
  expireStaleDelegationEntries(
    now = Date.now(),
    thresholdMs = transportQueueStaleThresholdMs(process.env),
  ): StaleDelegationQueueEntry[] {
    const cutoff = now - Math.max(1_000, thresholdMs);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.db.prepare(`
        SELECT session_name AS sessionName, client_message_id AS clientMessageId,
          created_at AS createdAt, text
        FROM queue_entries
        WHERE status = 'queued' AND created_at < ?
          AND text LIKE '<imcodes-agent-delegation-sender-v1>%'
          AND (command_id IS NULL OR command_id NOT LIKE 'cron:%')
        ORDER BY created_at ASC
      `).all(cutoff) as unknown as StaleDelegationQueueEntry[];
      if (rows.length > 0) {
        this.db.prepare(`
          UPDATE queue_entries
          SET status = 'expired', failure_reason = 'expired', drop_reason = 'stale_expired',
            handoff_id = NULL, handoff_started_at = NULL, handoff_expires_at = NULL, updated_at = ?
          WHERE status = 'queued' AND created_at < ?
            AND text LIKE '<imcodes-agent-delegation-sender-v1>%'
            AND (command_id IS NULL OR command_id NOT LIKE 'cron:%')
        `).run(now, cutoff);
        for (const row of rows) {
          this.db.prepare('DELETE FROM queue_private_material WHERE session_name = ? AND client_message_id = ?')
            .run(row.sessionName, row.clientMessageId);
        }
        const sessions = [...new Set(rows.map((row) => row.sessionName))];
        for (const sessionName of sessions) this.bumpVersion(sessionName, now);
      }
      this.db.exec('COMMIT');
      return rows;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Attach daemon-known authority to a legacy row by its deterministic message
   * id. Existing different authority is never overwritten.
   */
  attachSupervisionReference(
    sessionNameInput: string,
    clientMessageIdInput: string,
    reference: QueueSupervisionReference,
    now = Date.now(),
  ): boolean {
    const sessionName = normalizeSessionName(sessionNameInput);
    const clientMessageId = requireNonEmpty(clientMessageIdInput.trim(), 'clientMessageId');
    const encoded = JSON.stringify(reference);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db.prepare(`
        SELECT supervision_reference_json AS supervisionReferenceJson
        FROM queue_entries WHERE session_name = ? AND client_message_id = ?
      `).get(sessionName, clientMessageId) as { supervisionReferenceJson?: string | null } | undefined;
      if (!existing) {
        this.db.exec('COMMIT');
        return false;
      }
      if (existing.supervisionReferenceJson && existing.supervisionReferenceJson !== encoded) {
        throw new Error('transport queue supervision reference mismatch');
      }
      if (!existing.supervisionReferenceJson) {
        this.db.prepare(`
          UPDATE queue_entries SET supervision_reference_json = ?, updated_at = ?
          WHERE session_name = ? AND client_message_id = ? AND supervision_reference_json IS NULL
        `).run(encoded, now, sessionName, clientMessageId);
        this.bumpVersion(sessionName, now);
      }
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  edit(
    sessionNameInput: string,
    clientMessageIdInput: string,
    text: string,
    now = Date.now(),
    /**
     * Freshly computed dispatch material for the NEW text. Absent ⇒ the edit
     * references no alias and the entry is delivered verbatim.
     */
    replacement?: { providerText?: string; aliasAudit?: unknown; targetMachineNodeId?: string; messagePreamble?: string },
  ): QueueSnapshot {
    const sessionName = normalizeSessionName(sessionNameInput);
    const clientMessageId = requireNonEmpty(clientMessageIdInput.trim(), 'clientMessageId');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.ensureMeta(sessionName, now);
      this.db.prepare(`
        UPDATE queue_entries SET text = ?, updated_at = ? WHERE session_name = ? AND client_message_id = ?
      `).run(text, now, sessionName, clientMessageId);
      // RV-B (clear-on-edit): an edit is fresh verbatim user text with no
      // attached alias resolution — the runtime drops the in-memory
      // `providerText`/`messagePreamble`. Rewrite the persisted private material
      // to the new text and STRIP the now-stale expanded alias value + preamble,
      // so a restart before re-delivery cannot rehydrate the old secret (and
      // cannot deliver the old expansion with the new text).
      this.rewritePrivateMaterialTextStrippingSecrets(sessionName, clientMessageId, text, now, replacement);
      const version = this.bumpVersion(sessionName, now);
      this.db.exec('COMMIT');
      return this.readSnapshot(sessionName, 'edit', version);
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * RV-B helper: when a queued entry's text is edited, its private dispatch
   * material must forget the previous alias expansion. Load the existing
   * material row (if any), replace its `text`, and delete the secret
   * `providerText`/`messagePreamble` keys, then persist it back. No-op when no
   * material row exists. Must run inside the caller's transaction.
   */
  private rewritePrivateMaterialTextStrippingSecrets(
    sessionName: string,
    clientMessageId: string,
    text: string,
    now: number,
    replacement?: { providerText?: string; aliasAudit?: unknown; targetMachineNodeId?: string; messagePreamble?: string },
  ): void {
    const row = this.db.prepare(`
      SELECT material_json AS materialJson
      FROM queue_private_material
      WHERE session_name = ? AND client_message_id = ?
    `).get(sessionName, clientMessageId) as { materialJson?: string } | undefined;
    const existingJson = readString(row?.materialJson);
    if (!existingJson) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(existingJson) as Record<string, unknown>;
    } catch {
      // Corrupt material for an edited entry is safest dropped: the projection
      // `text` is lossless, so rehydrate falls back to it (never a stale secret).
      this.db.prepare('DELETE FROM queue_private_material WHERE session_name = ? AND client_message_id = ?').run(sessionName, clientMessageId);
      return;
    }
    const existingPreamble = typeof parsed.messagePreamble === 'string' ? parsed.messagePreamble : undefined;
    const existingRawNodeId = typeof parsed.targetMachineNodeId === 'string' ? parsed.targetMachineNodeId.trim() : '';
    const existingTargetNodeId = (isControlledNodeId(existingRawNodeId) ? existingRawNodeId : undefined)
      ?? extractTargetMachineNodeIdFromPreamble(existingPreamble);
    const existingTargetPreamble = extractTargetMachinePreamble(existingPreamble);

    // Always drop the previous expansion first: it belongs to the old text, and
    // a restart before re-delivery must never rehydrate that secret. Anything
    // written back below was computed from the NEW text or preserved target.
    delete parsed.providerText;
    delete parsed.messagePreamble;
    delete parsed.aliasAudit;
    delete parsed.targetMachineNodeId;
    delete parsed.quickCollabWakeupCoverage;
    this.stripRamAuthorityFields(parsed);
    parsed.text = text;
    if (replacement?.providerText != null) parsed.providerText = replacement.providerText;
    if (replacement?.aliasAudit) parsed.aliasAudit = replacement.aliasAudit;
    const nextTargetNodeId = replacement?.targetMachineNodeId ?? existingTargetNodeId;
    const nextTargetPreamble = extractTargetMachinePreamble(replacement?.messagePreamble)
      ?? existingTargetPreamble
      ?? (nextTargetNodeId ? buildTargetMachinePreamble({ nodeId: nextTargetNodeId }) : undefined);
    if (nextTargetNodeId) parsed.targetMachineNodeId = nextTargetNodeId;
    if (nextTargetPreamble) parsed.messagePreamble = nextTargetPreamble;
    // This row was selected above, so update it in place. SQLite REPLACE is a
    // delete+insert and would reset its recipient columns to NULL, splitting an
    // otherwise owner-bound queue and making the fail-closed projection hide
    // every pending entry after an edit.
    this.db.prepare(`
      UPDATE queue_private_material SET material_json = ?, updated_at = ?
      WHERE session_name = ? AND client_message_id = ?
    `).run(JSON.stringify(parsed), now, sessionName, clientMessageId);
  }

  markHandoffInFlight(
    sessionNameInput: string,
    clientMessageIds: string[],
    leaseMs = 60_000,
    now = Date.now(),
    recipient?: QueueRecipientIdentity | null,
  ): HandoffTransportQueueEntry[] {
    const sessionName = normalizeSessionName(sessionNameInput);
    if (clientMessageIds.length === 0) return [];
    const caller = normalizeQueueRecipient(recipient);
    // A caller that proves an identity leases ONLY rows addressed to it; a caller
    // that proves none leases only rows that carry none (legacy). Identity-bound
    // work is therefore never handed to an unproven caller, and legacy rows are
    // never handed to a new instance. Unleased ids make the drain abort, because
    // the caller compares leased.length against what it requested. The row filter
    // in the UPDATE below is the single enforcement point; a meta-level pre-check
    // here would be fully masked by it, i.e. redundant rather than defence.
    const handoffId = randomUUID();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.ensureMeta(sessionName, now, caller);
      this.db.prepare('DELETE FROM queue_cancellation_tombstones WHERE created_at < ?')
        .run(now - QUEUE_CANCELLATION_TOMBSTONE_TTL_MS);
      const update = this.db.prepare(`
        UPDATE queue_entries
        SET status = 'handoff_inflight', handoff_id = ?, handoff_started_at = ?, handoff_expires_at = ?,
          handoff_attempt = COALESCE(handoff_attempt, 0) + 1, updated_at = ?
        WHERE session_name = ? AND client_message_id = ? AND status = 'queued'
          AND ${this.recipientPredicate(caller).sql}
      `);
      const gate = this.recipientPredicate(caller).params;
      let changed = 0;
      for (const id of clientMessageIds) {
        changed += Number(update.run(
          handoffId, now, now + leaseMs, now, sessionName, id, ...gate,
        ).changes ?? 0);
      }
      if (changed > 0) this.bumpVersion(sessionName, now);
      const rows = this.readRows(sessionName).filter((entry) => (
        clientMessageIds.includes(entry.clientMessageId)
        && entry.status === 'handoff_inflight'
        && entry.handoffId === handoffId
      ));
      const materialRows = this.db.prepare(`
        SELECT client_message_id AS clientMessageId, material_json AS materialJson
        FROM queue_private_material WHERE session_name = ?
      `).all(sessionName) as Array<{ clientMessageId: string; materialJson: string }>;
      const material = new Map(materialRows.map((row) => [row.clientMessageId, row.materialJson]));
      this.db.exec('COMMIT');
      return rows.map((entry) => ({
        entry: buildQueueProjectionEntry(entry),
        handoffId,
        ...(material.get(entry.clientMessageId) ? { privateMaterialJson: material.get(entry.clientMessageId) } : {}),
      }));
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Return one failed active-turn append reservation to the ordinary queue.
   * The handoff id is mandatory: a late failure from an older request must not
   * release entries already claimed by a newer delivery attempt.
   */
  releaseHandoff(
    sessionNameInput: string,
    handoffIdInput: string,
    clientMessageIds: string[],
    now = Date.now(),
  ): QueueSnapshot {
    const sessionName = normalizeSessionName(sessionNameInput);
    const handoffId = requireNonEmpty(handoffIdInput.trim(), 'handoffId');
    const ids = [...new Set(clientMessageIds.map((id) => id.trim()).filter(Boolean))];
    if (ids.length === 0) return this.readSnapshot(sessionName, 'release_handoff_noop');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.ensureMeta(sessionName, now);
      const update = this.db.prepare(`
        UPDATE queue_entries
        SET status = 'queued', handoff_id = NULL, handoff_started_at = NULL,
          handoff_expires_at = NULL, updated_at = ?
        WHERE session_name = ? AND client_message_id = ?
          AND status = 'handoff_inflight' AND handoff_id = ?
      `);
      let changed = 0;
      for (const id of ids) {
        changed += Number(update.run(now, sessionName, id, handoffId).changes ?? 0);
      }
      const version = changed > 0 ? this.bumpVersion(sessionName, now) : undefined;
      this.db.exec('COMMIT');
      return this.readSnapshot(sessionName, 'release_handoff', version);
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  readPrivateDispatchMaterial(
    sessionNameInput: string,
    clientMessageIdInput: string,
    recipient?: QueueRecipientIdentity | null,
  ): string | undefined {
    const sessionName = normalizeSessionName(sessionNameInput);
    const clientMessageId = requireNonEmpty(clientMessageIdInput.trim(), 'clientMessageId');
    const normalizedRecipient = normalizeQueueRecipient(recipient);
    const gate = this.recipientPredicate(normalizedRecipient);
    const row = this.db.prepare(`
      SELECT material_json AS materialJson
      FROM queue_private_material
      WHERE session_name = ? AND client_message_id = ? AND ${gate.sql}
    `).get(sessionName, clientMessageId, ...gate.params) as { materialJson?: string } | undefined;
    const raw = readString(row?.materialJson);
    if (!raw) return undefined;
    const ramAuthorities = this.memoryAuthorities.get(this.authorityKey(sessionName, clientMessageId, normalizedRecipient));
    if (!ramAuthorities) return raw;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (ramAuthorities.ownerMachineAuthority) parsed[OWNER_MACHINE_AUTHORITY_FIELD] = ramAuthorities.ownerMachineAuthority;
        if (ramAuthorities.sharedMachineAuthority) parsed[SHARED_MACHINE_AUTHORITY_FIELD] = ramAuthorities.sharedMachineAuthority;
        if (typeof ramAuthorities.authorityIssueSeq === 'number') {
          parsed[AUTHORITY_ISSUE_SEQ_FIELD] = ramAuthorities.authorityIssueSeq;
        }
        return JSON.stringify(parsed);
      }
    } catch {
      // Ignore corrupt material JSON.
    }
    return raw;
  }

  private stripRamAuthorityFields(parsed: Record<string, unknown>): void {
    delete parsed[OWNER_MACHINE_AUTHORITY_FIELD];
    delete parsed[SHARED_MACHINE_AUTHORITY_FIELD];
    delete parsed[AUTHORITY_ISSUE_SEQ_FIELD];
  }

  private updatePrivateDispatchPolicy(
    sessionName: string,
    clientMessageId: string,
    recipient: QueueRecipientIdentity | null,
    mutate: (parsed: Record<string, unknown>) => boolean,
  ): void {
    const gate = this.recipientPredicate(normalizeQueueRecipient(recipient));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare(`
        SELECT material_json AS materialJson
        FROM queue_private_material
        WHERE session_name = ? AND client_message_id = ? AND ${gate.sql}
      `).get(sessionName, clientMessageId, ...gate.params) as { materialJson?: string } | undefined;
      const material = readString(row?.materialJson);
      const parsed = material ? JSON.parse(material) as Record<string, unknown> : undefined;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && mutate(parsed)) {
        // Defense in depth: RAM-only authority JWTs and sequence counters must never reach SQLite disk.
        this.stripRamAuthorityFields(parsed);
        this.db.prepare(`UPDATE queue_private_material SET material_json = ? WHERE session_name = ? AND client_message_id = ? AND ${gate.sql}`)
          .run(JSON.stringify(parsed), sessionName, clientMessageId, ...gate.params);
        this.bumpVersion(sessionName);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Projection-only policy change after a definitive native refusal. */
  markAppendFallback(
    sessionName: string, clientMessageId: string, reason: TransportAppendFallbackReason,
    recipient: QueueRecipientIdentity | null = null,
  ): void {
    this.updatePrivateDispatchPolicy(sessionName, clientMessageId, recipient, (parsed) => {
      if (parsed.appendFallbackReason === reason) return false;
      parsed.appendFallbackReason = reason;
      return true;
    });
  }

  /**
   * Downgrade a queued entry in place to ordinary FIFO after an active-turn
   * interactive question blocks its append boundary, preserving its id,
   * ordinal position, authorities, and deduplication tombstones.
   */
  markAskQuestionDeferred(
    sessionName: string,
    clientMessageId: string,
    recipient: QueueRecipientIdentity | null = null,
    options?: { restoreAppendAfterAsk?: boolean; askDeferredInternal?: boolean },
  ): void {
    const restoreAppendAfterAsk = options?.restoreAppendAfterAsk === true;
    const askDeferredInternal = options?.askDeferredInternal === true;
    this.updatePrivateDispatchPolicy(sessionName, clientMessageId, recipient, (parsed) => {
      const nextRestoreAppend = restoreAppendAfterAsk ? true : parsed.restoreAppendAfterAsk;
      const nextInternal = askDeferredInternal ? true : parsed.askDeferredInternal;
      const needsOriginalSnapshot = !Object.prototype.hasOwnProperty.call(parsed, 'askOriginalDeliveryMode');
      if (
        !needsOriginalSnapshot
        && parsed.askQuestionBlocked === true
        && parsed.deliveryMode === undefined
        && parsed.activeTurnDeliveryKind === undefined
        && parsed.restoreAppendAfterAsk === nextRestoreAppend
        && parsed.askDeferredInternal === nextInternal
      ) {
        return false;
      }
      if (needsOriginalSnapshot) {
        parsed.askOriginalDeliveryMode = parsed.deliveryMode ?? null;
        parsed.askOriginalActiveTurnDeliveryKind = parsed.activeTurnDeliveryKind ?? null;
      }
      parsed.askQuestionBlocked = true;
      if (restoreAppendAfterAsk) {
        parsed.restoreAppendAfterAsk = true;
      }
      if (askDeferredInternal) {
        parsed.askDeferredInternal = true;
      }
      delete parsed.deliveryMode;
      delete parsed.activeTurnDeliveryKind;
      return true;
    });
  }

  /**
   * Clear ask-question FIFO deferral on a resolved human queue entry and
   * restore its effective delivery mode (`append` when eligible, `queue` when
   * originally explicit queue, else FIFO) while keeping the immutable original
   * delivery identity snapshots until the queue row terminates so exact retries
   * remain idempotent across fallback and restart. RAM-only authority tokens
   * are never written to SQLite.
   */
  clearAskQuestionDeferred(
    sessionName: string,
    clientMessageId: string,
    options?: { restoreAppendMode?: boolean },
    recipient: QueueRecipientIdentity | null = null,
  ): void {
    const restoreAppendMode = options?.restoreAppendMode === true;
    this.updatePrivateDispatchPolicy(sessionName, clientMessageId, recipient, (parsed) => {
      const hasOriginalSnapshot = Object.prototype.hasOwnProperty.call(parsed, 'askOriginalDeliveryMode');
      const originalDeliveryMode = parsed.askOriginalDeliveryMode;
      const nextDeliveryMode = restoreAppendMode
        ? MEMORY_MCP_SEND_DELIVERY_MODES.APPEND
        : hasOriginalSnapshot && originalDeliveryMode === MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE
          ? MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE
          : parsed.deliveryMode;
      if (
        parsed.askQuestionBlocked === undefined
        && parsed.restoreAppendAfterAsk === undefined
        && parsed.askDeferredInternal === undefined
        && parsed.deliveryMode === nextDeliveryMode
      ) {
        return false;
      }
      delete parsed.askQuestionBlocked;
      delete parsed.restoreAppendAfterAsk;
      delete parsed.askDeferredInternal;
      if (nextDeliveryMode === MEMORY_MCP_SEND_DELIVERY_MODES.APPEND
        || nextDeliveryMode === MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE) {
        parsed.deliveryMode = nextDeliveryMode;
      }
      return true;
    });
  }

  /**
   * Remove only persisted peer-audit queue rows after daemon restart. Their
   * capability/controller authority is memory-only, so replay would be both
   * unauthenticated and surprising. Ordinary queue rows are left byte-for-byte.
   */
  scrubPeerAuditOrphans(sessionNameInput: string, now = Date.now()): string[] {
    const sessionName = normalizeSessionName(sessionNameInput);
    const rows = this.db.prepare(`
      SELECT client_message_id AS clientMessageId, material_json AS materialJson
      FROM queue_private_material
      WHERE session_name = ?
    `).all(sessionName) as Array<{ clientMessageId: string; materialJson: string }>;
    const orphanIds = rows.flatMap((row) => {
      try {
        const material = JSON.parse(row.materialJson) as { peerAudit?: unknown };
        const marker = material.peerAudit;
        if (!marker || typeof marker !== 'object' || Array.isArray(marker)) return [];
        const value = marker as Record<string, unknown>;
        return typeof value.contractVersion === 'string' && typeof value.attemptHash === 'string'
          ? [row.clientMessageId]
          : [];
      } catch {
        return [];
      }
    });
    if (orphanIds.length === 0) return [];

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.ensureMeta(sessionName, now);
      const removeEntry = this.db.prepare('DELETE FROM queue_entries WHERE session_name = ? AND client_message_id = ?');
      const removeMaterial = this.db.prepare('DELETE FROM queue_private_material WHERE session_name = ? AND client_message_id = ?');
      for (const clientMessageId of orphanIds) {
        removeEntry.run(sessionName, clientMessageId);
        removeMaterial.run(sessionName, clientMessageId);
      }
      this.bumpVersion(sessionName, now);
      this.db.exec('COMMIT');
      return orphanIds;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  markMissingPrivateMaterialFailed(sessionNameInput: string, clientMessageIdInput: string, now = Date.now()): QueueSnapshot {
    const sessionName = normalizeSessionName(sessionNameInput);
    const clientMessageId = requireNonEmpty(clientMessageIdInput.trim(), 'clientMessageId');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.ensureMeta(sessionName, now);
      this.db.prepare(`
        UPDATE queue_entries
        SET status = 'failed', failure_reason = 'private_material_missing',
          drop_reason = 'private_material_missing', updated_at = ?
        WHERE session_name = ? AND client_message_id = ?
      `).run(now, sessionName, clientMessageId);
      this.db.prepare('DELETE FROM queue_private_material WHERE session_name = ? AND client_message_id = ?').run(sessionName, clientMessageId);
      const version = this.bumpVersion(sessionName, now);
      this.db.exec('COMMIT');
      return this.readSnapshot(sessionName, 'private_material_missing', { ...version, dropReason: 'private_material_missing' });
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  finalizeSent(sessionNameInput: string, clientMessageIdInput: string, deliveryFrameId: string = randomUUID(), now = Date.now()): QueueSnapshot {
    return this.finalizeSentBatch(sessionNameInput, [clientMessageIdInput], deliveryFrameId, now).snapshot;
  }

  finalizeSentBatch(
    sessionNameInput: string,
    clientMessageIdInputs: string[],
    deliveryFrameId: string = randomUUID(),
    now = Date.now(),
    recipient?: QueueRecipientIdentity | null,
  ): FinalizeTransportQueueSentResult {
    const sessionName = normalizeSessionName(sessionNameInput);
    const clientMessageIds = [...new Set(clientMessageIdInputs.map((id) => id.trim()).filter(Boolean))];
    if (clientMessageIds.length === 0) {
      const snapshot = this.readSnapshot(sessionName, 'finalize_sent_noop');
      return { snapshot, deliveryFacts: [] };
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const meta = this.ensureMeta(sessionName, now);
      // Only the runtime a row is addressed to may record it delivered; a wrong
      // runtime must not tombstone or destroy another instance's work.
      const gate = this.recipientPredicate(normalizeQueueRecipient(recipient));
      const deleteEntry = this.db.prepare(
        `DELETE FROM queue_entries WHERE session_name = ? AND client_message_id = ? AND ${gate.sql}`,
      );
      const deletePrivateMaterial = this.db.prepare(
        `DELETE FROM queue_private_material WHERE session_name = ? AND client_message_id = ? AND ${gate.sql}`,
      );
      const finalized: string[] = [];
      const insertTombstone = this.db.prepare(`
        INSERT OR REPLACE INTO queue_delivery_tombstones (
          session_name, queue_epoch, client_message_id, delivery_frame_id, created_at,
          recipient_session_instance_id, recipient_runtime_epoch, provider_conversation_key
        ) VALUES (?, ?, ?, ?, ?, (
          SELECT recipient_session_instance_id FROM queue_meta WHERE session_name = ?
        ), (
          SELECT recipient_runtime_epoch FROM queue_meta WHERE session_name = ?
        ), ?)
      `);
      const conversationKey = this.deliveryConversationKey(sessionName);
      for (const clientMessageId of clientMessageIds) {
        // Delete first: its row count is the authorization answer. A tombstone is
        // only written for a row this caller was actually entitled to finalize.
        const removed = Number(deleteEntry.run(sessionName, clientMessageId, ...gate.params).changes ?? 0);
        if (removed === 0) continue;
        deletePrivateMaterial.run(sessionName, clientMessageId, ...gate.params);
        insertTombstone.run(
          sessionName, meta.queueEpoch, clientMessageId, deliveryFrameId, now, sessionName, sessionName, conversationKey,
        );
        finalized.push(clientMessageId);
      }
      const version = this.bumpVersion(sessionName, now);
      this.db.exec('COMMIT');
      for (const id of finalized) this.clearMemoryAuthorities(sessionName, id);
      const deliveryFacts = finalized.map((clientMessageId): QueueDeliveryFact => ({
        type: 'transport.queue.delivery',
        sessionName,
        clientMessageId,
        queueEpoch: version.queueEpoch,
        queueAuthorityId: version.queueAuthorityId,
        pendingMessageVersion: version.pendingMessageVersion,
        deliveryFrameId,
        deliveryFrameVersion: version.pendingMessageVersion,
      }));
      return {
        snapshot: this.readSnapshot(sessionName, 'finalize_sent', version),
        deliveryFacts,
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Was this id already delivered IN THE CURRENT EPOCH?
   *
   * queue_epoch is part of the tombstone primary key but was omitted from this
   * lookup, so a tombstone from a previous epoch suppressed a legitimately
   * re-queued message after a reset. The epoch defaults to the session's current
   * one, which is what every caller means.
   */
  /**
   * The queue epoch this session is CURRENTLY on, without minting one.
   *
   * `ensureQueueMeta` creates an epoch as a side effect, which a caller asking
   * "which epoch are we on?" must not do. A delivery record is only meaningful
   * within its own epoch, so a caller comparing epochs needs this exact read.
   */
  currentQueueEpoch(sessionNameInput: string): string | undefined {
    const sessionName = normalizeSessionName(sessionNameInput);
    const row = this.db.prepare(
      'SELECT queue_epoch AS queueEpoch FROM queue_meta WHERE session_name = ?',
    ).get(sessionName) as { queueEpoch?: string } | undefined;
    return row?.queueEpoch?.trim() || undefined;
  }

  /**
   * Record that a DIRECT dispatch reached the provider.
   *
   * `finalizeSent` writes a delivery record only for a message this queue
   * actually held, because its row count is the authorization answer. A direct
   * send has no such row by definition, so acceptance of the most common
   * delivery path left no durable trace at all — and anything asking "did this
   * message get there?" could only ever answer "not yet".
   *
   * This writes the same record for the same reason, keyed by the same epoch,
   * so one question has one answer regardless of which path carried it. It
   * mints no queue state and is idempotent: a replayed or late acceptance for
   * an id already recorded changes nothing.
   */
  recordDirectDelivery(
    sessionNameInput: string,
    clientMessageIdInput: string,
    deliveryFrameId: string = randomUUID(),
    now = Date.now(),
    recipient?: QueueRecipientIdentity | null,
  ): boolean {
    const recorded = this.recordDeliveryTombstone(
      sessionNameInput,
      clientMessageIdInput,
      deliveryFrameId,
      now,
      recipient,
    );
    // Direct dispatch has no handoff row to finalize. Reconcile any stale row
    // left by an older build so the public projection cannot retain a ghost.
    const sessionName = normalizeSessionName(sessionNameInput);
    this.reconcileDeliveredQueueRows(sessionName, now);
    return recorded;
  }

  /**
   * Record provider acceptance before the caller performs follow-up history
   * or queue finalization work. This is intentionally separate from
   * `recordDirectDelivery`: active append/resend dispatches still own a
   * handoff row at this point, and removing it here would make the normal
   * finalize path lose its delivery fact. If the daemon dies after provider
   * acceptance, restart reconciliation sees this tombstone and removes the
   * old row without rehydrating it for a second provider delivery.
   */
  recordDeliveryTombstone(
    sessionNameInput: string,
    clientMessageIdInput: string,
    deliveryFrameId: string = randomUUID(),
    now = Date.now(),
    recipient?: QueueRecipientIdentity | null,
  ): boolean {
    const sessionName = normalizeSessionName(sessionNameInput);
    const clientMessageId = clientMessageIdInput.trim();
    if (!clientMessageId) return false;
    // Establishing the epoch here is correct because this is a WRITE: it is the
    // moment this session first has something durable to say about delivery.
    // Refusing to mint would make acceptance unrecordable for a Brain that has
    // never queued a message -- which is the common case for an idle session,
    // and exactly the one where a direct send needs an acceptance record most.
    //
    // The recipient is carried through deliberately: minting the row without
    // one leaves an identity-less queue that a later recipient-bound operation
    // reads as a mismatch, turning a delivery record into a queue corruption.
    const { queueEpoch } = this.ensureMeta(sessionName, now, recipient);
    this.db.prepare(`
      INSERT OR IGNORE INTO queue_delivery_tombstones (
        session_name, queue_epoch, client_message_id, delivery_frame_id, created_at,
        recipient_session_instance_id, recipient_runtime_epoch, provider_conversation_key
      ) VALUES (?, ?, ?, ?, ?, (
        SELECT recipient_session_instance_id FROM queue_meta WHERE session_name = ?
      ), (
        SELECT recipient_runtime_epoch FROM queue_meta WHERE session_name = ?
      ), ?)
    `).run(
      sessionName, queueEpoch, clientMessageId, deliveryFrameId, now, sessionName, sessionName,
      this.deliveryConversationKey(sessionName),
    );
    return true;
  }

  /**
   * Delete still-pending rows (and their private material) for ids the provider
   * already accepted, bumping the queue version when anything was removed.
   * Callers own the transaction. Returns the ids removed.
   */
  private removeDeliveredQueueRows(sessionName: string, clientMessageIds: string[], now: number): string[] {
    const removed: string[] = [];
    const deleteRow = this.db.prepare(`
      DELETE FROM queue_entries
      WHERE session_name = ? AND client_message_id = ? AND status IN ('queued', 'handoff_inflight')
    `);
    const deleteMaterial = this.db.prepare(
      'DELETE FROM queue_private_material WHERE session_name = ? AND client_message_id = ?',
    );
    for (const id of clientMessageIds) {
      if (Number(deleteRow.run(sessionName, id).changes ?? 0) === 0) continue;
      deleteMaterial.run(sessionName, id);
      removed.push(id);
    }
    if (removed.length > 0) this.bumpVersion(sessionName, now);
    return removed;
  }

  /**
   * Repair ghosts: rows still pending although the current epoch already holds a
   * delivery record for them (left by earlier builds, or by any path that wrote
   * a delivery record without finalizing the row). Returns the removed ids
   * (empty when the queue is consistent). Idempotent and cheap.
   */
  reconcileDeliveredQueueRows(sessionNameInput: string, now = Date.now()): string[] {
    const sessionName = normalizeSessionName(sessionNameInput);
    const ghosts = this.db.prepare(`
      SELECT e.client_message_id AS clientMessageId
      FROM queue_entries e
      JOIN queue_meta m ON m.session_name = e.session_name
      JOIN queue_delivery_tombstones t
        ON t.session_name = e.session_name
       AND t.client_message_id = e.client_message_id
       AND t.queue_epoch = m.queue_epoch
      WHERE e.session_name = ? AND e.status IN ('queued', 'handoff_inflight')
        -- A row created AFTER its id's delivery record is a legitimate re-queue.
        AND e.created_at <= t.created_at
    `).all(sessionName) as Array<{ clientMessageId: string }>;
    if (ghosts.length === 0) return [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const removed = this.removeDeliveredQueueRows(sessionName, ghosts.map((row) => row.clientMessageId), now);
      this.db.exec('COMMIT');
      return removed;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Does the durable queue itself still hold this exact message?
   *
   * `TransportSessionRuntime.send()` answers `queued` for anything it put on
   * the pending path, but that disposition is coarser than it looks: it is also
   * what comes back when the SQLite enqueue THREW (leaving the message in
   * process memory only) and when the enqueue was refused because the message
   * was already cancelled (leaving it nowhere at all). A caller that needs
   * "this will still be delivered after a crash" cannot get that from the
   * return value, so it asks the durable record directly.
   *
   * Only `queued` and `handoff_inflight` qualify. An in-flight handoff is still
   * owned by the queue -- restart restores it to `queued` rather than losing it
   * -- while every other status is terminal for delivery purposes.
   */
  hasDurableQueueAdmission(sessionNameInput: string, clientMessageIdInput: string): boolean {
    const sessionName = normalizeSessionName(sessionNameInput);
    const clientMessageId = clientMessageIdInput.trim();
    if (!clientMessageId) return false;
    const row = this.db.prepare(`
      SELECT 1 FROM queue_entries
      WHERE session_name = ? AND client_message_id = ?
        AND status IN ('queued', 'handoff_inflight')
      LIMIT 1
    `).get(sessionName, clientMessageId);
    return !!row;
  }

  /**
   * Every runtime recipient a message was durably handed to, newest first.
   *
   * Unlike `hasDeliveryTombstone` this is not limited to the current queue
   * epoch: a delivery to a runtime that has since been replaced is exactly the
   * fact a caller needs to tell "reached the live runtime" from "reached a dead
   * one". A tombstone written without a recorded recipient yields
   * `recipient: null` -- proof of delivery, but not of which runtime -- and one
   * written without a known provider conversation yields `conversationKey: null`.
   */
  listDeliveryRecipients(sessionNameInput: string, clientMessageIdInput: string): Array<{
    queueEpoch: string;
    recipient: QueueRecipientIdentity | null;
    /** The provider conversation that received the message; see deliveryConversationKey. */
    conversationKey: string | null;
    deliveredAt: number;
  }> {
    const sessionName = normalizeSessionName(sessionNameInput);
    const clientMessageId = clientMessageIdInput.trim();
    if (!clientMessageId) return [];
    const rows = this.db.prepare(`
      SELECT queue_epoch AS queueEpoch, created_at AS deliveredAt,
        recipient_session_instance_id AS sessionInstanceId, recipient_runtime_epoch AS runtimeEpoch,
        provider_conversation_key AS conversationKey
      FROM queue_delivery_tombstones
      WHERE session_name = ? AND client_message_id = ?
      ORDER BY created_at DESC
    `).all(sessionName, clientMessageId) as Array<{
      queueEpoch?: unknown;
      deliveredAt?: unknown;
      sessionInstanceId?: unknown;
      runtimeEpoch?: unknown;
      conversationKey?: unknown;
    }>;
    return rows.map((row) => {
      const sessionInstanceId = typeof row.sessionInstanceId === 'string' ? row.sessionInstanceId.trim() : '';
      const runtimeEpoch = typeof row.runtimeEpoch === 'string' ? row.runtimeEpoch.trim() : '';
      const conversationKey = typeof row.conversationKey === 'string' ? row.conversationKey.trim() : '';
      return {
        queueEpoch: String(row.queueEpoch ?? ''),
        recipient: sessionInstanceId && runtimeEpoch ? { sessionInstanceId, runtimeEpoch } : null,
        conversationKey: conversationKey || null,
        deliveredAt: Number(row.deliveredAt ?? 0),
      };
    });
  }

  hasDeliveryTombstone(sessionNameInput: string, clientMessageIdInput: string, queueEpochInput?: string): boolean {
    const sessionName = normalizeSessionName(sessionNameInput);
    const clientMessageId = requireNonEmpty(clientMessageIdInput.trim(), 'clientMessageId');
    const queueEpoch = queueEpochInput?.trim() || this.currentQueueEpoch(sessionName);
    if (!queueEpoch) return false;
    const row = this.db.prepare(`
      SELECT 1 FROM queue_delivery_tombstones
      WHERE session_name = ? AND client_message_id = ? AND queue_epoch = ?
      LIMIT 1
    `).get(sessionName, clientMessageId, queueEpoch);
    return !!row;
  }

  /**
   * Forget the delivery record of a message whose turn FAILED before it took effect and is being re-queued (a provider capacity
   * failure retried with backoff). A record left behind would make a restart's rehydrate skip the re-queued row as "already
   * delivered" and lose the turn. Current epoch only; returns whether a record existed.
   */
  clearDeliveryTombstone(sessionNameInput: string, clientMessageIdInput: string): boolean {
    const sessionName = normalizeSessionName(sessionNameInput);
    const clientMessageId = requireNonEmpty(clientMessageIdInput.trim(), 'clientMessageId');
    const queueEpoch = this.currentQueueEpoch(sessionName);
    if (!queueEpoch) return false;
    const removed = this.db.prepare(`
      DELETE FROM queue_delivery_tombstones
      WHERE session_name = ? AND client_message_id = ? AND queue_epoch = ?
    `).run(sessionName, clientMessageId, queueEpoch);
    return Number(removed.changes ?? 0) > 0;
  }

  markDeleted(sessionNameInput: string, clientMessageIdInput: string, now = Date.now()): QueueSnapshot {
    const sessionName = normalizeSessionName(sessionNameInput);
    const clientMessageId = requireNonEmpty(clientMessageIdInput.trim(), 'clientMessageId');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.ensureMeta(sessionName, now);
      this.db.prepare(`
        UPDATE queue_entries SET status = 'deleted', updated_at = ?
        WHERE session_name = ? AND client_message_id = ?
      `).run(now, sessionName, clientMessageId);
      this.db.prepare('DELETE FROM queue_private_material WHERE session_name = ? AND client_message_id = ?').run(sessionName, clientMessageId);
      const version = this.bumpVersion(sessionName, now);
      this.db.exec('COMMIT');
      this.clearMemoryAuthorities(sessionName, clientMessageId);
      return this.readSnapshot(sessionName, 'delete', version);
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  markFailed(
    sessionNameInput: string,
    clientMessageIdInput: string,
    failureReason: QueueFailureReason,
    now = Date.now(),
  ): QueueSnapshot {
    const sessionName = normalizeSessionName(sessionNameInput);
    const clientMessageId = requireNonEmpty(clientMessageIdInput.trim(), 'clientMessageId');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.ensureMeta(sessionName, now);
      this.db.prepare(`
        UPDATE queue_entries SET status = 'failed', failure_reason = ?, updated_at = ?
        WHERE session_name = ? AND client_message_id = ?
      `).run(failureReason, now, sessionName, clientMessageId);
      const version = this.bumpVersion(sessionName, now);
      this.db.exec('COMMIT');
      return this.readSnapshot(sessionName, 'mark_failed', version);
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  retry(
    sessionNameInput: string,
    failedClientMessageIdInput: string,
    input: Omit<EnqueueTransportQueueEntryInput, 'sessionName' | 'replacesClientMessageId'>,
  ): QueueSnapshot {
    const sessionName = normalizeSessionName(sessionNameInput);
    const failedClientMessageId = requireNonEmpty(failedClientMessageIdInput.trim(), 'failedClientMessageId');
    return this.enqueue({
      ...input,
      sessionName,
      replacesClientMessageId: failedClientMessageId,
    });
  }

  dismissFailed(sessionNameInput: string, clientMessageIdInput: string, now = Date.now()): QueueSnapshot {
    const sessionName = normalizeSessionName(sessionNameInput);
    const clientMessageId = requireNonEmpty(clientMessageIdInput.trim(), 'clientMessageId');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.ensureMeta(sessionName, now);
      this.db.prepare(`
        UPDATE queue_entries SET status = 'dismissed', updated_at = ?
        WHERE session_name = ? AND client_message_id = ? AND status IN ('failed', 'expired', 'capacity_evicted', 'cancelled')
      `).run(now, sessionName, clientMessageId);
      this.db.prepare('DELETE FROM queue_private_material WHERE session_name = ? AND client_message_id = ?').run(sessionName, clientMessageId);
      const version = this.bumpVersion(sessionName, now);
      this.db.exec('COMMIT');
      return this.readSnapshot(sessionName, 'dismiss_failed', version);
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Prune terminal failed/expired/capacity_evicted/cancelled rows older than
   * `retentionMs` (plus any orphaned private material rows) and bump
   * `pending_message_version` for each affected session. When `maxSessions` is
   * positive, deletes only up to that many distinct sessions per call in the
   * same transaction so callers can broadcast refreshes without dropping excess
   * sessions (remaining expired rows stay eligible for the next sweep).
   */
  pruneExpiredTerminalEntries(
    now = Date.now(),
    retentionMs = FAILED_QUEUE_ENTRY_RETENTION_MS,
    maxSessions?: number,
  ): { prunedCount: number; sessions: string[] } {
    const safeRetentionMs = Math.max(0, Number.isFinite(retentionMs) ? retentionMs : FAILED_QUEUE_ENTRY_RETENTION_MS);
    const safeMaxSessions = typeof maxSessions === 'number' && Number.isFinite(maxSessions) && maxSessions > 0
      ? Math.trunc(maxSessions)
      : undefined;
    const cutoff = now - safeRetentionMs;
    const statuses = [...FAILED_QUEUE_ENTRY_STATUSES];
    const placeholders = statuses.map(() => '?').join(', ');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const affected = safeMaxSessions !== undefined
        ? this.db.prepare(`
            SELECT DISTINCT session_name AS sessionName
            FROM queue_entries
            WHERE status IN (${placeholders}) AND updated_at <= ?
            ORDER BY session_name ASC
            LIMIT ?
          `).all(...statuses, cutoff, safeMaxSessions) as unknown as Array<{ sessionName: string }>
        : this.db.prepare(`
            SELECT DISTINCT session_name AS sessionName
            FROM queue_entries
            WHERE status IN (${placeholders}) AND updated_at <= ?
            ORDER BY session_name ASC
          `).all(...statuses, cutoff) as unknown as Array<{ sessionName: string }>;
      const sessions = affected.map((row) => row.sessionName);
      if (sessions.length === 0) {
        this.db.exec('COMMIT');
        return { prunedCount: 0, sessions: [] };
      }
      const sessionPlaceholders = sessions.map(() => '?').join(', ');
      const deleted = this.db.prepare(`
        DELETE FROM queue_entries
        WHERE session_name IN (${sessionPlaceholders}) AND status IN (${placeholders}) AND updated_at <= ?
      `).run(...sessions, ...statuses, cutoff);
      for (const sessionName of sessions) {
        this.db.prepare(`
          DELETE FROM queue_private_material
          WHERE session_name = ? AND client_message_id NOT IN (
            SELECT client_message_id FROM queue_entries WHERE session_name = ?
          )
        `).run(sessionName, sessionName);
        this.bumpVersion(sessionName, now);
      }
      this.db.exec('COMMIT');
      return { prunedCount: Number(deleted.changes ?? 0), sessions };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Delete terminal failed/expired/capacity_evicted/cancelled rows (and any
   * orphaned private material) for a single session without touching live
   * `queued` or `handoff_inflight` entries. Bumps `pending_message_version`
   * only when at least one row was deleted.
   */
  clearTerminalFailedEntries(
    sessionNameInput: string,
    now = Date.now(),
  ): { clearedCount: number; snapshot: QueueSnapshot } {
    const sessionName = normalizeSessionName(sessionNameInput);
    const statuses = [...FAILED_QUEUE_ENTRY_STATUSES];
    const placeholders = statuses.map(() => '?').join(', ');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.db.prepare(`
        SELECT client_message_id AS clientMessageId
        FROM queue_entries
        WHERE session_name = ? AND status IN (${placeholders})
      `).all(sessionName, ...statuses) as unknown as Array<{ clientMessageId?: unknown }>;
      const deletedIds = rows
        .map((row) => readString(row.clientMessageId))
        .filter((id): id is string => Boolean(id));
      if (deletedIds.length === 0) {
        this.db.exec('COMMIT');
        return {
          clearedCount: 0,
          snapshot: this.readSnapshot(sessionName, 'clear_terminal_failed_noop'),
        };
      }
      const deleted = this.db.prepare(`
        DELETE FROM queue_entries
        WHERE session_name = ? AND status IN (${placeholders})
      `).run(sessionName, ...statuses);
      this.db.prepare(`
        DELETE FROM queue_private_material
        WHERE session_name = ? AND client_message_id NOT IN (
          SELECT client_message_id FROM queue_entries WHERE session_name = ?
        )
      `).run(sessionName, sessionName);
      const clearedCount = Number(deleted.changes ?? 0);
      const version = clearedCount > 0 ? this.bumpVersion(sessionName, now) : undefined;
      this.db.exec('COMMIT');
      for (const id of deletedIds) this.clearMemoryAuthorities(sessionName, id);
      return {
        clearedCount,
        snapshot: version !== undefined
          ? this.readSnapshot(sessionName, 'clear_terminal_failed', version)
          : this.readSnapshot(sessionName, 'clear_terminal_failed_noop'),
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  cleanup(sessionNameInput: string, now = Date.now()): QueueSnapshot {
    const sessionName = normalizeSessionName(sessionNameInput);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.ensureMeta(sessionName, now);
      this.db.prepare(`
        DELETE FROM queue_entries
        WHERE session_name = ? AND status IN ('sent', 'deleted', 'dismissed', 'session_removed')
      `).run(sessionName);
      this.db.prepare(`
        DELETE FROM queue_private_material
        WHERE session_name = ? AND client_message_id NOT IN (
          SELECT client_message_id FROM queue_entries WHERE session_name = ?
        )
      `).run(sessionName, sessionName);
      const version = this.bumpVersion(sessionName, now);
      this.db.exec('COMMIT');
      return this.readSnapshot(sessionName, 'cleanup', version);
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Is this entry inside a LIVE handoff lease right now?
   *
   * The UI projection deliberately does not carry lease internals, but deleting
   * an entry that is genuinely mid-delivery is a different failure from deleting
   * a stale one: the provider may already hold the text. The authority answers
   * this, so callers can distinguish "reclaimable" from "too late" instead of
   * guessing from a status string.
   */
  hasLiveHandoff(sessionNameInput: string, clientMessageIdInput: string, now = Date.now()): boolean {
    const sessionName = normalizeSessionName(sessionNameInput);
    const clientMessageId = clientMessageIdInput.trim();
    if (!clientMessageId) return false;
    const row = this.db.prepare(`
      SELECT handoff_expires_at AS expiresAt FROM queue_entries
      WHERE session_name = ? AND client_message_id = ? AND status = 'handoff_inflight'
    `).get(sessionName, clientMessageId) as { expiresAt?: number | null } | undefined;
    const expiresAt = typeof row?.expiresAt === 'number' ? row.expiresAt : undefined;
    return expiresAt !== undefined && expiresAt > now;
  }

  drop(
    sessionNameInput: string,
    clientMessageIdInput: string,
    dropReason: QueueDropReason,
    now = Date.now(),
    recipient?: QueueRecipientIdentity | null,
  ): QueueSnapshot {
    const sessionName = normalizeSessionName(sessionNameInput);
    const clientMessageId = requireNonEmpty(clientMessageIdInput.trim(), 'clientMessageId');
    const gate = this.recipientPredicate(normalizeQueueRecipient(recipient));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.ensureMeta(sessionName, now);
      this.db.prepare(`DELETE FROM queue_entries WHERE session_name = ? AND client_message_id = ? AND ${gate.sql}`)
        .run(sessionName, clientMessageId, ...gate.params);
      this.db.prepare(`DELETE FROM queue_private_material WHERE session_name = ? AND client_message_id = ? AND ${gate.sql}`)
        .run(sessionName, clientMessageId, ...gate.params);
      const version = this.bumpVersion(sessionName, now);
      this.db.exec('COMMIT');
      this.clearMemoryAuthorities(sessionName, clientMessageId);
      return this.readSnapshot(sessionName, 'drop', { ...version, dropReason });
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Drop queued and/or failed `task-pair-nudge:<taskId>:` rows for one session,
   * preserving any explicitly retained notice reasons (such as Brain done/ended notices).
   */
  dropTaskPairEntries(
    sessionNameInput: string,
    taskIdInput: string,
    options: {
      includeFailed?: boolean;
      preserveReasons?: readonly string[];
      project?: string;
      knownTaskIds?: ReadonlySet<string> | Iterable<string>;
      matchesEntry?: (rawId: string) => { matches: boolean; reason?: string };
      now?: number;
    } = {},
  ): { removed: number; snapshot: QueueSnapshot } {
    const sessionName = normalizeSessionName(sessionNameInput);
    const taskId = taskIdInput.trim();
    const now = nowMs(options.now);
    if (!taskId) {
      return { removed: 0, snapshot: this.readSnapshot(sessionName, 'drop_task_pair_noop') };
    }
    const prefix = `${TASK_PAIR_NUDGE_ID_PREFIX}${taskId}:`;
    const likePattern = `${escapeSqlLikePattern(prefix)}%`;
    const includeFailed = options.includeFailed !== false;
    const preserveReasons = new Set(options.preserveReasons ?? []);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.ensureMeta(sessionName, now);
      const candidates = this.db.prepare(`
        SELECT client_message_id AS clientMessageId, command_id AS commandId, status
        FROM queue_entries
        WHERE session_name = ?
          AND (client_message_id LIKE ? ESCAPE '\\' OR command_id LIKE ? ESCAPE '\\')
      `).all(sessionName, likePattern, likePattern) as Array<{
        clientMessageId?: unknown;
        commandId?: unknown;
        status?: unknown;
      }>;

      const deleteEntry = this.db.prepare(
        'DELETE FROM queue_entries WHERE session_name = ? AND client_message_id = ?',
      );
      const deletePrivateMaterial = this.db.prepare(
        'DELETE FROM queue_private_material WHERE session_name = ? AND client_message_id = ?',
      );

      let removed = 0;
      const removedIds: string[] = [];
      for (const row of candidates) {
        const clientMessageId = readString(row.clientMessageId);
        const commandId = readString(row.commandId);
        const status = readString(row.status) as QueueEntryStatus | undefined;
        if (!clientMessageId || !status) continue;
        const effectiveId = commandId?.startsWith(TASK_PAIR_NUDGE_ID_PREFIX) ? commandId : clientMessageId;
        const match = options.matchesEntry
          ? options.matchesEntry(effectiveId)
          : matchTaskPairNudgeTarget(effectiveId, taskId, {
              project: options.project,
              knownTaskIds: options.knownTaskIds,
            });
        if (!match.matches) continue;
        const removable = status === 'queued' || (includeFailed && FAILED_QUEUE_ENTRY_STATUSES.has(status));
        if (!removable) continue;
        if (match.reason && preserveReasons.has(match.reason)) continue;
        const changes = Number(deleteEntry.run(sessionName, clientMessageId).changes ?? 0);
        if (changes > 0) {
          deletePrivateMaterial.run(sessionName, clientMessageId);
          removedIds.push(clientMessageId);
          removed += changes;
        }
      }

      const version = removed > 0 ? this.bumpVersion(sessionName, now) : undefined;
      this.db.exec('COMMIT');
      for (const id of removedIds) this.clearMemoryAuthorities(sessionName, id);
      return {
        removed,
        snapshot: version
          ? this.readSnapshot(sessionName, 'drop_task_pair', version)
          : this.readSnapshot(sessionName, 'drop_task_pair_noop'),
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Atomically cancel one logical queued message and remember that decision.
   * Replays are accepted, while a differently-bound runtime fails closed.
   */
  cancelQueuedMessage(
    sessionNameInput: string,
    clientMessageIdInput: string,
    recipient?: QueueRecipientIdentity | null,
    now = Date.now(),
  ): CancelQueuedMessageResult {
    const sessionName = normalizeSessionName(sessionNameInput);
    const clientMessageId = requireNonEmpty(clientMessageIdInput.trim(), 'clientMessageId');
    const caller = normalizeQueueRecipient(recipient);
    const gate = this.recipientPredicate(caller);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM queue_cancellation_tombstones WHERE created_at < ?')
        .run(now - QUEUE_CANCELLATION_TOMBSTONE_TTL_MS);
      const existingMeta = this.db.prepare(`
        SELECT recipient_session_instance_id AS sessionInstanceId,
          recipient_runtime_epoch AS runtimeEpoch
        FROM queue_meta WHERE session_name = ? LIMIT 1
      `).get(sessionName) as {
        sessionInstanceId?: string | null;
        runtimeEpoch?: string | null;
      } | undefined;
      const metaMatches = existingMeta && this.db.prepare(`
        SELECT 1 FROM queue_meta WHERE session_name = ? AND ${gate.sql} LIMIT 1
      `).get(sessionName, ...gate.params);
      // Do not let ensureMeta adopt an identified caller before validating the
      // existing aggregate. That used to turn a refused legacy-row delete into
      // a misleading queueBelongsTo=true state while private child rows stayed
      // untouched. A genuinely absent aggregate may still be created so a
      // delete-before-enqueue tombstone wins its race durably.
      if (existingMeta && !metaMatches) {
        const metaIsCompletelyUnbound = existingMeta.sessionInstanceId == null
          && existingMeta.runtimeEpoch == null;
        // Read-only helpers can legitimately mint an empty legacy queue_meta
        // before an async send reaches enqueue. An identified cancellation may
        // adopt ONLY that empty shell so its tombstone wins the race. Any child
        // row (including private material or an earlier tombstone) makes name-
        // based adoption ambiguous and must remain byte-for-byte untouched.
        const hasAnyChildRows = ['queue_entries', 'queue_private_material', 'queue_delivery_tombstones', 'queue_cancellation_tombstones']
          .some((table) => this.db.prepare(`SELECT 1 FROM ${table} WHERE session_name = ? LIMIT 1`).get(sessionName));
        if (!caller || !metaIsCompletelyUnbound || hasAnyChildRows) {
          this.db.exec('COMMIT');
          return { status: 'identity_mismatch', snapshot: this.readSnapshot(sessionName, 'cancel_identity_mismatch') };
        }
        this.ensureMeta(sessionName, now, caller);
      }
      if (!existingMeta) this.ensureMeta(sessionName, now, caller);
      for (const table of ['queue_entries', 'queue_private_material', 'queue_cancellation_tombstones']) {
        const foreign = this.db.prepare(`
          SELECT 1 FROM ${table}
          WHERE session_name = ? AND client_message_id = ? AND NOT ${gate.sql}
          LIMIT 1
        `).get(sessionName, clientMessageId, ...gate.params);
        if (foreign) {
          this.db.exec('COMMIT');
          return { status: 'identity_mismatch', snapshot: this.readSnapshot(sessionName, 'cancel_identity_mismatch') };
        }
      }
      this.db.prepare(`DELETE FROM queue_entries WHERE session_name = ? AND client_message_id = ? AND ${gate.sql}`)
        .run(sessionName, clientMessageId, ...gate.params);
      this.db.prepare(`DELETE FROM queue_private_material WHERE session_name = ? AND client_message_id = ? AND ${gate.sql}`)
        .run(sessionName, clientMessageId, ...gate.params);
      this.db.prepare(`
        INSERT INTO queue_cancellation_tombstones (
          session_name, client_message_id, created_at,
          recipient_session_instance_id, recipient_runtime_epoch
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(session_name, client_message_id) DO UPDATE SET
          created_at = excluded.created_at,
          recipient_session_instance_id = excluded.recipient_session_instance_id,
          recipient_runtime_epoch = excluded.recipient_runtime_epoch
      `).run(sessionName, clientMessageId, now, caller?.sessionInstanceId ?? null, caller?.runtimeEpoch ?? null);
      const version = this.bumpVersion(sessionName, now);
      this.db.exec('COMMIT');
      this.clearMemoryAuthorities(sessionName, clientMessageId);
      return { status: 'accepted', snapshot: this.readSnapshot(sessionName, 'cancel', { ...version, dropReason: 'user_cleared' }) };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Reconcile queue rows to the authoritative persisted SessionRecord.
   *
   * This is deliberately narrower than name-based adoption: every durable row
   * must be unbound or carry the caller's stable sessionInstanceId. A different
   * runtimeEpoch under that SAME instance is a restart generation and is
   * normalized to the SessionRecord's current epoch. Rows strictly newer than
   * the SessionRecord are adopted; older NULL-recipient rows provably belong to
   * an earlier same-name session and are purged across every public/private
   * table. A foreign instance, partial identity, or equal-time legacy row stays
   * ambiguous and fails closed before any write.
   * Work is bounded by logical message id, so restart resumes deterministically
   * without splitting one message's public row from its private material.
   */
  adoptLegacyRecipientIdentity(
    sessionNameInput: string,
    recipientInput: QueueRecipientIdentity,
    evidence: LegacyQueueOwnershipEvidence,
    options: { limit?: number } = {},
  ): AdoptLegacyRecipientResult {
    const sessionName = normalizeSessionName(sessionNameInput);
    const recipient = normalizeQueueRecipient(recipientInput);
    const sessionCreatedAt = evidence.sessionCreatedAt;
    if (!recipient || !Number.isFinite(sessionCreatedAt) || sessionCreatedAt < 0) {
      return { status: 'identity_conflict', migrated: 0 };
    }
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 64)));
    const tables = [
      { name: 'queue_entries', timestamp: 'created_at' },
      { name: 'queue_private_material', timestamp: 'updated_at' },
      { name: 'queue_delivery_tombstones', timestamp: 'created_at' },
      { name: 'queue_cancellation_tombstones', timestamp: 'created_at' },
    ] as const;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const meta = this.db.prepare(`
        SELECT recipient_session_instance_id AS sessionInstanceId,
          recipient_runtime_epoch AS runtimeEpoch
        FROM queue_meta WHERE session_name = ?
      `).get(sessionName) as { sessionInstanceId?: string | null; runtimeEpoch?: string | null } | undefined;
      if (!meta) {
        this.db.exec('COMMIT');
        return { status: 'already_bound', migrated: 0 };
      }
      const metaIsLegacy = meta.sessionInstanceId == null && meta.runtimeEpoch == null;
      const metaIsCaller = meta.sessionInstanceId === recipient.sessionInstanceId
        && meta.runtimeEpoch === recipient.runtimeEpoch;
      const metaIsSameInstance = meta.sessionInstanceId === recipient.sessionInstanceId
        && typeof meta.runtimeEpoch === 'string' && meta.runtimeEpoch.length > 0;
      if (!metaIsLegacy && !metaIsCaller && !metaIsSameInstance) {
        this.db.exec('ROLLBACK');
        return { status: 'identity_conflict', migrated: 0 };
      }

      // Preflight the complete session before changing a single row. Caller-
      // owned rows from multiple runtime generations may coexist with legacy
      // rows after a crash. Partial identities or another stable session
      // instance are never repairable here.
      for (const table of tables) {
        const conflict = this.db.prepare(`
          SELECT 1 FROM ${table.name}
          WHERE session_name = ? AND (
            (recipient_session_instance_id IS NULL) != (recipient_runtime_epoch IS NULL)
            OR (
              recipient_session_instance_id IS NOT NULL
              AND recipient_session_instance_id IS NOT ?
            )
            OR (
              recipient_session_instance_id IS NULL
              AND recipient_runtime_epoch IS NULL
              AND ${table.timestamp} = ?
            )
          ) LIMIT 1
        `).get(
          sessionName,
          recipient.sessionInstanceId,
          sessionCreatedAt,
        );
        if (conflict) {
          this.db.exec('ROLLBACK');
          return { status: 'identity_conflict', migrated: 0 };
        }
      }

      const recoverableMessages = this.db.prepare(`
        SELECT client_message_id AS clientMessageId, MIN(row_time) AS oldestAt
        FROM (
          SELECT client_message_id, created_at AS row_time FROM queue_entries
            WHERE session_name = ? AND (
              (recipient_session_instance_id IS NULL AND recipient_runtime_epoch IS NULL)
              OR (recipient_session_instance_id IS ? AND recipient_runtime_epoch IS NOT ?)
            )
          UNION ALL
          SELECT client_message_id, updated_at AS row_time FROM queue_private_material
            WHERE session_name = ? AND (
              (recipient_session_instance_id IS NULL AND recipient_runtime_epoch IS NULL)
              OR (recipient_session_instance_id IS ? AND recipient_runtime_epoch IS NOT ?)
            )
          UNION ALL
          SELECT client_message_id, created_at AS row_time FROM queue_delivery_tombstones
            WHERE session_name = ? AND (
              (recipient_session_instance_id IS NULL AND recipient_runtime_epoch IS NULL)
              OR (recipient_session_instance_id IS ? AND recipient_runtime_epoch IS NOT ?)
            )
          UNION ALL
          SELECT client_message_id, created_at AS row_time FROM queue_cancellation_tombstones
            WHERE session_name = ? AND (
              (recipient_session_instance_id IS NULL AND recipient_runtime_epoch IS NULL)
              OR (recipient_session_instance_id IS ? AND recipient_runtime_epoch IS NOT ?)
            )
        )
        GROUP BY client_message_id
        ORDER BY client_message_id
        LIMIT ?
      `).all(
        sessionName, recipient.sessionInstanceId, recipient.runtimeEpoch,
        sessionName, recipient.sessionInstanceId, recipient.runtimeEpoch,
        sessionName, recipient.sessionInstanceId, recipient.runtimeEpoch,
        sessionName, recipient.sessionInstanceId, recipient.runtimeEpoch,
        limit,
      ) as Array<{
        clientMessageId: string;
        oldestAt: number;
      }>;

      let migrated = 0;
      let purged = 0;
      const deletedLegacyPrivateIds = new Set<string>();
      const migratedLegacyPrivateIds = new Set<string>();
      const rotatedSameInstancePrivateIds = new Set<string>();
      for (const message of recoverableMessages) {
        const stale = Number(message.oldestAt) < sessionCreatedAt;
        for (const table of tables) {
          const legacyResult = stale
            ? this.db.prepare(`
                DELETE FROM ${table.name}
                WHERE session_name = ? AND client_message_id = ?
                  AND recipient_session_instance_id IS NULL
                  AND recipient_runtime_epoch IS NULL
              `).run(sessionName, message.clientMessageId)
            : this.db.prepare(`
                UPDATE ${table.name}
                SET recipient_session_instance_id = ?, recipient_runtime_epoch = ?
                WHERE session_name = ? AND client_message_id = ?
                  AND recipient_session_instance_id IS NULL
                  AND recipient_runtime_epoch IS NULL
              `).run(recipient.sessionInstanceId, recipient.runtimeEpoch, sessionName, message.clientMessageId);
          const rotated = this.db.prepare(`
            UPDATE ${table.name}
            SET recipient_runtime_epoch = ?
            WHERE session_name = ? AND client_message_id = ?
              AND recipient_session_instance_id IS ?
              AND recipient_runtime_epoch IS NOT ?
          `).run(
            recipient.runtimeEpoch,
            sessionName,
            message.clientMessageId,
            recipient.sessionInstanceId,
            recipient.runtimeEpoch,
          );
          const legacyChanges = Number(legacyResult.changes ?? 0);
          const rotatedChanges = Number(rotated.changes ?? 0);
          if (stale) purged += legacyChanges;
          else migrated += legacyChanges;
          migrated += rotatedChanges;

          if (table.name === 'queue_private_material') {
            if (stale && legacyChanges > 0) deletedLegacyPrivateIds.add(message.clientMessageId);
            else if (!stale && legacyChanges > 0) migratedLegacyPrivateIds.add(message.clientMessageId);
            if (rotatedChanges > 0) rotatedSameInstancePrivateIds.add(message.clientMessageId);
          } else if (table.name === 'queue_entries' && stale && legacyChanges > 0) {
            deletedLegacyPrivateIds.add(message.clientMessageId);
          }
        }
      }

      const hasRecoverableRows = tables.some((table) => this.db.prepare(`
        SELECT 1 FROM ${table.name}
        WHERE session_name = ? AND (
          (recipient_session_instance_id IS NULL AND recipient_runtime_epoch IS NULL)
          OR (recipient_session_instance_id IS ? AND recipient_runtime_epoch IS NOT ?)
        )
        LIMIT 1
      `).get(sessionName, recipient.sessionInstanceId, recipient.runtimeEpoch));
      if (hasRecoverableRows) {
        if (purged > 0) {
          this.db.prepare(`
            UPDATE queue_meta
            SET pending_message_version = pending_message_version + 1, updated_at = ?
            WHERE session_name = ?
          `).run(Date.now(), sessionName);
        }
        this.db.exec('COMMIT');
        this.applyAdoptedPrivateMemoryActions(sessionName, recipient, {
          deletedLegacyPrivateIds,
          migratedLegacyPrivateIds,
          rotatedSameInstancePrivateIds,
        });
        return { status: 'pending', migrated, ...(purged > 0 ? { purged } : {}) };
      }

      if (!metaIsCaller) {
        this.db.prepare(`
          UPDATE queue_meta
          SET recipient_session_instance_id = ?, recipient_runtime_epoch = ?, updated_at = ?,
            pending_message_version = pending_message_version + ?
          WHERE session_name = ?
        `).run(recipient.sessionInstanceId, recipient.runtimeEpoch, Date.now(), purged > 0 ? 1 : 0, sessionName);
      } else if (purged > 0) {
        this.db.prepare(`
          UPDATE queue_meta
          SET pending_message_version = pending_message_version + 1, updated_at = ?
          WHERE session_name = ?
        `).run(Date.now(), sessionName);
      }
      this.db.exec('COMMIT');
      this.applyAdoptedPrivateMemoryActions(sessionName, recipient, {
        deletedLegacyPrivateIds,
        migratedLegacyPrivateIds,
        rotatedSameInstancePrivateIds,
      });
      return {
        status: !metaIsCaller || migrated > 0 || purged > 0 ? 'adopted' : 'already_bound',
        migrated,
        ...(purged > 0 ? { purged } : {}),
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Bind messages queued in this daemon before a brand-new SessionRecord was
   * persisted. The in-memory resend ids are the launch-gap ownership proof:
   * every durable live row must be legacy and match that exact set. Any
   * foreign/partial row, tombstone, or unmatched durable id fails closed.
   */
  bindFreshLaunchRecipient(
    sessionNameInput: string,
    recipientInput: QueueRecipientIdentity,
    expectedClientMessageIds: readonly string[],
    now = Date.now(),
  ): boolean {
    const sessionName = normalizeSessionName(sessionNameInput);
    const recipient = normalizeQueueRecipient(recipientInput);
    const expected = [...new Set(expectedClientMessageIds.map((id) => id.trim()).filter(Boolean))].sort();
    if (!recipient || expected.length === 0 || expected.length !== expectedClientMessageIds.length) return false;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const meta = this.db.prepare(`
        SELECT recipient_session_instance_id AS sessionInstanceId,
          recipient_runtime_epoch AS runtimeEpoch
        FROM queue_meta WHERE session_name = ?
      `).get(sessionName) as { sessionInstanceId?: string | null; runtimeEpoch?: string | null } | undefined;
      const metaIsLegacy = meta?.sessionInstanceId == null && meta?.runtimeEpoch == null;
      const metaIsCaller = meta?.sessionInstanceId === recipient.sessionInstanceId
        && meta?.runtimeEpoch === recipient.runtimeEpoch;
      // A provider-ready drain may have already bound legacy queue_meta via
      // ensureMeta before its row-level lease correctly failed closed. That
      // partially-bound shape is safe only when the exact rows below remain
      // legacy and match the caller's in-memory launch-gap set.
      if (!meta || (!metaIsLegacy && !metaIsCaller)) {
        this.db.exec('ROLLBACK');
        return false;
      }

      const rows = this.db.prepare(`
        SELECT client_message_id AS clientMessageId,
          recipient_session_instance_id AS sessionInstanceId,
          recipient_runtime_epoch AS runtimeEpoch
        FROM queue_entries WHERE session_name = ? ORDER BY client_message_id
      `).all(sessionName) as Array<{ clientMessageId: string; sessionInstanceId?: string | null; runtimeEpoch?: string | null }>;
      if (rows.length !== expected.length
        || rows.some((row, index) => row.clientMessageId !== expected[index]
          || row.sessionInstanceId != null || row.runtimeEpoch != null)) {
        this.db.exec('ROLLBACK');
        return false;
      }

      for (const table of ['queue_private_material', 'queue_delivery_tombstones', 'queue_cancellation_tombstones']) {
        const invalid = this.db.prepare(`
          SELECT 1 FROM ${table}
          WHERE session_name = ? AND (
            client_message_id NOT IN (${expected.map(() => '?').join(', ')})
            OR recipient_session_instance_id IS NOT NULL
            OR recipient_runtime_epoch IS NOT NULL
          ) LIMIT 1
        `).get(sessionName, ...expected);
        if (invalid || (table !== 'queue_private_material' && this.db.prepare(
          `SELECT 1 FROM ${table} WHERE session_name = ? LIMIT 1`,
        ).get(sessionName))) {
          this.db.exec('ROLLBACK');
          return false;
        }
      }

      for (const table of ['queue_entries', 'queue_private_material']) {
        this.db.prepare(`
          UPDATE ${table}
          SET recipient_session_instance_id = ?, recipient_runtime_epoch = ?
          WHERE session_name = ?
            AND recipient_session_instance_id IS NULL
            AND recipient_runtime_epoch IS NULL
        `).run(recipient.sessionInstanceId, recipient.runtimeEpoch, sessionName);
      }
      this.db.prepare(`
        UPDATE queue_meta
        SET recipient_session_instance_id = ?, recipient_runtime_epoch = ?, updated_at = ?
        WHERE session_name = ?
          AND recipient_session_instance_id IS NULL
          AND recipient_runtime_epoch IS NULL
      `).run(recipient.sessionInstanceId, recipient.runtimeEpoch, now, sessionName);
      this.db.exec('COMMIT');
      this.migrateMemoryAuthorities(sessionName, recipient, {
        clientMessageIds: new Set(expected),
        matchLegacy: true,
      });
      return true;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Move a queue only across epochs of the SAME logical session instance.
   * Every persisted recipient-bearing table must agree with the expected old
   * identity; mixed/foreign state is ambiguous and is left untouched.
   */
  rebindRecipientRuntimeEpoch(
    sessionNameInput: string,
    previousInput: QueueRecipientIdentity,
    nextInput: QueueRecipientIdentity,
    now = Date.now(),
  ): boolean {
    const sessionName = normalizeSessionName(sessionNameInput);
    const previous = normalizeQueueRecipient(previousInput);
    const next = normalizeQueueRecipient(nextInput);
    if (!previous || !next || previous.sessionInstanceId !== next.sessionInstanceId) return false;
    if (previous.runtimeEpoch === next.runtimeEpoch) return this.queueBelongsTo(sessionName, next);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const meta = this.db.prepare(`
        SELECT recipient_session_instance_id AS sessionInstanceId,
          recipient_runtime_epoch AS runtimeEpoch
        FROM queue_meta WHERE session_name = ?
      `).get(sessionName) as { sessionInstanceId?: string | null; runtimeEpoch?: string | null } | undefined;
      const bound = normalizeQueueRecipient({
        sessionInstanceId: meta?.sessionInstanceId ?? '',
        runtimeEpoch: meta?.runtimeEpoch ?? '',
      });
      if (!meta) {
        // Nothing durable exists yet. The runtime may still adopt the newly
        // persisted epoch; the first enqueue will bind it normally.
        this.db.exec('COMMIT');
        return true;
      }
      if (!bound) {
        this.db.exec('ROLLBACK');
        return false;
      }
      const metaIsPrevious = bound.sessionInstanceId === previous.sessionInstanceId
        && bound.runtimeEpoch === previous.runtimeEpoch;
      const metaIsNext = bound.sessionInstanceId === next.sessionInstanceId
        && bound.runtimeEpoch === next.runtimeEpoch;
      if (!metaIsPrevious && !metaIsNext) {
        this.db.exec('ROLLBACK');
        return false;
      }
      // A crash can persist queue_meta's new epoch before every child row is
      // rotated. Treat that mixed SAME-instance state as repairable, not as an
      // already-complete rebind: trusting meta alone lets an old queued row be
      // delivered repeatedly while its completion ack cannot match authority.
      for (const table of ['queue_entries', 'queue_private_material', 'queue_delivery_tombstones', 'queue_cancellation_tombstones']) {
        const conflicting = this.db.prepare(`
          SELECT 1 FROM ${table}
          WHERE session_name = ? AND (
            recipient_session_instance_id IS NOT ? OR (
              recipient_runtime_epoch IS NOT ? AND recipient_runtime_epoch IS NOT ?
            )
          ) LIMIT 1
        `).get(sessionName, next.sessionInstanceId, previous.runtimeEpoch, next.runtimeEpoch);
        if (conflicting) {
          this.db.exec('ROLLBACK');
          return false;
        }
      }
      for (const table of ['queue_entries', 'queue_private_material', 'queue_delivery_tombstones', 'queue_cancellation_tombstones']) {
        this.db.prepare(`
          UPDATE ${table}
          SET recipient_session_instance_id = ?, recipient_runtime_epoch = ?
          WHERE session_name = ? AND recipient_session_instance_id = ? AND recipient_runtime_epoch = ?
        `).run(next.sessionInstanceId, next.runtimeEpoch, sessionName, previous.sessionInstanceId, previous.runtimeEpoch);
      }
      this.db.prepare(`
        UPDATE queue_meta SET recipient_session_instance_id = ?, recipient_runtime_epoch = ?, updated_at = ?
        WHERE session_name = ? AND recipient_session_instance_id = ? AND recipient_runtime_epoch = ?
      `).run(next.sessionInstanceId, next.runtimeEpoch, now, sessionName, previous.sessionInstanceId, previous.runtimeEpoch);
      this.db.exec('COMMIT');
      this.migrateMemoryAuthorities(sessionName, next, { fromRecipient: previous });
      return true;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * May this runtime drain the queue held under that session name?
   *
   * Fail-closed in every ambiguous direction: an unusable caller identity, a
   * queue bound to a DIFFERENT instance/epoch, and a legacy row carrying no
   * identity at all are all refused. A name with no queue at all is allowed --
   * there is nothing to mis-deliver.
   */
  queueBelongsTo(sessionNameInput: string, recipient?: QueueRecipientIdentity | null): boolean {
    const sessionName = normalizeSessionName(sessionNameInput);
    const caller = normalizeQueueRecipient(recipient);
    if (!caller) return false;
    const meta = this.db.prepare(`
      SELECT recipient_session_instance_id AS sessionInstanceId, recipient_runtime_epoch AS runtimeEpoch
      FROM queue_meta WHERE session_name = ?
    `).get(sessionName) as { sessionInstanceId?: string | null; runtimeEpoch?: string | null } | undefined;
    if (!meta) return true;
    const bound = normalizeQueueRecipient({
      sessionInstanceId: meta.sessionInstanceId ?? '',
      runtimeEpoch: meta.runtimeEpoch ?? '',
    });
    if (!bound) return false;
    if (bound.sessionInstanceId !== caller.sessionInstanceId || bound.runtimeEpoch !== caller.runtimeEpoch) return false;
    // The aggregate row is not sufficient authority. A mid-rotation crash may
    // leave meta on the new epoch while one queued/private/tombstone row still
    // belongs to the old epoch. Quarantine that queue so runtime recovery can
    // migrate it before any provider dispatch occurs.
    for (const table of ['queue_entries', 'queue_private_material', 'queue_delivery_tombstones', 'queue_cancellation_tombstones']) {
      const conflict = this.db.prepare(`
        SELECT 1 FROM ${table}
        WHERE session_name = ? AND (
          recipient_session_instance_id IS NOT ? OR recipient_runtime_epoch IS NOT ?
        ) LIMIT 1
      `).get(sessionName, caller.sessionInstanceId, caller.runtimeEpoch);
      if (conflict) return false;
    }
    return true;
  }

  /**
   * The recipient identity this session's durable queue is actually bound to.
   *
   * `queueBelongsTo` answers "may this caller drain it?" and fails closed. A
   * read-only projection needs the complementary fact -- WHO owns the rows --
   * so it can gate on the same authority the rows were stamped with instead of
   * a second, possibly-drifted one. Returns null for an unbound or legacy
   * NULL/NULL queue, which stays quarantined exactly as before.
   */
  boundRecipient(sessionNameInput: string): QueueRecipientIdentity | null {
    const sessionName = normalizeSessionName(sessionNameInput);
    const meta = this.db.prepare(`
      SELECT recipient_session_instance_id AS sessionInstanceId,
        recipient_runtime_epoch AS runtimeEpoch
      FROM queue_meta WHERE session_name = ?
    `).get(sessionName) as { sessionInstanceId?: string | null; runtimeEpoch?: string | null } | undefined;
    if (!meta) return null;
    return normalizeQueueRecipient({
      sessionInstanceId: meta.sessionInstanceId ?? '',
      runtimeEpoch: meta.runtimeEpoch ?? '',
    });
  }

  /** Does any aggregate row still carry the pre-identity NULL/NULL shape? */
  hasLegacyRecipientRows(sessionNameInput: string): boolean {
    const sessionName = normalizeSessionName(sessionNameInput);
    for (const table of ['queue_meta', 'queue_entries', 'queue_private_material', 'queue_delivery_tombstones', 'queue_cancellation_tombstones']) {
      if (this.db.prepare(`
        SELECT 1 FROM ${table}
        WHERE session_name = ?
          AND recipient_session_instance_id IS NULL
          AND recipient_runtime_epoch IS NULL
        LIMIT 1
      `).get(sessionName)) return true;
    }
    return false;
  }

  /**
   * THE row-level recipient predicate, defined once and reused by every
   * recipient-sensitive read/write.
   *
   * A caller proving an identity matches ONLY rows addressed to it; a caller
   * proving none matches ONLY rows that carry none (legacy). Every other
   * combination fails closed, so a same-named successor can neither drain, drop,
   * finalize, nor read the private material of a previous instance's work.
   */
  private recipientPredicate(caller: QueueRecipientIdentity | null): { sql: string; params: (string | null)[] } {
    return {
      // SQLite `=` and `NOT (...)` both propagate NULL. Using them here made
      // a legacy NULL-identity row invisible to the foreign-row scan, so
      // cancellation could report accepted even though neither the queue row
      // nor its private material was deleted. `IS` gives us NULL-safe exact
      // equality: an identified caller never matches a legacy row, while an
      // identity-less caller matches only rows whose complete identity is NULL.
      sql: '(recipient_session_instance_id IS ? AND recipient_runtime_epoch IS ?)',
      params: [
        caller?.sessionInstanceId ?? null,
        caller?.runtimeEpoch ?? null,
      ],
    };
  }

  /** Every session name carrying durable queue state, memory mirror or not. */
  listSessionNames(): string[] {
    const rows = this.db.prepare(
      'SELECT session_name AS sessionName FROM queue_meta UNION SELECT session_name AS sessionName FROM queue_entries',
    ).all() as { sessionName?: unknown }[];
    return rows.map((row) => String(row.sessionName ?? '')).filter((name) => name.length > 0);
  }

  dropAll(sessionNameInput: string, dropReason: QueueDropReason, now = Date.now()): QueueSnapshot {
    const sessionName = normalizeSessionName(sessionNameInput);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.ensureMeta(sessionName, now);
      this.db.prepare('DELETE FROM queue_entries WHERE session_name = ?').run(sessionName);
      this.db.prepare('DELETE FROM queue_private_material WHERE session_name = ?').run(sessionName);
      const version = this.bumpVersion(sessionName, now);
      this.db.exec('COMMIT');
      this.clearMemoryAuthorities(sessionName);
      return this.readSnapshot(sessionName, 'drop_all', { ...version, dropReason });
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Terminally remove rows whose session can no longer be restored.  This is
   * intentionally a single atomic operation: the durable sweep can quarantine
   * a stale fixture/orphan without leaving private material behind for a later
   * scan to rediscover.
   */
  dropUnrestorableSession(sessionNameInput: string, now = Date.now()): QueueSnapshot {
    return this.dropAll(sessionNameInput, 'expired', now);
  }

  reset(
    sessionNameInput: string,
    resetReason: QueueResetReason,
    now = Date.now(),
    options: { activityGeneration?: number | string } = {},
  ): QueueSnapshot {
    const sessionName = normalizeSessionName(sessionNameInput);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM queue_entries WHERE session_name = ?').run(sessionName);
      this.db.prepare('DELETE FROM queue_private_material WHERE session_name = ?').run(sessionName);
      this.db.prepare('DELETE FROM queue_delivery_tombstones WHERE session_name = ?').run(sessionName);
      this.db.prepare('DELETE FROM queue_cancellation_tombstones WHERE session_name = ?').run(sessionName);
      const queueEpoch = randomUUID();
      const queueAuthorityId = randomUUID();
      this.db.prepare(`
        INSERT INTO queue_meta (session_name, queue_epoch, queue_authority_id, pending_message_version, next_ordinal, updated_at)
        VALUES (?, ?, ?, 1, 0, ?)
        ON CONFLICT(session_name) DO UPDATE SET
          queue_epoch = excluded.queue_epoch,
          queue_authority_id = excluded.queue_authority_id,
          pending_message_version = queue_meta.pending_message_version + 1,
          next_ordinal = 0,
          updated_at = excluded.updated_at
      `).run(sessionName, queueEpoch, queueAuthorityId, now);
      this.db.exec('COMMIT');
      this.clearMemoryAuthorities(sessionName);
      return this.readSnapshot(sessionName, 'reset', {
        ...this.ensureMeta(sessionName, now),
        resetReason,
        ...(options.activityGeneration !== undefined ? { activityGeneration: options.activityGeneration } : {}),
      });
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  reinitializeAfterCorruption(
    sessionNameInput: string,
    now = Date.now(),
    options: { activityGeneration?: number | string } = {},
  ): QueueSnapshot {
    return this.reset(sessionNameInput, 'authority_corrupt_reinitialized', now, options);
  }

  readSnapshotSafely(sessionNameInput: string, source = 'read'): QueueSnapshot {
    try {
      return this.readSnapshot(sessionNameInput, source);
    } catch (err) {
      const sessionName = normalizeSessionName(sessionNameInput);
      const diagnostic = safeSqliteDiagnostic(err);
      return {
        type: 'transport.queue.snapshot',
        sessionName,
        queueEpoch: 'unavailable',
        queueAuthorityId: 'unavailable',
        pendingMessageVersion: 0,
        pendingMessageEntries: [],
        failedMessageEntries: [],
        source,
        degraded: diagnostic.degraded,
        degradedReason: diagnostic.degradedReason,
      };
    }
  }

  /** Public projection for one authoritative recipient; foreign/legacy rows stay private. */
  readSnapshotSafelyForRecipient(
    sessionNameInput: string,
    recipient: QueueRecipientIdentity | null,
    source = 'read',
  ): QueueSnapshot {
    try {
      return this.readSnapshotForRecipient(sessionNameInput, recipient, source);
    } catch (err) {
      const base = this.readSnapshotSafely(sessionNameInput, source);
      return { ...base, pendingMessageEntries: [], failedMessageEntries: [] };
    }
  }

  restoreExpiredHandoffs(
    sessionNameInput: string,
    now = Date.now(),
    options: { includeUnexpired?: boolean } = {},
  ): QueueSnapshot {
    const sessionName = normalizeSessionName(sessionNameInput);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.ensureMeta(sessionName, now);
      const exhausted = this.db.prepare(`
        UPDATE queue_entries
        SET status = 'failed', failure_reason = 'dispatch_failed', handoff_id = NULL,
          handoff_started_at = NULL, handoff_expires_at = NULL, updated_at = ?
        WHERE session_name = ? AND status = 'handoff_inflight'
          AND COALESCE(handoff_attempt, 0) >= ?
          AND (? = 1 OR (handoff_expires_at IS NOT NULL AND handoff_expires_at <= ?))
      `).run(now, sessionName, MAX_QUEUE_HANDOFF_ATTEMPTS, options.includeUnexpired ? 1 : 0, now);
      const restored = this.db.prepare(`
        UPDATE queue_entries
        SET status = 'queued', handoff_id = NULL, handoff_started_at = NULL, handoff_expires_at = NULL, updated_at = ?
        WHERE session_name = ? AND status = 'handoff_inflight'
          AND COALESCE(handoff_attempt, 0) < ?
          AND (? = 1 OR (handoff_expires_at IS NOT NULL AND handoff_expires_at <= ?))
      `).run(now, sessionName, MAX_QUEUE_HANDOFF_ATTEMPTS, options.includeUnexpired ? 1 : 0, now);
      const version = Number(restored.changes ?? 0) > 0 || Number(exhausted.changes ?? 0) > 0
        ? this.bumpVersion(sessionName, now)
        : undefined;
      this.db.exec('COMMIT');
      return this.readSnapshot(
        sessionName,
        options.includeUnexpired ? 'restore_restart_handoffs' : 'restore_expired_handoffs',
        version,
      );
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  readSnapshot(
    sessionNameInput: string,
    source = 'read',
    override?: {
      queueEpoch: string;
      queueAuthorityId: string;
      pendingMessageVersion: number;
      resetReason?: QueueResetReason;
      dropReason?: QueueDropReason;
      activityGeneration?: number | string;
    },
  ): QueueSnapshot {
    return this.buildSnapshot(sessionNameInput, source, override);
  }

  readSnapshotForRecipient(
    sessionNameInput: string,
    recipient: QueueRecipientIdentity | null,
    source = 'read',
    override?: {
      queueEpoch: string;
      queueAuthorityId: string;
      pendingMessageVersion: number;
      resetReason?: QueueResetReason;
      dropReason?: QueueDropReason;
      activityGeneration?: number | string;
    },
  ): QueueSnapshot {
    return this.buildSnapshot(sessionNameInput, source, override, {
      caller: normalizeQueueRecipient(recipient),
    });
  }

  private buildSnapshot(
    sessionNameInput: string,
    source: string,
    override?: {
      queueEpoch: string;
      queueAuthorityId: string;
      pendingMessageVersion: number;
      resetReason?: QueueResetReason;
      dropReason?: QueueDropReason;
      activityGeneration?: number | string;
    },
    recipientFilter?: { caller: QueueRecipientIdentity | null },
  ): QueueSnapshot {
    const sessionName = normalizeSessionName(sessionNameInput);
    const meta = override ?? this.ensureMeta(sessionName);
    const rows = this.readRows(sessionName, recipientFilter);
    return {
      type: 'transport.queue.snapshot',
      sessionName,
      queueEpoch: meta.queueEpoch,
      queueAuthorityId: meta.queueAuthorityId,
      pendingMessageVersion: meta.pendingMessageVersion,
      pendingMessageEntries: rows
        .filter((entry) => LIVE_QUEUE_ENTRY_STATUSES.has(entry.status))
        .sort((a, b) => {
          if (a.placement !== b.placement) return a.placement === 'front' ? -1 : 1;
          return a.ordinal - b.ordinal || a.createdAt - b.createdAt || a.clientMessageId.localeCompare(b.clientMessageId);
        })
        .map(buildQueueProjectionEntry),
      failedMessageEntries: rows
        .filter((entry) => FAILED_QUEUE_ENTRY_STATUSES.has(entry.status))
        .sort((a, b) => {
          if (a.placement !== b.placement) return a.placement === 'front' ? -1 : 1;
          return a.ordinal - b.ordinal || a.createdAt - b.createdAt || a.clientMessageId.localeCompare(b.clientMessageId);
        })
        .map(buildQueueProjectionEntry),
      source,
      ...(override?.resetReason ? { resetReason: override.resetReason } : {}),
      ...(override?.dropReason ? { dropReason: override.dropReason } : {}),
      ...(override?.activityGeneration !== undefined ? { activityGeneration: override.activityGeneration } : {}),
    };
  }

  private readRows(
    sessionName: string,
    recipientFilter?: { caller: QueueRecipientIdentity | null },
  ): QueueStoredEntry[] {
    const gate = recipientFilter ? this.recipientPredicate(recipientFilter.caller) : null;
    const rowGateSql = gate?.sql
      .replaceAll('recipient_session_instance_id', 'e.recipient_session_instance_id')
      .replaceAll('recipient_runtime_epoch', 'e.recipient_runtime_epoch');
    const rows = this.db.prepare(`
      SELECT
        e.session_name AS sessionName,
        m.queue_epoch AS queueEpoch,
        m.queue_authority_id AS queueAuthorityId,
        e.client_message_id AS clientMessageId,
        e.command_id AS commandId,
        e.text,
        e.status,
        e.placement,
        e.ordinal,
        e.created_at AS createdAt,
        e.updated_at AS updatedAt,
        m.pending_message_version AS pendingMessageVersion,
        e.activity_generation AS activityGeneration,
        e.replaces_client_message_id AS replacesClientMessageId,
        e.failure_reason AS failureReason,
        e.drop_reason AS dropReason,
        e.reset_reason AS resetReason,
        e.attachments_json AS attachmentsJson,
        e.shared_actor_json AS sharedActorJson,
        e.handoff_id AS handoffId,
        e.handoff_started_at AS handoffStartedAt,
        e.handoff_expires_at AS handoffExpiresAt,
        e.handoff_attempt AS handoffAttempt,
        e.private_material_ref AS privateMaterialRef,
        CASE WHEN json_valid(p.material_json) THEN json_extract(p.material_json, '$.deliveryMode') END AS deliveryMode,
        CASE WHEN json_valid(p.material_json) THEN json_extract(p.material_json, '$.appendFallbackReason') END AS appendFallbackReason
        , e.supervision_reference_json AS supervisionReferenceJson
      FROM queue_entries e
      JOIN queue_meta m ON m.session_name = e.session_name
      LEFT JOIN queue_private_material p ON p.session_name = e.session_name AND p.client_message_id = e.client_message_id
        AND p.recipient_session_instance_id IS e.recipient_session_instance_id
        AND p.recipient_runtime_epoch IS e.recipient_runtime_epoch
      WHERE e.session_name = ?
        ${rowGateSql ? `AND ${rowGateSql}` : ''}
      ORDER BY CASE e.placement WHEN 'front' THEN 0 ELSE 1 END, e.ordinal, e.created_at, e.client_message_id
    `).all(sessionName, ...(gate?.params ?? [])) as Array<Record<string, unknown>>;
    return rows.map(parseStoredEntry);
  }

  /** Persist a process-session cron entry atomically with per-schedule ordering and coalescing. */
  enqueueProcessCron(input: {
    sessionName: string;
    commandId: string;
    scheduleId: string;
    executionId?: string | null;
    sessionInstanceId?: string | null;
    runtimeEpoch?: string | null;
    cronOrder: number;
    text: string;
    userMessageMetadataJson?: string | null;
    now?: number;
  }): EnqueueProcessCronResult {
    const sessionName = normalizeSessionName(input.sessionName);
    const now = nowMs(input.now);
    const cronOrder = Number.isFinite(input.cronOrder) ? input.cronOrder : now;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existingRows = this.db.prepare(`
        SELECT command_id AS commandId, execution_id AS executionId, cron_order AS cronOrder
        FROM process_cron_queue
        WHERE session_name = ? AND schedule_id = ?
      `).all(sessionName, input.scheduleId) as Array<{
        commandId: string;
        executionId: string | null;
        cronOrder: number;
      }>;
      if (existingRows.some((row) => row.commandId !== input.commandId && row.cronOrder > cronOrder)) {
        this.db.exec('COMMIT');
        return { persisted: false, staleCronSuperseded: true, superseded: [] };
      }
      const superseded: Array<{ commandId: string; executionId: string | null }> = [];
      for (const row of existingRows) {
        if (row.commandId === input.commandId) continue;
        this.db.prepare('DELETE FROM process_cron_queue WHERE session_name = ? AND command_id = ?')
          .run(sessionName, row.commandId);
        superseded.push({ commandId: row.commandId, executionId: row.executionId ?? null });
      }
      this.db.prepare(`
        INSERT OR REPLACE INTO process_cron_queue (
          session_name, command_id, schedule_id, execution_id,
          session_instance_id, runtime_epoch, cron_order, text,
          user_message_metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        sessionName,
        input.commandId,
        input.scheduleId,
        input.executionId ?? null,
        input.sessionInstanceId ?? null,
        input.runtimeEpoch ?? null,
        cronOrder,
        input.text,
        input.userMessageMetadataJson ?? null,
        now,
      );
      this.db.exec('COMMIT');
      return { persisted: true, staleCronSuperseded: false, superseded };
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction may already be rolled back */ }
      throw err;
    }
  }

  /** List durable queued process-session cron entries in FIFO order. */
  listProcessCron(sessionName?: string): ProcessCronQueueRecord[] {
    const rows = (sessionName
      ? this.db.prepare(`
          SELECT session_name AS sessionName, command_id AS commandId, schedule_id AS scheduleId,
            execution_id AS executionId, session_instance_id AS sessionInstanceId,
            runtime_epoch AS runtimeEpoch, cron_order AS cronOrder, text,
            user_message_metadata_json AS userMessageMetadataJson, created_at AS createdAt
          FROM process_cron_queue
          WHERE session_name = ?
          ORDER BY created_at ASC, rowid ASC
        `).all(normalizeSessionName(sessionName))
      : this.db.prepare(`
          SELECT session_name AS sessionName, command_id AS commandId, schedule_id AS scheduleId,
            execution_id AS executionId, session_instance_id AS sessionInstanceId,
            runtime_epoch AS runtimeEpoch, cron_order AS cronOrder, text,
            user_message_metadata_json AS userMessageMetadataJson, created_at AS createdAt
          FROM process_cron_queue
          ORDER BY created_at ASC, rowid ASC
        `).all()) as unknown as ProcessCronQueueRecord[];
    return rows;
  }

  getProcessCron(sessionName: string, commandId: string): ProcessCronQueueRecord | null {
    const row = this.db.prepare(`
      SELECT session_name AS sessionName, command_id AS commandId, schedule_id AS scheduleId,
        execution_id AS executionId, session_instance_id AS sessionInstanceId,
        runtime_epoch AS runtimeEpoch, cron_order AS cronOrder, text,
        user_message_metadata_json AS userMessageMetadataJson, created_at AS createdAt
      FROM process_cron_queue
      WHERE session_name = ? AND command_id = ?
    `).get(normalizeSessionName(sessionName), commandId) as unknown as ProcessCronQueueRecord | undefined;
    return row ?? null;
  }

  /** Atomically claim and remove a process cron row right before PTY bytes are written. */
  claimProcessCronForWrite(sessionName: string, commandId: string): ProcessCronQueueRecord | null {
    const name = normalizeSessionName(sessionName);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare(`
        SELECT session_name AS sessionName, command_id AS commandId, schedule_id AS scheduleId,
          execution_id AS executionId, session_instance_id AS sessionInstanceId,
          runtime_epoch AS runtimeEpoch, cron_order AS cronOrder, text,
          user_message_metadata_json AS userMessageMetadataJson, created_at AS createdAt
        FROM process_cron_queue
        WHERE session_name = ? AND command_id = ?
      `).get(name, commandId) as unknown as ProcessCronQueueRecord | undefined;
      if (!row) {
        this.db.exec('COMMIT');
        return null;
      }
      this.db.prepare('DELETE FROM process_cron_queue WHERE session_name = ? AND command_id = ?')
        .run(name, commandId);
      this.db.exec('COMMIT');
      return row;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction may already be rolled back */ }
      throw err;
    }
  }

  /**
   * Restore a claimed row ONLY on proven pre-write failure before any PTY bytes were written.
   * Checks per-schedule `cron_order` atomically inside `BEGIN IMMEDIATE` so an older
   * rolled-back item can never coexist with or overwrite a newer queued occurrence.
   */
  restoreProcessCron(row: ProcessCronQueueRecord): { restored: boolean; supersededByNewer: boolean } {
    const sessionName = normalizeSessionName(row.sessionName);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existingRows = this.db.prepare(`
        SELECT command_id AS commandId, cron_order AS cronOrder
        FROM process_cron_queue
        WHERE session_name = ? AND schedule_id = ?
      `).all(sessionName, row.scheduleId) as Array<{ commandId: string; cronOrder: number }>;
      if (existingRows.some((existing) => existing.commandId !== row.commandId && existing.cronOrder >= row.cronOrder)) {
        this.db.exec('COMMIT');
        return { restored: false, supersededByNewer: true };
      }
      if (existingRows.some((existing) => existing.commandId === row.commandId)) {
        this.db.exec('COMMIT');
        return { restored: true, supersededByNewer: false };
      }
      this.db.prepare(`
        INSERT INTO process_cron_queue (
          session_name, command_id, schedule_id, execution_id,
          session_instance_id, runtime_epoch, cron_order, text,
          user_message_metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        sessionName,
        row.commandId,
        row.scheduleId,
        row.executionId ?? null,
        row.sessionInstanceId ?? null,
        row.runtimeEpoch ?? null,
        row.cronOrder,
        row.text,
        row.userMessageMetadataJson ?? null,
        row.createdAt,
      );
      this.db.exec('COMMIT');
      return { restored: true, supersededByNewer: false };
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction may already be rolled back */ }
      throw err;
    }
  }

  deleteProcessCron(sessionName: string, commandId: string): void {
    this.db.prepare('DELETE FROM process_cron_queue WHERE session_name = ? AND command_id = ?')
      .run(normalizeSessionName(sessionName), commandId);
  }

  clearProcessCronForSession(sessionName: string): Array<{ commandId: string; executionId: string | null }> {
    const name = normalizeSessionName(sessionName);
    const rows = this.db.prepare(`
      SELECT command_id AS commandId, execution_id AS executionId
      FROM process_cron_queue
      WHERE session_name = ?
    `).all(name) as Array<{ commandId: string; executionId: string | null }>;
    this.db.prepare('DELETE FROM process_cron_queue WHERE session_name = ?').run(name);
    return rows;
  }
}

let singleton: TransportQueueStore | null = null;
let privateStore: TransportQueueStore | null = null;
let routedStore: TransportQueueStore | null = null;

export function getTransportQueueStore(): TransportQueueStore {
  singleton ??= new TransportQueueStore();
  // Reuse the exact same synchronous queue state machine, but put private
  // admission, prompts, handoff material and system contracts in RAM-only SQLite.
  routedStore ??= new Proxy(singleton, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const first = args[0];
        const sessionName = typeof first === 'string' ? first
          : first && typeof first === 'object' ? (first as { sessionName?: string }).sessionName : undefined;
        if (isIncognitoSessionName(sessionName)) {
          privateStore ??= new TransportQueueStore({ dbPath: ':memory:' });
          return (Reflect.get(privateStore, key) as (...callArgs: unknown[]) => unknown).apply(privateStore, args);
        }
        const result = value.apply(target, args);
        if (privateStore && ['listLiveQueueSessions', 'listQueueSessionsForReconciliation', 'listSessionNames'].includes(String(key))) {
          return [...result, ...(Reflect.get(privateStore, key) as (...callArgs: unknown[]) => unknown[]).apply(privateStore, args)];
        }
        return result;
      };
    },
  });
  return routedStore;
}

export function scrubLoadedTransportQueueMemoryAuthorities(): void {
  singleton?.scrubAllMemoryAuthorities();
  privateStore?.scrubAllMemoryAuthorities();
}

export function resetTransportQueueStoreForTests(): void {
  singleton?.close();
  singleton = null;
  privateStore?.close(); privateStore = null; routedStore = null;
}
