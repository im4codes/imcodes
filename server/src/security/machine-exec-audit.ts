import type { RemoteExecOutcome } from '../../../shared/remote-exec.js';
import { MACHINE_ACTION, type MachineAction, type MachineDenialReason } from '../../../shared/machine-access-policy.js';
import type { Database } from '../db/client.js';
import logger from '../util/logger.js';

export const MACHINE_EXEC_AUDIT_MAX_BATCH_SIZE = 100;
export const MACHINE_EXEC_AUDIT_FLUSH_INTERVAL_MS = 1_000;
export const MACHINE_EXEC_AUDIT_MAX_BUFFER_SIZE = 10_000;
export const MACHINE_EXEC_AUDIT_MAX_PENDING_INTENTS = 10_000;
export const MACHINE_EXEC_AUDIT_PENDING_STALE_MS = 15 * 60 * 1_000;
export const MACHINE_EXEC_AUDIT_SHUTDOWN_TIMEOUT_MS = 5_000;
const AUDIT_FLUSH_WARN_INTERVAL_MS = 30_000;

export interface MachineExecAuditIntent {
  correlationId: string;
  userId: string;
  sourceServerId: string;
  targetServerId: string;
  commandSha256: string;
  commandLength: number;
  shell: string;
  now: number;
  /** Which execute-class action this row is about (exec when absent: the original use of the table). */
  action?: MachineAction;
  /** The share participant whose turn this was, when the owner's agent acted for one. */
  delegatedActorUserId?: string;
  accessSource?: string | null;
}

export interface MachineExecAuditResult {
  outcome: RemoteExecOutcome;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  now: number;
}

export interface MachineActionDenialAudit {
  correlationId: string;
  /** The acting account (the source daemon's owner). */
  userId: string;
  sourceServerId: string;
  targetServerId: string;
  action: MachineAction;
  reason: MachineDenialReason | 'rate_limited';
  commandSha256: string;
  commandLength: number;
  delegatedActorUserId?: string;
  accessSource?: string | null;
  now: number;
}

type BufferedAuditOutcome = RemoteExecOutcome | 'pending' | 'denied' | 'authorized';

interface BufferedAuditRow {
  correlationId: string;
  userId: string;
  sourceServerId: string;
  targetServerId: string;
  commandSha256: string;
  commandLength: number;
  shell: string;
  outcome: BufferedAuditOutcome;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  createdAt: number;
  updatedAt: number;
  action: MachineAction;
  decision: 'allowed' | 'denied';
  reason: string | null;
  delegatedActorUserId: string | null;
  accessSource: string | null;
}

export interface MachineExecAuditBufferConfig {
  maxBatchSize?: number;
  flushIntervalMs?: number;
  maxBufferSize?: number;
  maxPendingIntents?: number;
  pendingStaleMs?: number;
}

export interface MachineExecAuditBufferStats {
  queued: number;
  pending: number;
  dropped: number;
  flushCount: number;
  failedFlushCount: number;
  lastFlushError: string | null;
}

const AUDIT_INSERT_COLUMNS = `(correlation_id, user_id, source_server_id, target_server_id,
        command_sha256, command_length, shell, outcome, exit_code, timed_out,
        duration_ms, created_at, updated_at, action, decision, reason,
        delegated_actor_user_id, access_source)`;
const COLS_PER_ROW = 18;

/**
 * Deduplicate rows with the same `correlation_id` inside a single multi-row INSERT
 * so PostgreSQL never raises `ON CONFLICT DO UPDATE command cannot affect row a second time`.
 * Terminal outcomes always win over stale `'pending'` snapshots.
 */
function dedupeBatchRows(rows: readonly BufferedAuditRow[]): BufferedAuditRow[] {
  const byId = new Map<string, BufferedAuditRow>();
  for (const row of rows) {
    const prev = byId.get(row.correlationId);
    if (!prev) {
      byId.set(row.correlationId, row);
      continue;
    }
    if (row.outcome === 'pending' && prev.outcome !== 'pending') {
      continue;
    }
    byId.set(row.correlationId, row);
  }
  return [...byId.values()];
}

async function flushAuditRowsBatch(db: Database, rows: readonly BufferedAuditRow[]): Promise<void> {
  const deduped = dedupeBatchRows(rows);
  if (deduped.length === 0) return;
  const params: unknown[] = [];
  const tuples: string[] = [];
  for (const row of deduped) {
    const base = params.length;
    params.push(
      row.correlationId,
      row.userId,
      row.sourceServerId,
      row.targetServerId,
      row.commandSha256,
      row.commandLength,
      row.shell,
      row.outcome,
      row.exitCode,
      row.timedOut,
      row.durationMs,
      row.createdAt,
      row.updatedAt,
      row.action,
      row.decision,
      row.reason,
      row.delegatedActorUserId,
      row.accessSource,
    );
    const placeholders = Array.from({ length: COLS_PER_ROW }, (_, i) => `$${base + i + 1}`).join(', ');
    tuples.push(`(${placeholders})`);
  }
  const sql = `INSERT INTO machine_exec_audit ${AUDIT_INSERT_COLUMNS}
     VALUES ${tuples.join(', ')}
     ON CONFLICT (correlation_id) DO UPDATE SET
       outcome = CASE
         WHEN EXCLUDED.outcome = 'pending' AND machine_exec_audit.outcome <> 'pending'
           THEN machine_exec_audit.outcome
         ELSE EXCLUDED.outcome
       END,
       exit_code = CASE
         WHEN EXCLUDED.outcome = 'pending' AND machine_exec_audit.outcome <> 'pending'
           THEN machine_exec_audit.exit_code
         ELSE EXCLUDED.exit_code
       END,
       timed_out = CASE
         WHEN EXCLUDED.outcome = 'pending' AND machine_exec_audit.outcome <> 'pending'
           THEN machine_exec_audit.timed_out
         ELSE EXCLUDED.timed_out
       END,
       duration_ms = CASE
         WHEN EXCLUDED.outcome = 'pending' AND machine_exec_audit.outcome <> 'pending'
           THEN machine_exec_audit.duration_ms
         ELSE EXCLUDED.duration_ms
       END,
       updated_at = GREATEST(machine_exec_audit.updated_at, EXCLUDED.updated_at)`;
  await db.execute(sql, params);
}

interface PendingAuditEntry {
  row: BufferedAuditRow;
  stagedAt: number;
}

class AuditWriteBuffer {
  private readonly dbRef: WeakRef<Database>;
  private readonly pendingIntents = new Map<string, PendingAuditEntry>();
  private queue: BufferedAuditRow[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlightFlush: Promise<void> | null = null;
  private droppedCount = 0;
  private flushCount = 0;
  private failedFlushCount = 0;
  private lastFlushError: string | null = null;
  private lastWarnAt = 0;

  private maxBatchSize: number;
  private flushIntervalMs: number;
  private maxBufferSize: number;
  private maxPendingIntents: number;
  private pendingStaleMs: number;

  constructor(db: Database, config?: MachineExecAuditBufferConfig) {
    this.dbRef = new WeakRef(db);
    this.maxBatchSize = config?.maxBatchSize ?? MACHINE_EXEC_AUDIT_MAX_BATCH_SIZE;
    this.flushIntervalMs = config?.flushIntervalMs ?? MACHINE_EXEC_AUDIT_FLUSH_INTERVAL_MS;
    this.maxBufferSize = config?.maxBufferSize ?? MACHINE_EXEC_AUDIT_MAX_BUFFER_SIZE;
    this.maxPendingIntents = config?.maxPendingIntents ?? MACHINE_EXEC_AUDIT_MAX_PENDING_INTENTS;
    this.pendingStaleMs = config?.pendingStaleMs ?? MACHINE_EXEC_AUDIT_PENDING_STALE_MS;
  }

  configure(config: MachineExecAuditBufferConfig): void {
    if (config.maxBatchSize !== undefined) this.maxBatchSize = Math.max(1, config.maxBatchSize);
    if (config.flushIntervalMs !== undefined) this.flushIntervalMs = Math.max(1, config.flushIntervalMs);
    if (config.maxBufferSize !== undefined) this.maxBufferSize = Math.max(1, config.maxBufferSize);
    if (config.maxPendingIntents !== undefined) this.maxPendingIntents = Math.max(1, config.maxPendingIntents);
    if (config.pendingStaleMs !== undefined) this.pendingStaleMs = Math.max(1, config.pendingStaleMs);
  }

  stats(): MachineExecAuditBufferStats {
    return {
      queued: this.queue.length,
      pending: this.pendingIntents.size,
      dropped: this.droppedCount,
      flushCount: this.flushCount,
      failedFlushCount: this.failedFlushCount,
      lastFlushError: this.lastFlushError,
    };
  }

  private warnThrottled(message: string, meta?: Record<string, unknown>): void {
    const now = Date.now();
    if (now - this.lastWarnAt < AUDIT_FLUSH_WARN_INTERVAL_MS) return;
    this.lastWarnAt = now;
    logger.warn({ ...meta, queued: this.queue.length, pending: this.pendingIntents.size, dropped: this.droppedCount }, message);
  }

  private scheduleTimer(): void {
    if (this.timer !== null || this.queue.length === 0) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.sweepStalePending(Date.now());
      void this.flush({ includePending: false, onlyFullBatches: false });
    }, this.flushIntervalMs);
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private trimQueueToMax(): void {
    if (this.queue.length <= this.maxBufferSize) return;
    const excess = this.queue.length - this.maxBufferSize;
    this.queue.splice(0, excess);
    this.droppedCount += excess;
    this.warnThrottled('Machine exec audit buffer full; dropped oldest queued rows', { excess });
  }

  private sweepStalePending(now: number): void {
    if (this.pendingIntents.size === 0) return;
    for (const [correlationId, entry] of this.pendingIntents) {
      if (now - entry.stagedAt >= this.pendingStaleMs) {
        this.pendingIntents.delete(correlationId);
        this.enqueueRow(entry.row);
      }
    }
  }

  stagePending(row: BufferedAuditRow): void {
    const stagedAt = Date.now();
    if (this.pendingIntents.size >= this.maxPendingIntents) {
      this.sweepStalePending(stagedAt);
      while (this.pendingIntents.size >= this.maxPendingIntents) {
        const oldestKey = this.pendingIntents.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = this.pendingIntents.get(oldestKey)!;
        this.pendingIntents.delete(oldestKey);
        this.enqueueRow(oldest.row);
        this.warnThrottled('Machine exec audit pending intent map full; flushed oldest pending intent to queue');
      }
    }
    this.pendingIntents.set(row.correlationId, { row, stagedAt });
  }

  settlePending(correlationId: string, result: MachineExecAuditResult): boolean {
    const entry = this.pendingIntents.get(correlationId);
    if (!entry) return false;
    const staged = entry.row;
    this.pendingIntents.delete(correlationId);
    this.enqueueRow({
      ...staged,
      outcome: result.outcome,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      updatedAt: Math.max(staged.createdAt, result.now),
    });
    return true;
  }

  enqueueRow(row: BufferedAuditRow): boolean {
    this.queue.push(row);
    this.trimQueueToMax();
    if (this.queue.length >= this.maxBatchSize) {
      this.clearTimer();
      void this.flush({ includePending: false, onlyFullBatches: true });
    } else {
      this.scheduleTimer();
    }
    return true;
  }

  private restoreFailedBatch(batch: BufferedAuditRow[]): void {
    // Skip stale rows if a newer settled row with the same correlationId was already enqueued.
    const queuedIds = new Set<string>();
    const queuedTerminalIds = new Set<string>();
    for (const row of this.queue) {
      queuedIds.add(row.correlationId);
      if (row.outcome !== 'pending') queuedTerminalIds.add(row.correlationId);
    }
    const toRestore = batch.filter((row) => {
      if (!queuedIds.has(row.correlationId)) return true;
      return row.outcome !== 'pending' && !queuedTerminalIds.has(row.correlationId);
    });
    if (toRestore.length === 0) return;
    this.queue = [...toRestore, ...this.queue];
    this.trimQueueToMax();
  }

  private async drainQueue(
    db: Database,
    onlyFullBatches: boolean,
    flushedTerminalIds: Set<string>,
  ): Promise<boolean> {
    while (onlyFullBatches ? this.queue.length >= this.maxBatchSize : this.queue.length > 0) {
      const batch = this.queue.splice(0, this.maxBatchSize);
      try {
        await flushAuditRowsBatch(db, batch);
        this.flushCount += 1;
        this.lastFlushError = null;
        for (const row of batch) {
          if (row.outcome !== 'pending') flushedTerminalIds.add(row.correlationId);
        }
      } catch (err) {
        this.failedFlushCount += 1;
        this.lastFlushError = err instanceof Error ? err.message : String(err);
        this.restoreFailedBatch(batch);
        this.warnThrottled('Machine exec audit batch flush failed; retained batch for retry', { error: this.lastFlushError });
        return true;
      }
    }
    return false;
  }

  private async drain(includePending: boolean, onlyFullBatches: boolean): Promise<void> {
    const db = this.dbRef.deref();
    if (!db) {
      this.clearTimer();
      this.queue = [];
      this.pendingIntents.clear();
      return;
    }

    this.sweepStalePending(Date.now());
    const flushedTerminalIds = new Set<string>();

    // 1. Drain completed/authorized/denied queued rows first.
    let flushFailed = await this.drainQueue(db, onlyFullBatches, flushedTerminalIds);

    // 2. Optionally flush still-in-flight pending intents (used during graceful shutdown).
    // Keep them in pendingIntents so any late settle during drain upgrades the row cleanly via ON CONFLICT.
    if (includePending && !flushFailed && this.pendingIntents.size > 0) {
      const pendingSnapshot = [...this.pendingIntents.values()]
        .filter((entry) => !flushedTerminalIds.has(entry.row.correlationId))
        .map((entry) => ({ ...entry.row }));
      for (let i = 0; i < pendingSnapshot.length; i += this.maxBatchSize) {
        const batch = pendingSnapshot.slice(i, i + this.maxBatchSize);
        try {
          await flushAuditRowsBatch(db, batch);
          this.flushCount += 1;
          this.lastFlushError = null;
        } catch (err) {
          this.failedFlushCount += 1;
          this.lastFlushError = err instanceof Error ? err.message : String(err);
          this.warnThrottled('Machine exec audit pending snapshot flush failed', { error: this.lastFlushError });
          flushFailed = true;
          break;
        }
      }
      // 3. Flush any terminal rows settled while the pending snapshot write was in flight.
      if (!flushFailed && !onlyFullBatches && this.queue.length > 0) {
        flushFailed = await this.drainQueue(db, false, flushedTerminalIds);
      }
    }

    if (this.queue.length > 0) {
      this.scheduleTimer();
    } else {
      this.clearTimer();
    }
  }

  flush(options?: { includePending?: boolean; onlyFullBatches?: boolean }): Promise<void> {
    const includePending = Boolean(options?.includePending);
    const onlyFullBatches = Boolean(options?.onlyFullBatches);
    const needsQueueDrain = onlyFullBatches ? this.queue.length >= this.maxBatchSize : this.queue.length > 0;
    const needsPendingDrain = includePending && this.pendingIntents.size > 0;
    if (!this.inFlightFlush) {
      if (!needsQueueDrain && !needsPendingDrain) {
        if (this.queue.length > 0) this.scheduleTimer();
        else this.clearTimer();
        return Promise.resolve();
      }
      this.clearTimer();
      this.inFlightFlush = this.drain(includePending, onlyFullBatches)
        .catch((err) => {
          this.failedFlushCount += 1;
          this.lastFlushError = err instanceof Error ? err.message : String(err);
          this.warnThrottled('Unexpected machine exec audit flush failure', { error: this.lastFlushError });
        })
        .finally(() => {
          this.inFlightFlush = null;
        });
      return this.inFlightFlush;
    }
    // Serialize behind the active flush, then run one follow-up pass only if items remain and the active flush did not fail.
    const priorFailedCount = this.failedFlushCount;
    return this.inFlightFlush.then(() => {
      if (this.failedFlushCount > priorFailedCount) return;
      const moreQueue = onlyFullBatches ? this.queue.length >= this.maxBatchSize : this.queue.length > 0;
      const morePending = includePending && this.pendingIntents.size > 0;
      if (moreQueue || morePending) {
        return this.flush({ includePending, onlyFullBatches });
      }
      return undefined;
    });
  }

  clearForTests(): void {
    this.clearTimer();
    this.queue = [];
    this.pendingIntents.clear();
    this.droppedCount = 0;
    this.flushCount = 0;
    this.failedFlushCount = 0;
    this.lastFlushError = null;
    this.lastWarnAt = 0;
  }
}

const buffersByDb = new WeakMap<Database, AuditWriteBuffer>();
const activeBufferRefs = new Set<WeakRef<AuditWriteBuffer>>();

function getOrCreateAuditBuffer(db: Database): AuditWriteBuffer {
  let buf = buffersByDb.get(db);
  if (!buf) {
    buf = new AuditWriteBuffer(db);
    buffersByDb.set(db, buf);
    activeBufferRefs.add(new WeakRef(buf));
  }
  return buf;
}

/** Stage an in-flight execute-class intent in memory (zero PG writes until settled or shutdown). */
export function stageMachineExecAuditIntent(db: Database, intent: MachineExecAuditIntent): void {
  const buf = getOrCreateAuditBuffer(db);
  buf.stagePending({
    correlationId: intent.correlationId,
    userId: intent.userId,
    sourceServerId: intent.sourceServerId,
    targetServerId: intent.targetServerId,
    commandSha256: intent.commandSha256,
    commandLength: intent.commandLength,
    shell: intent.shell,
    outcome: 'pending',
    exitCode: null,
    timedOut: false,
    durationMs: 0,
    createdAt: intent.now,
    updatedAt: intent.now,
    action: intent.action ?? MACHINE_ACTION.EXEC,
    decision: 'allowed',
    reason: null,
    delegatedActorUserId: intent.delegatedActorUserId ?? null,
    accessSource: intent.accessSource ?? null,
  });
}

/** Coalesce a staged pending intent with its terminal result and enqueue one row for async batch insert. */
export function settleMachineExecAuditIntent(
  db: Database,
  correlationId: string,
  result: MachineExecAuditResult,
): boolean {
  const buf = buffersByDb.get(db);
  if (!buf) return false;
  return buf.settlePending(correlationId, result);
}

/** Flush queued (and optionally in-flight pending) audit rows for a single `Database`. Never rejects. */
export function flushMachineExecAuditBuffer(
  db: Database,
  options?: { includePending?: boolean },
): Promise<void> {
  const buf = buffersByDb.get(db);
  if (!buf) return Promise.resolve();
  return buf.flush(options);
}

/** Flush all live per-`Database` audit buffers with a bounded timeout (used during graceful shutdown). */
export async function flushAllMachineExecAuditBuffers(
  options?: { includePending?: boolean; timeoutMs?: number },
): Promise<void> {
  const includePending = Boolean(options?.includePending);
  const timeoutMs = options?.timeoutMs ?? MACHINE_EXEC_AUDIT_SHUTDOWN_TIMEOUT_MS;
  const tasks: Promise<void>[] = [];
  for (const ref of activeBufferRefs) {
    const buf = ref.deref();
    if (!buf) {
      activeBufferRefs.delete(ref);
      continue;
    }
    tasks.push(buf.flush({ includePending }));
  }
  if (tasks.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      Promise.allSettled(tasks).then(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timer = null;
          logger.warn({ timeoutMs, bufferCount: tasks.length }, 'Timed out waiting for machine exec audit buffer flush during shutdown');
          resolve();
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export function getMachineExecAuditBufferStats(db: Database): MachineExecAuditBufferStats {
  const buf = buffersByDb.get(db);
  if (!buf) {
    return { queued: 0, pending: 0, dropped: 0, flushCount: 0, failedFlushCount: 0, lastFlushError: null };
  }
  return buf.stats();
}

export function configureMachineExecAuditBufferForTests(
  db: Database,
  config: MachineExecAuditBufferConfig,
): void {
  getOrCreateAuditBuffer(db).configure(config);
}

export function resetMachineExecAuditBuffersForTests(): void {
  for (const ref of activeBufferRefs) {
    ref.deref()?.clearForTests();
  }
  activeBufferRefs.clear();
}

/** Persist dispatch intent directly to PostgreSQL (retained for direct SQL/constraint tests). */
export async function createMachineExecAuditIntent(
  db: Database,
  intent: MachineExecAuditIntent,
): Promise<void> {
  const result = await db.execute(
    `INSERT INTO machine_exec_audit
       (correlation_id, user_id, source_server_id, target_server_id,
        command_sha256, command_length, shell, outcome, created_at, updated_at,
        action, decision, delegated_actor_user_id, access_source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $8, $9, 'allowed', $10, $11)`,
    [
      intent.correlationId,
      intent.userId,
      intent.sourceServerId,
      intent.targetServerId,
      intent.commandSha256,
      intent.commandLength,
      intent.shell,
      intent.now,
      intent.action ?? MACHINE_ACTION.EXEC,
      intent.delegatedActorUserId ?? null,
      intent.accessSource ?? null,
    ],
  );
  if (result.changes !== 1) throw new Error('machine_exec_audit_intent_not_persisted');
}

function isMissingAdmissionEpochObjectError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === '42P01' || code === '42883') return true;
  const msg = (err as { message?: unknown }).message;
  return typeof msg === 'string' && (
    /relation ["']?machine_admission_epochs["']? does not exist/i.test(msg)
    || /function record_machine_exec_intent_with_epochs\(/i.test(msg)
  );
}

/**
 * Persist dispatch intent AND read the post-INSERT monotonic `machine_admission_epochs` sums
 * in a single PostgreSQL round trip via the `VOLATILE` function `record_machine_exec_intent_with_epochs`.
 * Retained for direct SQL/integration verification.
 */
export async function createMachineExecAuditIntentWithEpoch(
  db: Database,
  intent: MachineExecAuditIntent,
  admissionScopeKeys: readonly string[],
  authScopeKeys?: readonly string[],
): Promise<{ admissionEpoch: number | null; authEpoch: number | null }> {
  if (admissionScopeKeys.length === 0 || typeof (db as { queryOne?: unknown }).queryOne !== 'function') {
    await createMachineExecAuditIntent(db, intent);
    return { admissionEpoch: null, authEpoch: null };
  }
  const effectiveAuthScopeKeys = authScopeKeys && authScopeKeys.length > 0 ? authScopeKeys : admissionScopeKeys;
  try {
    const row = await db.queryOne<{ admission_epoch?: number | string | null; auth_epoch?: number | string | null }>(
      `SELECT admission_epoch, auth_epoch
         FROM record_machine_exec_intent_with_epochs(
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::text[], $13::text[]
         )`,
      [
        intent.correlationId,
        intent.userId,
        intent.sourceServerId,
        intent.targetServerId,
        intent.commandSha256,
        intent.commandLength,
        intent.shell,
        intent.now,
        intent.action ?? MACHINE_ACTION.EXEC,
        intent.delegatedActorUserId ?? null,
        intent.accessSource ?? null,
        [...admissionScopeKeys],
        [...effectiveAuthScopeKeys],
      ],
    );
    if (!row) throw new Error('machine_exec_audit_intent_not_persisted');
    const parse = (raw: unknown): number | null => (
      typeof raw === 'number'
        ? (Number.isFinite(raw) ? raw : null)
        : (typeof raw === 'string' && raw.trim().length > 0 && Number.isFinite(Number(raw)) ? Number(raw) : null)
    );
    return {
      admissionEpoch: parse(row.admission_epoch),
      authEpoch: row.auth_epoch === undefined ? null : parse(row.auth_epoch),
    };
  } catch (err) {
    if (isMissingAdmissionEpochObjectError(err)) {
      await createMachineExecAuditIntent(db, intent);
      return { admissionEpoch: null, authEpoch: null };
    }
    throw err;
  }
}

/**
 * Update the same semantic row directly in PostgreSQL (retained for direct SQL/constraint tests).
 */
export async function updateMachineExecAuditResult(
  db: Database,
  correlationId: string,
  result: MachineExecAuditResult,
): Promise<boolean> {
  const updated = await db.execute(
    `UPDATE machine_exec_audit
        SET outcome = $2, exit_code = $3, timed_out = $4,
            duration_ms = $5, updated_at = $6
      WHERE correlation_id = $1`,
    [
      correlationId,
      result.outcome,
      result.exitCode,
      result.timedOut,
      result.durationMs,
      result.now,
    ],
  );
  return updated.changes === 1;
}

/**
 * Enqueue a REFUSED (or rate-limited) execute-class attempt into the async batch buffer.
 * Never stores command plaintext (hash and length only).
 */
export async function recordMachineActionDenial(db: Database, denial: MachineActionDenialAudit): Promise<boolean> {
  const buf = getOrCreateAuditBuffer(db);
  return buf.enqueueRow({
    correlationId: denial.correlationId,
    userId: denial.userId,
    sourceServerId: denial.sourceServerId,
    targetServerId: denial.targetServerId,
    commandSha256: denial.commandSha256,
    commandLength: denial.commandLength,
    shell: denial.action,
    outcome: 'denied',
    exitCode: null,
    timedOut: false,
    durationMs: 0,
    createdAt: denial.now,
    updatedAt: denial.now,
    action: denial.action,
    decision: 'denied',
    reason: denial.reason,
    delegatedActorUserId: denial.delegatedActorUserId ?? null,
    accessSource: denial.accessSource ?? null,
  });
}

/** Enqueue an admitted single-stage execute-class action (file-transfer, port-forward) into the async batch buffer. */
export async function recordMachineActionAuthorized(db: Database, intent: MachineExecAuditIntent): Promise<void> {
  const buf = getOrCreateAuditBuffer(db);
  buf.enqueueRow({
    correlationId: intent.correlationId,
    userId: intent.userId,
    sourceServerId: intent.sourceServerId,
    targetServerId: intent.targetServerId,
    commandSha256: intent.commandSha256,
    commandLength: intent.commandLength,
    shell: intent.shell,
    outcome: 'authorized',
    exitCode: null,
    timedOut: false,
    durationMs: 0,
    createdAt: intent.now,
    updatedAt: intent.now,
    action: intent.action ?? MACHINE_ACTION.EXEC,
    decision: 'allowed',
    reason: null,
    delegatedActorUserId: intent.delegatedActorUserId ?? null,
    accessSource: intent.accessSource ?? null,
  });
}

export interface MachineActionAuditView {
  correlationId: string;
  action: string;
  decision: string;
  reason: string | null;
  outcome: string;
  actorUserId: string;
  delegatedActorUserId: string | null;
  sourceServerId: string | null;
  accessSource: string | null;
  commandSha256: string;
  commandLength: number;
  createdAt: number;
}

/**
 * What the device OWNER may read about attempts on one device (no command text exists to leak).
 * Flushes any queued records for this DB first for read-your-writes consistency.
 */
export async function listMachineActionAudit(
  db: Database,
  targetServerId: string,
  options: { limit: number; before?: number; decision?: 'allowed' | 'denied' },
): Promise<MachineActionAuditView[]> {
  await flushMachineExecAuditBuffer(db);
  const rows = await db.query<{
    correlation_id: string; action: string; decision: string; reason: string | null; outcome: string; user_id: string;
    delegated_actor_user_id: string | null; source_server_id: string | null; access_source: string | null;
    command_sha256: string; command_length: number; created_at: number;
  }>(
    `SELECT correlation_id, action, decision, reason, outcome, user_id, delegated_actor_user_id, source_server_id,
            access_source, command_sha256, command_length, created_at
       FROM machine_exec_audit
      WHERE target_server_id = $1
        AND ($2::bigint IS NULL OR created_at < $2)
        AND ($3::text IS NULL OR decision = $3)
      ORDER BY created_at DESC, correlation_id DESC
      LIMIT $4`,
    [targetServerId, options.before ?? null, options.decision ?? null, options.limit],
  );
  return rows.map((row) => ({
    correlationId: row.correlation_id,
    action: row.action,
    decision: row.decision,
    reason: row.reason,
    outcome: row.outcome,
    actorUserId: row.user_id,
    delegatedActorUserId: row.delegated_actor_user_id,
    sourceServerId: row.source_server_id,
    accessSource: row.access_source,
    commandSha256: row.command_sha256,
    commandLength: Number(row.command_length),
    createdAt: Number(row.created_at),
  }));
}
