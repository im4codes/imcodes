import type { RemoteExecOutcome } from '../../../shared/remote-exec.js';
import { MACHINE_ACTION, type MachineAction, type MachineDenialReason } from '../../../shared/machine-access-policy.js';
import type { Database } from '../db/client.js';
import logger from '../util/logger.js';

export const MACHINE_EXEC_AUDIT_MAX_BATCH_SIZE = 100;
export const MACHINE_EXEC_AUDIT_FLUSH_INTERVAL_MS = 1_000;
export const MACHINE_EXEC_AUDIT_MAX_BUFFER_SIZE = 10_000;
export const MACHINE_EXEC_AUDIT_MAX_PENDING_INTENTS = 10_000;
export const MACHINE_EXEC_AUDIT_PENDING_STALE_MS = 15 * 60 * 1_000;
export const MACHINE_EXEC_AUDIT_READ_FLUSH_TIMEOUT_MS = 1_500;
export const MACHINE_EXEC_AUDIT_WRITE_TIMEOUT_MS = 10_000;
export const MACHINE_EXEC_AUDIT_SHUTDOWN_TIMEOUT_MS = 5_000;
const AUDIT_FLUSH_WARN_INTERVAL_MS = 30_000;
const PENDING_SWEEP_MAX_INTERVAL_MS = 60_000;
const DETERMINISTIC_ROW_PG_ERROR_CODES = new Set([
  '23503', // foreign_key_violation (e.g. deleted user_id)
  '23502', // not_null_violation
  '23514', // check_violation
  '22P02', // invalid_text_representation
  '22001', // string_data_right_truncation
  '22003', // numeric_value_out_of_range
  '22007', // invalid_datetime_format
]);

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

export interface MachineExecAuditHandle {
  readonly correlationId: string;
  readonly row: BufferedAuditRow;
}

export interface MachineExecAuditBufferConfig {
  maxBatchSize?: number;
  flushIntervalMs?: number;
  maxBufferSize?: number;
  maxPendingIntents?: number;
  pendingStaleMs?: number;
  readFlushTimeoutMs?: number;
  writeAttemptTimeoutMs?: number;
}

export interface MachineExecAuditBufferStats {
  queued: number;
  pending: number;
  dropped: number;
  poisonDropped: number;
  flushCount: number;
  failedFlushCount: number;
  lastFlushError: string | null;
  activeWaiters: number;
  lastFlushedTerminalIdsSize: number;
}

function getDeterministicRowPgErrorCode(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && DETERMINISTIC_ROW_PG_ERROR_CODES.has(code)) return code;
  const cause = (err as { cause?: unknown }).cause;
  if (cause && typeof cause === 'object') {
    const causeCode = (cause as { code?: unknown }).code;
    if (typeof causeCode === 'string' && DETERMINISTIC_ROW_PG_ERROR_CODES.has(causeCode)) return causeCode;
  }
  return null;
}

class BatchFlushTransientError extends Error {
  constructor(
    readonly causeError: unknown,
    readonly remainingRows: BufferedAuditRow[],
  ) {
    super(causeError instanceof Error ? causeError.message : String(causeError));
  }
}

async function runWithRejectTimeout(promise: Promise<void>, timeoutMs: number): Promise<void> {
  // Attach a no-op rejection handler on the underlying promise so a late rejection
  // after timeout never becomes an unhandledRejection.
  promise.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timer = null;
          reject(new Error(`machine_exec_audit_write_timeout_${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function waitWithOptionalTimeout(
  promise: Promise<void>,
  timeoutMs: number | undefined,
  onTimeout?: () => void,
): Promise<boolean> {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    await promise;
    return true;
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timer = null;
          timedOut = true;
          onTimeout?.();
          resolve();
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
    return !timedOut;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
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

function canCancelDatabaseWrite(db: Database): boolean {
  const candidate = db as Database & { executeWithTimeout?: unknown; hasPool?: () => boolean };
  if (typeof candidate.executeWithTimeout !== 'function') return false;
  if (typeof candidate.hasPool === 'function') return candidate.hasPool();
  return true;
}

async function flushAuditRowsBatch(
  db: Database,
  rows: readonly BufferedAuditRow[],
  timeoutMs?: number,
): Promise<void> {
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
  if (timeoutMs !== undefined && canCancelDatabaseWrite(db)) {
    await db.executeWithTimeout(sql, params, timeoutMs);
  } else {
    await db.execute(sql, params);
  }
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
  private pendingSweepTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlightFlush: Promise<void> | null = null;
  private activeUnboundedWrite: Promise<void> | null = null;
  private retryNotBeforeMs = 0;
  private readonly flushWaiters = new Set<() => void>();
  private lastFlushedTerminalIdsSize = 0;
  private requestedFlushMode: 'none' | 'full_batches' | 'all' = 'none';
  private requestedIncludePending = false;
  private droppedCount = 0;
  private poisonDroppedCount = 0;
  private flushCount = 0;
  private failedFlushCount = 0;
  private lastFlushError: string | null = null;
  private lastWarnAt = 0;

  private maxBatchSize: number;
  private flushIntervalMs: number;
  private maxBufferSize: number;
  private maxPendingIntents: number;
  private pendingStaleMs: number;
  private readFlushTimeoutMs: number;
  private writeAttemptTimeoutMs: number;

  constructor(db: Database, config?: MachineExecAuditBufferConfig) {
    this.dbRef = new WeakRef(db);
    this.maxBatchSize = config?.maxBatchSize ?? MACHINE_EXEC_AUDIT_MAX_BATCH_SIZE;
    this.flushIntervalMs = config?.flushIntervalMs ?? MACHINE_EXEC_AUDIT_FLUSH_INTERVAL_MS;
    this.maxBufferSize = config?.maxBufferSize ?? MACHINE_EXEC_AUDIT_MAX_BUFFER_SIZE;
    this.maxPendingIntents = config?.maxPendingIntents ?? MACHINE_EXEC_AUDIT_MAX_PENDING_INTENTS;
    this.pendingStaleMs = config?.pendingStaleMs ?? MACHINE_EXEC_AUDIT_PENDING_STALE_MS;
    this.readFlushTimeoutMs = config?.readFlushTimeoutMs ?? MACHINE_EXEC_AUDIT_READ_FLUSH_TIMEOUT_MS;
    this.writeAttemptTimeoutMs = config?.writeAttemptTimeoutMs ?? MACHINE_EXEC_AUDIT_WRITE_TIMEOUT_MS;
  }

  configure(config: MachineExecAuditBufferConfig): void {
    if (config.maxBatchSize !== undefined) this.maxBatchSize = Math.max(1, config.maxBatchSize);
    if (config.flushIntervalMs !== undefined) this.flushIntervalMs = Math.max(1, config.flushIntervalMs);
    if (config.maxBufferSize !== undefined) this.maxBufferSize = Math.max(1, config.maxBufferSize);
    if (config.maxPendingIntents !== undefined) this.maxPendingIntents = Math.max(1, config.maxPendingIntents);
    if (config.pendingStaleMs !== undefined) {
      this.pendingStaleMs = Math.max(1, config.pendingStaleMs);
      if (this.pendingIntents.size > 0) {
        this.clearPendingSweepTimer();
        this.schedulePendingSweepTimer();
      }
    }
    if (config.readFlushTimeoutMs !== undefined) this.readFlushTimeoutMs = Math.max(1, config.readFlushTimeoutMs);
    if (config.writeAttemptTimeoutMs !== undefined) this.writeAttemptTimeoutMs = Math.max(1, config.writeAttemptTimeoutMs);
  }

  getReadFlushTimeoutMs(): number {
    return this.readFlushTimeoutMs;
  }

  stats(): MachineExecAuditBufferStats {
    return {
      queued: this.queue.length,
      pending: this.pendingIntents.size,
      dropped: this.droppedCount,
      poisonDropped: this.poisonDroppedCount,
      flushCount: this.flushCount,
      failedFlushCount: this.failedFlushCount,
      lastFlushError: this.lastFlushError,
      activeWaiters: this.flushWaiters.size,
      lastFlushedTerminalIdsSize: this.lastFlushedTerminalIdsSize,
    };
  }

  private warnThrottled(message: string, meta?: Record<string, unknown>): void {
    const now = Date.now();
    if (now - this.lastWarnAt < AUDIT_FLUSH_WARN_INTERVAL_MS) return;
    this.lastWarnAt = now;
    logger.warn({ ...meta, queued: this.queue.length, pending: this.pendingIntents.size, dropped: this.droppedCount, poisonDropped: this.poisonDroppedCount }, message);
  }

  private scheduleTimer(): void {
    if (this.timer !== null || this.queue.length === 0 || this.activeUnboundedWrite !== null) return;
    const cooldownRemainingMs = Math.max(0, this.retryNotBeforeMs - Date.now());
    const delayMs = Math.max(this.flushIntervalMs, cooldownRemainingMs);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.activeUnboundedWrite !== null) return;
      if (Date.now() < this.retryNotBeforeMs) {
        this.scheduleTimer();
        return;
      }
      if (this.sweepStalePending(Date.now()) > 0 || this.queue.length > 0) {
        this.requestBackgroundFlush('all');
      }
    }, delayMs);
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private schedulePendingSweepTimer(): void {
    if (this.pendingSweepTimer !== null || this.pendingIntents.size === 0) return;
    const delayMs = Math.max(1, Math.min(this.pendingStaleMs, PENDING_SWEEP_MAX_INTERVAL_MS));
    this.pendingSweepTimer = setTimeout(() => {
      this.pendingSweepTimer = null;
      const moved = this.sweepStalePending(Date.now());
      if (moved > 0) {
        this.requestBackgroundFlush('all');
      }
      if (this.pendingIntents.size > 0) {
        this.schedulePendingSweepTimer();
      }
    }, delayMs);
    this.pendingSweepTimer.unref?.();
  }

  private clearPendingSweepTimer(): void {
    if (this.pendingSweepTimer !== null) {
      clearTimeout(this.pendingSweepTimer);
      this.pendingSweepTimer = null;
    }
  }

  private trimQueueToMax(): void {
    if (this.queue.length <= this.maxBufferSize) return;
    const excess = this.queue.length - this.maxBufferSize;
    this.queue.splice(0, excess);
    this.droppedCount += excess;
    this.warnThrottled('Machine exec audit buffer full; dropped oldest queued rows', { excess });
  }

  /** Move stale pending intents into the queue without re-entering flush(). Returns moved count. */
  private sweepStalePending(now: number): number {
    if (this.pendingIntents.size === 0) return 0;
    let moved = 0;
    for (const [correlationId, entry] of this.pendingIntents) {
      if (now - entry.stagedAt >= this.pendingStaleMs) {
        this.pendingIntents.delete(correlationId);
        this.queue.push(entry.row);
        moved += 1;
      }
    }
    if (moved > 0) this.trimQueueToMax();
    if (this.pendingIntents.size === 0) this.clearPendingSweepTimer();
    return moved;
  }

  stagePending(row: BufferedAuditRow): MachineExecAuditHandle {
    const stagedAt = Date.now();
    let evicted = 0;
    if (this.pendingIntents.size >= this.maxPendingIntents) {
      evicted += this.sweepStalePending(stagedAt);
      while (this.pendingIntents.size >= this.maxPendingIntents) {
        const oldestKey = this.pendingIntents.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = this.pendingIntents.get(oldestKey)!;
        this.pendingIntents.delete(oldestKey);
        this.queue.push(oldest.row);
        evicted += 1;
        this.warnThrottled('Machine exec audit pending intent map full; flushed oldest pending intent to queue');
      }
      if (evicted > 0) {
        this.trimQueueToMax();
        if (this.queue.length >= this.maxBatchSize) {
          this.requestBackgroundFlush('full_batches');
        } else {
          this.scheduleTimer();
        }
      }
    }
    this.pendingIntents.set(row.correlationId, { row, stagedAt });
    this.schedulePendingSweepTimer();
    return { correlationId: row.correlationId, row };
  }

  settlePending(
    correlationId: string,
    result: MachineExecAuditResult,
    handle?: MachineExecAuditHandle,
  ): boolean {
    const entry = this.pendingIntents.get(correlationId);
    const staged = entry?.row ?? (handle?.correlationId === correlationId ? handle.row : undefined);
    if (!staged) return false;
    if (entry) {
      this.pendingIntents.delete(correlationId);
      if (this.pendingIntents.size === 0) this.clearPendingSweepTimer();
    }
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
      this.requestBackgroundFlush('full_batches');
    } else {
      this.scheduleTimer();
    }
    return true;
  }

  private upgradeRequestedMode(mode: 'full_batches' | 'all', includePending: boolean): void {
    if (mode === 'all') {
      this.requestedFlushMode = 'all';
    } else if (this.requestedFlushMode === 'none') {
      this.requestedFlushMode = 'full_batches';
    }
    if (includePending) this.requestedIncludePending = true;
  }

  /** Request a background drain with O(1) state and zero per-caller Promise callbacks. */
  private requestBackgroundFlush(mode: 'full_batches' | 'all'): void {
    this.upgradeRequestedMode(mode, false);
    if (this.inFlightFlush !== null || this.activeUnboundedWrite !== null) return;
    if (Date.now() < this.retryNotBeforeMs) {
      this.scheduleTimer();
      return;
    }
    this.startFlushRunner();
  }

  private notifyFlushWaiters(): void {
    if (this.flushWaiters.size === 0) return;
    const waiters = [...this.flushWaiters];
    this.flushWaiters.clear();
    for (const wake of waiters) wake();
  }

  /** Wait for the active flush or unsettled unpooled write with self-removal on timeout. */
  private waitForCurrentFlush(timeoutMs?: number): Promise<void> {
    if (this.inFlightFlush === null && this.activeUnboundedWrite === null) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        this.flushWaiters.delete(finish);
        resolve();
      };
      this.flushWaiters.add(finish);
      if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs >= 0) {
        timer = setTimeout(finish, timeoutMs);
        timer.unref?.();
      }
    });
  }

  private startFlushRunner(): void {
    if (this.activeUnboundedWrite !== null) return;
    this.clearTimer();
    let resolveRunner!: () => void;
    // Assign inFlightFlush synchronously BEFORE any drain/sweep code runs so re-entry is impossible.
    this.inFlightFlush = new Promise<void>((resolve) => {
      resolveRunner = resolve;
    });
    void this.runFlushLoop()
      .catch((err) => {
        this.failedFlushCount += 1;
        this.lastFlushError = err instanceof Error ? err.message : String(err);
        this.warnThrottled('Unexpected machine exec audit flush failure', { error: this.lastFlushError });
      })
      .finally(() => {
        this.inFlightFlush = null;
        if (this.queue.length > 0 && this.activeUnboundedWrite === null) {
          this.scheduleTimer();
        } else {
          this.clearTimer();
        }
        if (this.pendingIntents.size > 0) {
          this.schedulePendingSweepTimer();
        } else {
          this.clearPendingSweepTimer();
        }
        this.notifyFlushWaiters();
        resolveRunner();
      });
  }

  private async runFlushLoop(): Promise<void> {
    while (this.requestedFlushMode !== 'none' || this.requestedIncludePending) {
      const mode = this.requestedFlushMode === 'none' ? 'all' : this.requestedFlushMode;
      const includePending = this.requestedIncludePending;
      this.requestedFlushMode = 'none';
      this.requestedIncludePending = false;
      const flushFailed = await this.drain(includePending, mode === 'full_batches');
      if (flushFailed) {
        // Stop draining on transient DB failure; timer schedules a bounded retry later.
        this.requestedFlushMode = 'none';
        this.requestedIncludePending = false;
        break;
      }
    }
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

  /**
   * Flush a batch with binary-split poison-row isolation on deterministic PG row-constraint errors
   * (e.g. 23503 foreign_key_violation after user deletion) so healthy rows always persist.
   * When `flushedPendingIds` is provided (only during `includePending` snapshot flushes), tracks
   * only correlationIds that are currently staged in `pendingIntents` so memory stays strictly bounded.
   */
  private async flushBatchWithPoisonIsolation(
    db: Database,
    batch: BufferedAuditRow[],
    flushedPendingIds: Set<string> | null,
  ): Promise<void> {
    const deduped = dedupeBatchRows(batch);
    if (deduped.length === 0) return;
    const stack: BufferedAuditRow[][] = [deduped];
    while (stack.length > 0) {
      const chunk = stack.pop()!;
      if (chunk.length === 0) continue;
      try {
        if (canCancelDatabaseWrite(db)) {
          await flushAuditRowsBatch(db, chunk, this.writeAttemptTimeoutMs);
        } else {
          // Unpooled / non-cancellable Database: NEVER launch a second overlapping execute()
          // while an earlier write Promise is still unsettled. Track it and wait for settlement
          // before allowing any retry, while still letting callers/reads time out cleanly.
          const writePromise = flushAuditRowsBatch(db, chunk);
          let settled = false;
          const tracked = writePromise.finally(() => {
            settled = true;
            if (this.activeUnboundedWrite === tracked) {
              this.activeUnboundedWrite = null;
              if (this.queue.length > 0 && this.inFlightFlush === null) {
                this.scheduleTimer();
              }
              this.notifyFlushWaiters();
            }
          });
          tracked.catch(() => {});
          try {
            await runWithRejectTimeout(tracked, this.writeAttemptTimeoutMs);
          } catch (timeoutOrErr) {
            if (!settled) {
              this.activeUnboundedWrite = tracked;
            }
            throw timeoutOrErr;
          }
        }
        this.flushCount += 1;
        this.lastFlushError = null;
        if (flushedPendingIds !== null) {
          for (const row of chunk) {
            if (row.outcome !== 'pending' && this.pendingIntents.has(row.correlationId)) {
              flushedPendingIds.add(row.correlationId);
            }
          }
        }
      } catch (err) {
        const pgCode = getDeterministicRowPgErrorCode(err);
        if (!pgCode) {
          const remaining = [...chunk];
          while (stack.length > 0) remaining.push(...stack.pop()!);
          throw new BatchFlushTransientError(err, remaining);
        }
        if (chunk.length === 1) {
          this.droppedCount += 1;
          this.poisonDroppedCount += 1;
          this.lastFlushError = err instanceof Error ? err.message : String(err);
          this.warnThrottled('Dropped poison machine exec audit row on deterministic PG constraint error', {
            pgCode,
            correlationId: chunk[0]!.correlationId,
            targetServerId: chunk[0]!.targetServerId,
          });
          continue;
        }
        const mid = Math.floor(chunk.length / 2);
        stack.push(chunk.slice(mid));
        stack.push(chunk.slice(0, mid));
      }
    }
  }

  private async drainQueue(
    db: Database,
    onlyFullBatches: boolean,
    flushedPendingIds: Set<string> | null,
  ): Promise<boolean> {
    while (onlyFullBatches ? this.queue.length >= this.maxBatchSize : this.queue.length > 0) {
      const batch = this.queue.splice(0, this.maxBatchSize);
      try {
        await this.flushBatchWithPoisonIsolation(db, batch, flushedPendingIds);
      } catch (err) {
        const cause = err instanceof BatchFlushTransientError ? err.causeError : err;
        const toRestore = err instanceof BatchFlushTransientError ? err.remainingRows : batch;
        const retryNotBeforeMs = cause && typeof cause === 'object'
          ? (cause as { retryNotBeforeMs?: unknown }).retryNotBeforeMs
          : undefined;
        if (typeof retryNotBeforeMs === 'number' && Number.isFinite(retryNotBeforeMs)) {
          this.retryNotBeforeMs = Math.max(this.retryNotBeforeMs, retryNotBeforeMs);
        }
        this.failedFlushCount += 1;
        this.lastFlushError = cause instanceof Error ? cause.message : String(cause);
        this.restoreFailedBatch(toRestore);
        this.warnThrottled('Machine exec audit batch flush failed; retained batch for retry', { error: this.lastFlushError });
        return true;
      }
    }
    return false;
  }

  private async drain(includePending: boolean, onlyFullBatches: boolean): Promise<boolean> {
    const db = this.dbRef.deref();
    if (!db) {
      this.clearTimer();
      this.clearPendingSweepTimer();
      this.queue = [];
      this.pendingIntents.clear();
      this.lastFlushedTerminalIdsSize = 0;
      return false;
    }

    this.sweepStalePending(Date.now());
    // Only allocate dedupe set when snapshotting pendingIntents (bounded by maxPendingIntents).
    const flushedPendingIds = includePending && this.pendingIntents.size > 0 ? new Set<string>() : null;

    // 1. Drain completed/authorized/denied queued rows first.
    let flushFailed = await this.drainQueue(db, onlyFullBatches, flushedPendingIds);
    this.lastFlushedTerminalIdsSize = flushedPendingIds?.size ?? 0;

    // 2. Optionally flush still-in-flight pending intents (used during graceful shutdown).
    // Keep them in pendingIntents so any late settle during drain upgrades the row cleanly via ON CONFLICT.
    if (includePending && !flushFailed && this.pendingIntents.size > 0) {
      const pendingSnapshot = [...this.pendingIntents.values()]
        .filter((entry) => !flushedPendingIds?.has(entry.row.correlationId))
        .map((entry) => ({ ...entry.row }));
      for (let i = 0; i < pendingSnapshot.length; i += this.maxBatchSize) {
        const batch = pendingSnapshot.slice(i, i + this.maxBatchSize);
        try {
          await this.flushBatchWithPoisonIsolation(db, batch, null);
        } catch (err) {
          const cause = err instanceof BatchFlushTransientError ? err.causeError : err;
          this.failedFlushCount += 1;
          this.lastFlushError = cause instanceof Error ? cause.message : String(cause);
          this.warnThrottled('Machine exec audit pending snapshot flush failed', { error: this.lastFlushError });
          flushFailed = true;
          break;
        }
      }
      // 3. Flush any terminal rows settled while the pending snapshot write was in flight.
      if (!flushFailed && !onlyFullBatches && this.queue.length > 0) {
        flushFailed = await this.drainQueue(db, false, null);
      }
    }

    return flushFailed;
  }

  flush(options?: { includePending?: boolean; timeoutMs?: number; waitForCooldown?: boolean }): Promise<void> {
    if (options?.waitForCooldown) {
      return this.flushWithCooldownBudget(options);
    }
    const includePending = Boolean(options?.includePending);
    this.sweepStalePending(Date.now());
    if (this.activeUnboundedWrite !== null) {
      // An unpooled/non-cancellable write is still in flight: wait boundedly with self-removing
      // waiter (zero listener leak) instead of stacking another overlapping db.execute() call.
      return this.waitForCurrentFlush(options?.timeoutMs);
    }
    if (Date.now() < this.retryNotBeforeMs) {
      // An unconfirmed socket-destroy timeout is cooling down for the server-side
      // statement_timeout window; schedule retry after cooldown instead of overlapping.
      this.scheduleTimer();
      return Promise.resolve();
    }
    if (this.queue.length === 0 && (!includePending || this.pendingIntents.size === 0)) {
      if (this.inFlightFlush) {
        return this.waitForCurrentFlush(options?.timeoutMs);
      }
      this.clearTimer();
      return Promise.resolve();
    }
    this.upgradeRequestedMode('all', includePending);
    if (this.inFlightFlush === null) {
      this.startFlushRunner();
    }
    return this.waitForCurrentFlush(options?.timeoutMs);
  }

  /**
   * Shutdown-safe flush: waits out any retry cooldown that fits inside the remaining
   * budget, then drains queued + pending rows via the same single-flight runner before
   * returning so `db.close()` never tears down the pool prematurely. If the cooldown
   * exceeds the budget or a non-cooldown failure occurs, exits cleanly within deadline.
   */
  private async flushWithCooldownBudget(options: {
    includePending?: boolean;
    timeoutMs?: number;
  }): Promise<void> {
    const includePending = Boolean(options.includePending);
    const timeoutMs = options.timeoutMs ?? MACHINE_EXEC_AUDIT_SHUTDOWN_TIMEOUT_MS;
    const deadline = Date.now() + Math.max(0, timeoutMs);

    while (this.dbRef.deref()) {
      this.sweepStalePending(Date.now());
      const hasWork = this.queue.length > 0 || (includePending && this.pendingIntents.size > 0);
      if (!hasWork && this.inFlightFlush === null && this.activeUnboundedWrite === null) {
        this.clearTimer();
        return;
      }

      if (this.activeUnboundedWrite !== null) {
        const remaining = Math.max(0, deadline - Date.now());
        if (remaining === 0) return;
        await this.waitForCurrentFlush(remaining);
        if (this.activeUnboundedWrite !== null) return;
        continue;
      }

      if (this.inFlightFlush !== null) {
        const remaining = Math.max(0, deadline - Date.now());
        if (remaining === 0) return;
        await this.waitForCurrentFlush(remaining);
        if (this.inFlightFlush !== null) return;
        continue;
      }

      const now = Date.now();
      if (now < this.retryNotBeforeMs) {
        const remainingCooldown = this.retryNotBeforeMs - now;
        const remainingBudget = deadline - now;
        if (remainingCooldown >= remainingBudget) {
          this.scheduleTimer();
          return;
        }
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, remainingCooldown);
          t.unref?.();
        });
        continue;
      }

      const remaining = Math.max(0, deadline - Date.now());
      if (remaining === 0) return;
      const failedBefore = this.failedFlushCount;
      this.upgradeRequestedMode('all', includePending);
      this.startFlushRunner();
      await this.waitForCurrentFlush(remaining);
      if (this.inFlightFlush !== null) return;

      const stillHasWork = this.queue.length > 0;
      if (this.failedFlushCount === failedBefore) {
        // Runner completed without error (both queued rows and the pending snapshot
        // were flushed when includePending=true). Exit immediately unless new settled
        // rows were enqueued right as the runner finished.
        if (!stillHasWork) return;
        continue;
      }
      // Retry inside shutdown only if the failure set a cooldown that fits in remaining budget.
      if (this.retryNotBeforeMs > Date.now() && this.retryNotBeforeMs <= deadline) {
        continue;
      }
      return;
    }
  }

  clearForTests(): void {
    this.clearTimer();
    this.clearPendingSweepTimer();
    this.notifyFlushWaiters();
    this.activeUnboundedWrite = null;
    this.retryNotBeforeMs = 0;
    this.requestedFlushMode = 'none';
    this.requestedIncludePending = false;
    this.lastFlushedTerminalIdsSize = 0;
    this.queue = [];
    this.pendingIntents.clear();
    this.droppedCount = 0;
    this.poisonDroppedCount = 0;
    this.flushCount = 0;
    this.failedFlushCount = 0;
    this.lastFlushError = null;
    this.lastWarnAt = 0;
  }
}

const buffersByDb = new WeakMap<Database, AuditWriteBuffer>();
const activeBufferRefs = new Set<WeakRef<AuditWriteBuffer>>();

function pruneDeadBufferRefs(): void {
  for (const ref of activeBufferRefs) {
    if (!ref.deref()) activeBufferRefs.delete(ref);
  }
}

function getOrCreateAuditBuffer(db: Database): AuditWriteBuffer {
  let buf = buffersByDb.get(db);
  if (!buf) {
    pruneDeadBufferRefs();
    buf = new AuditWriteBuffer(db);
    buffersByDb.set(db, buf);
    activeBufferRefs.add(new WeakRef(buf));
  }
  return buf;
}

/** Stage an in-flight execute-class intent in memory (zero PG writes until settled, stale, or shutdown). */
export function stageMachineExecAuditIntent(db: Database, intent: MachineExecAuditIntent): MachineExecAuditHandle {
  const buf = getOrCreateAuditBuffer(db);
  return buf.stagePending({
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

/** Coalesce a staged pending intent (or retained redacted handle after sweep/eviction) with its terminal result. */
export function settleMachineExecAuditIntent(
  db: Database,
  correlationId: string,
  result: MachineExecAuditResult,
  handle?: MachineExecAuditHandle,
): boolean {
  const buf = getOrCreateAuditBuffer(db);
  return buf.settlePending(correlationId, result, handle);
}

/** Flush queued (and optionally in-flight pending) audit rows for a single `Database`. Never rejects. */
export function flushMachineExecAuditBuffer(
  db: Database,
  options?: { includePending?: boolean; timeoutMs?: number; waitForCooldown?: boolean },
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
    tasks.push(buf.flush({ includePending, timeoutMs, waitForCooldown: true }));
  }
  if (tasks.length === 0) return;
  await waitWithOptionalTimeout(
    Promise.allSettled(tasks).then(() => undefined),
    timeoutMs,
    () => logger.warn({ timeoutMs, bufferCount: tasks.length }, 'Timed out waiting for machine exec audit buffer flush during shutdown'),
  );
}

/** Bound `db.close()` (`pool.end()`) so a wedged write socket can never block graceful shutdown indefinitely. */
export async function closeDatabaseWithTimeout(
  db: { close(): Promise<void> },
  timeoutMs: number = MACHINE_EXEC_AUDIT_SHUTDOWN_TIMEOUT_MS,
): Promise<boolean> {
  const closePromise = Promise.resolve().then(() => db.close()).catch((err) => {
    logger.warn({ err }, 'Database shutdown failed (non-fatal)');
  });
  return waitWithOptionalTimeout(
    closePromise,
    timeoutMs,
    () => logger.warn({ timeoutMs }, 'Timed out waiting for database pool close during shutdown'),
  );
}

/** Graceful shutdown helper: flush all audit buffers with timeout, then close DB with timeout. */
export async function shutdownMachineExecAuditAndDatabase(
  db: { close(): Promise<void> },
  options?: { auditTimeoutMs?: number; dbCloseTimeoutMs?: number },
): Promise<void> {
  const auditTimeoutMs = options?.auditTimeoutMs ?? MACHINE_EXEC_AUDIT_SHUTDOWN_TIMEOUT_MS;
  const dbCloseTimeoutMs = options?.dbCloseTimeoutMs ?? MACHINE_EXEC_AUDIT_SHUTDOWN_TIMEOUT_MS;
  try {
    await flushAllMachineExecAuditBuffers({ includePending: true, timeoutMs: auditTimeoutMs });
  } catch (err) {
    logger.warn({ err }, 'Machine exec audit buffer flush failed (non-fatal)');
  }
  await closeDatabaseWithTimeout(db, dbCloseTimeoutMs);
}

export function getMachineExecAuditBufferStats(db: Database): MachineExecAuditBufferStats {
  const buf = buffersByDb.get(db);
  if (!buf) {
    return {
      queued: 0,
      pending: 0,
      dropped: 0,
      poisonDropped: 0,
      flushCount: 0,
      failedFlushCount: 0,
      lastFlushError: null,
      activeWaiters: 0,
      lastFlushedTerminalIdsSize: 0,
    };
  }
  return buf.stats();
}

export function getMachineExecAuditBufferRegistrySizeForTests(): number {
  return activeBufferRefs.size;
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
  const buf = buffersByDb.get(db);
  if (buf) {
    await flushMachineExecAuditBuffer(db, { timeoutMs: buf.getReadFlushTimeoutMs() });
  }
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
