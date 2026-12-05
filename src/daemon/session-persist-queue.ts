import type { SessionRecord } from '../store/session-store.js';
import { isKnownTestSessionLike } from '../../shared/test-session-guard.js';

export const DEFAULT_SESSION_PERSIST_INITIAL_DELAY_MS = 2_000;
export const DEFAULT_SESSION_PERSIST_MAX_DELAY_MS = 300_000;
export const DEFAULT_SESSION_PERSIST_BACKOFF_FACTOR = 2;
export const DEFAULT_SESSION_PERSIST_MAX_RETRIES = 12;
export const DEFAULT_SESSION_PERSIST_MAX_QUEUE_SIZE = 500;
export const DEFAULT_SESSION_PERSIST_MAX_CONCURRENCY = 4;
export const DEFAULT_SESSION_PERSIST_WARN_INTERVAL_MS = 60_000;

export class WorkerPersistHttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'WorkerPersistHttpError';
    this.status = status;
  }
}

export function extractHttpStatusFromError(err: unknown): number | undefined {
  if (err && typeof err === 'object' && 'status' in err) {
    const raw = (err as { status?: unknown }).status;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return raw;
    }
  }
  return undefined;
}

/**
 * Network failures, 5xx responses, 408 Request Timeout, and 429 Too Many Requests
 * are transient and retried; all other 4xx responses are treated as permanent.
 */
export function isRetryableSessionPersistError(err: unknown): boolean {
  const status = extractHttpStatusFromError(err);
  if (status === undefined) return true;
  if (status === 408 || status === 429) return true;
  if (status >= 400 && status < 500) return false;
  return true;
}

export interface SessionPersistLogger {
  warn?: (obj: Record<string, unknown>, msg: string) => void;
  debug?: (obj: Record<string, unknown>, msg: string) => void;
}

export interface SessionPersistQueueOptions {
  persist: (record: SessionRecord, name: string) => Promise<void>;
  remove: (name: string) => Promise<void>;
  initialDelayMs?: number;
  maxDelayMs?: number;
  backoffFactor?: number;
  maxRetries?: number;
  maxQueueSize?: number;
  maxConcurrency?: number;
  warnIntervalMs?: number;
  now?: () => number;
  logger?: SessionPersistLogger;
}

export interface SessionPersistQueueStats {
  pendingCount: number;
  inFlightCount: number;
  totalSucceeded: number;
  totalRetryableFailures: number;
  totalPermanentDrops: number;
  totalExhaustedDrops: number;
  totalEvicted: number;
  suppressedWarnCount: number;
}

interface QueuedPersistEntry {
  name: string;
  record: SessionRecord | null;
  seq: number;
  retries: number;
  nextAttemptAt: number;
}

interface InFlightPersistEntry {
  seq: number;
  promise: Promise<void>;
}

function clampNonNegativeInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.trunc(value));
}

function clampPositiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.trunc(value));
}

function isTestRecord(name: string, record: SessionRecord | null): boolean {
  if (record === null) return false;
  return isKnownTestSessionLike({
    name,
    projectName: record.projectName,
    projectDir: record.projectDir,
    parentSession: record.parentSession,
  });
}

/**
 * Bounded, coalescing in-memory retry queue for daemon -> server session DB persistence.
 *
 * Guarantees per-session serialization (at most one HTTP write per session name in flight),
 * last-writer-wins coalescing between upserts and deletes, bounded exponential backoff using
 * a single unref'd timer, permanent-4xx suppression, and immediate retry kick on WS reconnect.
 */
export class SessionPersistQueue {
  private readonly persistFn: (record: SessionRecord, name: string) => Promise<void>;
  private readonly removeFn: (name: string) => Promise<void>;
  private readonly initialDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly backoffFactor: number;
  private readonly maxRetries: number;
  private readonly maxQueueSize: number;
  private readonly maxConcurrency: number;
  private readonly warnIntervalMs: number;
  private readonly now: () => number;
  private readonly logger?: SessionPersistLogger;

  private readonly pending = new Map<string, QueuedPersistEntry>();
  private readonly inFlight = new Map<string, InFlightPersistEntry>();
  private readonly latestSeqByName = new Map<string, number>();

  private seqCounter = 0;
  private stopped = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private lastWarnAtMs = -Infinity;
  private lastDropWarnAtMs = -Infinity;
  private suppressedWarnCount = 0;
  private totalSucceeded = 0;
  private totalRetryableFailures = 0;
  private totalPermanentDrops = 0;
  private totalExhaustedDrops = 0;
  private totalEvicted = 0;

  constructor(options: SessionPersistQueueOptions) {
    this.persistFn = options.persist;
    this.removeFn = options.remove;
    this.initialDelayMs = clampPositiveInt(options.initialDelayMs, DEFAULT_SESSION_PERSIST_INITIAL_DELAY_MS);
    this.maxDelayMs = Math.max(this.initialDelayMs, clampPositiveInt(options.maxDelayMs, DEFAULT_SESSION_PERSIST_MAX_DELAY_MS));
    this.backoffFactor = options.backoffFactor !== undefined && Number.isFinite(options.backoffFactor)
      ? Math.max(1, options.backoffFactor)
      : DEFAULT_SESSION_PERSIST_BACKOFF_FACTOR;
    this.maxRetries = clampNonNegativeInt(options.maxRetries, DEFAULT_SESSION_PERSIST_MAX_RETRIES);
    this.maxQueueSize = clampPositiveInt(options.maxQueueSize, DEFAULT_SESSION_PERSIST_MAX_QUEUE_SIZE);
    this.maxConcurrency = clampPositiveInt(options.maxConcurrency, DEFAULT_SESSION_PERSIST_MAX_CONCURRENCY);
    this.warnIntervalMs = clampNonNegativeInt(options.warnIntervalMs, DEFAULT_SESSION_PERSIST_WARN_INTERVAL_MS);
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger;
  }

  enqueue(record: SessionRecord | null, name: string): void {
    if (this.stopped) return;
    if (isTestRecord(name, record)) {
      this.pending.delete(name);
      if (this.inFlight.has(name)) {
        this.latestSeqByName.set(name, ++this.seqCounter);
      } else {
        this.latestSeqByName.delete(name);
      }
      this.rescheduleTimer();
      return;
    }

    const seq = ++this.seqCounter;
    this.latestSeqByName.set(name, seq);
    this.setPendingEntry({
      name,
      record,
      seq,
      retries: 0,
      nextAttemptAt: 0,
    });
    this.pump();
  }

  /**
   * Execute an awaited upsert/delete through the same per-session serialization
   * registry as background/startup writes, preserving direct error rejection
   * for callers that trigger rollback (e.g. session-group-clone) while
   * cancelling/superseding older queued retries for the same session.
   */
  async persistNowAwaited(record: SessionRecord | null, name: string): Promise<void> {
    const seq = ++this.seqCounter;
    this.latestSeqByName.set(name, seq);
    this.pending.delete(name);
    this.rescheduleTimer();

    const previous = this.inFlight.get(name);
    let releaseSlot!: () => void;
    const slotPromise = new Promise<void>((resolve) => {
      releaseSlot = resolve;
    });
    const mySlot: InFlightPersistEntry = { seq, promise: slotPromise };
    this.inFlight.set(name, mySlot);

    try {
      if (previous) {
        await previous.promise.catch(() => {});
      }
      if (isTestRecord(name, record)) {
        return;
      }
      await this.executeRemote(record, name);
    } finally {
      if (this.inFlight.get(name) === mySlot) {
        this.inFlight.delete(name);
      }
      releaseSlot();
      this.cleanupSeqIfIdle(name);
      if (!this.stopped) {
        this.pump();
      }
    }
  }

  /**
   * Execute one initial startup push for a session. If a newer live update/delete
   * has already claimed the session, skips pushing the stale startup snapshot.
   * On retryable failure, schedules bounded retry without aborting bootstrap.
   */
  async persistStartupEntry(record: SessionRecord, name: string): Promise<void> {
    if (this.stopped || isTestRecord(name, record)) return;
    if (this.pending.has(name) || this.inFlight.has(name) || this.latestSeqByName.has(name)) {
      return;
    }

    const seq = ++this.seqCounter;
    this.latestSeqByName.set(name, seq);
    const entry: QueuedPersistEntry = {
      name,
      record,
      seq,
      retries: 0,
      nextAttemptAt: 0,
    };
    const slot: InFlightPersistEntry = { seq, promise: Promise.resolve() };
    this.inFlight.set(name, slot);
    slot.promise = this.runSingleAttempt(entry, { rethrowOnError: true });
    await slot.promise;
  }

  flushOnReconnect(): void {
    if (this.stopped || this.pending.size === 0) return;
    for (const entry of this.pending.values()) {
      if (!this.inFlight.has(entry.name)) {
        entry.nextAttemptAt = 0;
      }
    }
    this.pump();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimer();
    this.pending.clear();
    this.latestSeqByName.clear();
  }

  getStats(): SessionPersistQueueStats {
    return {
      pendingCount: this.pending.size,
      inFlightCount: this.inFlight.size,
      totalSucceeded: this.totalSucceeded,
      totalRetryableFailures: this.totalRetryableFailures,
      totalPermanentDrops: this.totalPermanentDrops,
      totalExhaustedDrops: this.totalExhaustedDrops,
      totalEvicted: this.totalEvicted,
      suppressedWarnCount: this.suppressedWarnCount,
    };
  }

  private async executeRemote(record: SessionRecord | null, name: string): Promise<void> {
    if (record) {
      await this.persistFn(record, name);
    } else {
      await this.removeFn(name);
    }
  }

  private computeRetryDelayMs(nextRetryNumber: number): number {
    const exponent = Math.max(0, nextRetryNumber - 1);
    const delay = Math.round(this.initialDelayMs * Math.pow(this.backoffFactor, exponent));
    return Math.min(this.maxDelayMs, Math.max(1, delay));
  }

  private setPendingEntry(entry: QueuedPersistEntry): void {
    const hadKey = this.pending.has(entry.name);
    if (hadKey) {
      this.pending.delete(entry.name);
    } else {
      while (this.pending.size >= this.maxQueueSize) {
        const oldestKey = this.pending.keys().next().value;
        if (oldestKey === undefined) break;
        this.pending.delete(oldestKey);
        this.totalEvicted += 1;
        this.cleanupSeqIfIdle(oldestKey);
        this.logRateLimitedDropWarn({
          name: oldestKey,
          reason: 'queue_capacity_evicted',
          maxQueueSize: this.maxQueueSize,
          totalEvicted: this.totalEvicted,
        }, 'session persist retry queue reached capacity; evicted oldest entry');
      }
    }
    this.pending.set(entry.name, entry);
  }

  private cleanupSeqIfIdle(name: string): void {
    if (!this.pending.has(name) && !this.inFlight.has(name)) {
      this.latestSeqByName.delete(name);
    }
  }

  private clearTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private pump(): void {
    if (this.stopped) return;
    const currentNow = this.now();
    while (this.inFlight.size < this.maxConcurrency) {
      const next = this.pickNextReadyEntry(currentNow);
      if (!next) break;
      this.pending.delete(next.name);
      const slot: InFlightPersistEntry = { seq: next.seq, promise: Promise.resolve() };
      this.inFlight.set(next.name, slot);
      slot.promise = this.runSingleAttempt(next, { rethrowOnError: false });
    }
    this.rescheduleTimer();
  }

  private pickNextReadyEntry(currentNow: number): QueuedPersistEntry | null {
    for (const entry of this.pending.values()) {
      if (this.inFlight.has(entry.name)) continue;
      if (entry.nextAttemptAt <= currentNow) {
        return entry;
      }
    }
    return null;
  }

  private rescheduleTimer(): void {
    this.clearTimer();
    if (this.stopped || this.pending.size === 0 || this.inFlight.size >= this.maxConcurrency) return;

    let earliestAt = Infinity;
    for (const entry of this.pending.values()) {
      if (this.inFlight.has(entry.name)) continue;
      if (entry.nextAttemptAt < earliestAt) {
        earliestAt = entry.nextAttemptAt;
      }
    }
    if (!Number.isFinite(earliestAt)) return;

    const delayMs = Math.max(0, earliestAt - this.now());
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.pump();
    }, delayMs);
    this.retryTimer.unref?.();
  }

  private async runSingleAttempt(
    entry: QueuedPersistEntry,
    opts: { rethrowOnError: boolean },
  ): Promise<void> {
    let thrownErr: unknown;
    let failed = false;
    try {
      await this.executeRemote(entry.record, entry.name);
      this.totalSucceeded += 1;
    } catch (err) {
      failed = true;
      thrownErr = err;
      if (!this.stopped) {
        this.handleAttemptFailure(entry, err);
      }
    } finally {
      const current = this.inFlight.get(entry.name);
      if (current?.seq === entry.seq) {
        this.inFlight.delete(entry.name);
      }
      this.cleanupSeqIfIdle(entry.name);
      if (!this.stopped) {
        this.pump();
      }
    }
    if (failed && opts.rethrowOnError) {
      throw thrownErr;
    }
  }

  private handleAttemptFailure(entry: QueuedPersistEntry, err: unknown): void {
    // Discard failure/retry if a newer enqueue or awaited operation superseded this version.
    if (this.pending.has(entry.name) || this.latestSeqByName.get(entry.name) !== entry.seq) {
      return;
    }

    const operation = entry.record ? 'upsert' : 'delete';
    const status = extractHttpStatusFromError(err);

    if (!isRetryableSessionPersistError(err)) {
      this.totalPermanentDrops += 1;
      this.logger?.debug?.(
        { err, name: entry.name, operation, status },
        'session persist dropped on non-retryable 4xx response',
      );
      return;
    }

    const nextRetry = entry.retries + 1;
    if (nextRetry > this.maxRetries) {
      this.totalExhaustedDrops += 1;
      this.logRateLimitedDropWarn({
        err,
        name: entry.name,
        operation,
        attempts: entry.retries + 1,
        maxRetries: this.maxRetries,
        ...(status !== undefined ? { status } : {}),
      }, 'session persist dropped after max retries');
      return;
    }

    this.totalRetryableFailures += 1;
    const delayMs = this.computeRetryDelayMs(nextRetry);
    this.setPendingEntry({
      name: entry.name,
      record: entry.record,
      seq: entry.seq,
      retries: nextRetry,
      nextAttemptAt: this.now() + delayMs,
    });
    this.logRateLimitedRetryWarn({
      err,
      name: entry.name,
      operation,
      attempt: nextRetry,
      nextDelayMs: delayMs,
      pendingCount: this.pending.size,
      ...(status !== undefined ? { status } : {}),
    });
  }

  private logRateLimitedRetryWarn(details: Record<string, unknown>): void {
    const currentNow = this.now();
    if (currentNow - this.lastWarnAtMs >= this.warnIntervalMs) {
      const suppressed = this.suppressedWarnCount;
      this.lastWarnAtMs = currentNow;
      this.suppressedWarnCount = 0;
      this.logger?.warn?.(
        suppressed > 0 ? { ...details, suppressedSinceLastWarn: suppressed } : details,
        'session persist failed; scheduled retry',
      );
      return;
    }
    this.suppressedWarnCount += 1;
    this.logger?.debug?.(details, 'session persist retry scheduled (warn rate-limited)');
  }

  private logRateLimitedDropWarn(details: Record<string, unknown>, message: string): void {
    const currentNow = this.now();
    if (currentNow - this.lastDropWarnAtMs >= this.warnIntervalMs) {
      this.lastDropWarnAtMs = currentNow;
      this.logger?.warn?.(details, message);
      return;
    }
    this.logger?.debug?.(details, message);
  }
}
