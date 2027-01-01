import { HISTORY_RETENTION, historyRetentionPath } from '../store/history-retention.js';
import type { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { extname, join } from 'node:path';
import type { TimelineEvent } from './timeline-event.js';
import logger from '../util/logger.js';
import { resolveImcodesHome } from '../util/windows-daemon-lock.js';
import { assertNotRealImcodesPathInTests, isUnderTestRunner } from '../util/test-home-guard.js';
import { spawnWorkerWithSafeExecArgv } from '../util/worker-exec-argv.js';
import type {
  ProjectionSessionMeta,
  ProjectionWorkerEnvelope,
  ProjectionWorkerRequestMap,
  ProjectionWorkerRequestType,
  ProjectionWorkerResponse,
  TimelineProjectionCompletedText,
  TimelineProjectionLatestEnvelope,
  TimelineProjectionNeedsWriterResult,
  TimelineProjectionQuery,
  TimelineProjectionQueryResult,
  TimelineTextTailOptions,
} from './timeline-projection-types.js';

export type TimelineProjectionQueryOpts = Omit<TimelineProjectionQuery, 'sessionId' | 'types'>;

export interface TimelineProjectionLatest {
  epoch: number;
  seq: number;
}

export type TimelineProjectionStatus = 'missing' | 'building' | 'ready' | 'stale' | 'corrupt';

// Read-query timeout for the SQLite projection worker. Bumped from 500ms:
// under main-event-loop saturation the worker's *response* is processed late on
// the main thread (not because SQLite itself is slow), so 500ms produced
// spurious timeouts that used to degrade to the synchronous JSONL fallback. 2s
// tolerates transient contention while still bounding a genuinely stuck worker.
/** Matches only the timeout errors this module itself raises. */
const TIMELINE_PROJECTION_TIMEOUT = /^timeline_projection_timeout:/;

const DEFAULT_QUERY_TIMEOUT_MS = 2_000;
const DEFAULT_WRITE_TIMEOUT_MS = 2_000;
// Bulk full-session maintenance RPCs (rebuildSession, pruneSessionToAuthoritative,
// syncIfStale) may parse and batch-write tens of thousands of JSONL events on cold
// or loaded workers; keep interactive reads and single-event writes bounded at 2s.
const DEFAULT_BULK_MAINTENANCE_TIMEOUT_MS = 15_000;
// Self-heal backoff for respawning a crashed projection worker (exponential,
// capped). Replaces the old permanent-disable behaviour.
const WORKER_RESPAWN_BASE_BACKOFF_MS = 1_000;
const WORKER_RESPAWN_MAX_BACKOFF_MS = 30_000;

export function getProjectionDbPath(): string {
  const dbPath = process.env.IMCODES_TIMELINE_PROJECTION_DB_PATH?.trim()
    || join(resolveImcodesHome(), 'timeline.sqlite');
  // Checked here on the main thread, not in the workers: both timeline workers
  // receive this path, and their entry files must not gain runtime imports
  // (they load as raw .ts without a resolver for `.js` specifiers).
  assertNotRealImcodesPathInTests(dbPath, 'timeline.sqlite');
  return dbPath;
}

function getWorkerModuleUrl(): URL {
  const selfPath = fileURLToPath(import.meta.url);
  const ext = extname(selfPath);
  return new URL(ext === '.ts' ? './timeline-projection-worker.ts' : './timeline-projection-worker.js', import.meta.url);
}

/**
 * The projection exists but did not answer in time. Never durable absence.
 *
 * Both outcomes used to be flattened to `null`, and callers read `null` as "no
 * projection" -- which is the one state that licenses the heavy main-thread
 * path. A saturated worker therefore produced exactly the wrong reaction.
 */
export class TimelineProjectionBusyError extends Error {
  constructor() {
    super('timeline_projection_busy');
    this.name = 'TimelineProjectionBusyError';
  }
}

export function buildProjectionWorkerData(
  env: NodeJS.ProcessEnv = process.env,
  options?: { readOnly?: boolean },
): {
  dbPath: string;
  stateDir: string;
  retention: (typeof HISTORY_RETENTION & { configPath: string }) | undefined;
  readOnly?: boolean;
} {
  const readOnly = Boolean(options?.readOnly);
  return {
    dbPath: getProjectionDbPath(),
    stateDir: resolveImcodesHome(),
    // Skip background settings dir watcher in test runners and read-only query workers.
    retention: readOnly || isUnderTestRunner(env) ? undefined : { ...HISTORY_RETENTION, configPath: historyRetentionPath() },
    ...(readOnly ? { readOnly: true } : {}),
  };
}

type WorkerRole = 'writer' | 'reader';

interface PendingWorkerRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

function isNeedsWriterResult(value: unknown): value is TimelineProjectionNeedsWriterResult {
  return Boolean(value && typeof value === 'object' && (value as { source?: unknown }).source === 'needs_writer');
}

class TimelineProjectionClient {
  private worker: Worker | null = null;
  private readWorker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingWorkerRequest>();
  private readonly readPending = new Map<number, PendingWorkerRequest>();
  // Self-heal instead of permanent disable. A worker crash / abnormal exit
  // starts an exponential cooldown (cooldownUntil); the next request after it
  // elapses lazily respawns the worker. Previously a single crash set a
  // permanent `permanentlyDisabled` flag that stranded the SQLite fast path for
  // the entire daemon lifetime, forcing every history read down the JSONL
  // fallback — exactly the failure mode this subsystem must never enter now
  // that JSONL is no longer a read fallback.
  private consecutiveFailures = 0;
  private cooldownUntil = 0;
  private readConsecutiveFailures = 0;
  private readCooldownUntil = 0;
  private writerSchemaReady = false;
  private lifecycleGeneration = 0;
  private retentionStarted = false;
  private retentionRespawn?: NodeJS.Timeout;

  private getRoleWorker(role: WorkerRole): Worker | null {
    return role === 'writer' ? this.worker : this.readWorker;
  }

  private setRoleWorker(role: WorkerRole, worker: Worker | null): void {
    if (role === 'writer') this.worker = worker;
    else this.readWorker = worker;
  }

  private getRolePending(role: WorkerRole): Map<number, PendingWorkerRequest> {
    return role === 'writer' ? this.pending : this.readPending;
  }

  private getRoleCooldownUntil(role: WorkerRole): number {
    return role === 'writer' ? this.cooldownUntil : this.readCooldownUntil;
  }

  private resetRoleCooldown(role: WorkerRole): void {
    if (role === 'writer') {
      this.consecutiveFailures = 0;
      this.cooldownUntil = 0;
    } else {
      this.readConsecutiveFailures = 0;
      this.readCooldownUntil = 0;
    }
  }

  private ensureWorker(role: WorkerRole = 'writer'): Worker | null {
    const existing = this.getRoleWorker(role);
    if (existing) return existing;
    // Still cooling down from a recent crash — fail fast without respawning so
    // we don't hot-loop spawning workers against a persistent fault.
    if (this.getRoleCooldownUntil(role) > Date.now()) return null;
    const spawnGen = this.lifecycleGeneration;
    try {
      // Suppress the node:sqlite ExperimentalWarning at the worker boundary
      // (it fires on first node:sqlite load in every worker thread and floods
      // the log). Done via execArgv rather than a module-level emitWarning
      // shim because adding an import to the worker entry destabilises its
      // loading. ExperimentalWarning is the only experimental warning these
      // SQLite workers can emit, so disabling the type here is safe.
      const worker = spawnWorkerWithSafeExecArgv(
        getWorkerModuleUrl(),
        { workerData: buildProjectionWorkerData(process.env, { readOnly: role === 'reader' }) },
        ['--disable-warning=ExperimentalWarning'],
      );
      worker.unref();
      worker.on('message', (message: ProjectionWorkerResponse) => this.handleWorkerMessage(role, worker, spawnGen, message));
      worker.on('error', (err) => {
        if (this.getRoleWorker(role) !== worker || this.lifecycleGeneration !== spawnGen) return;
        logger.warn({ err, role }, 'TimelineProjection: worker failed');
        this.failAllPending(role, err instanceof Error ? err : new Error(String(err)));
        this.setRoleWorker(role, null);
        this.scheduleWorkerCooldown(role, spawnGen);
      });
      worker.on('exit', (code) => {
        if (this.getRoleWorker(role) !== worker || this.lifecycleGeneration !== spawnGen) return;
        if (code !== 0) {
          logger.warn({ code, role }, 'TimelineProjection: worker exited unexpectedly');
        }
        this.failAllPending(role, new Error(`timeline_projection_worker_exit:${code}`));
        this.setRoleWorker(role, null);
        if (code !== 0) this.scheduleWorkerCooldown(role, spawnGen);
      });
      this.setRoleWorker(role, worker);
      return worker;
    } catch (err) {
      logger.warn({ err, role }, 'TimelineProjection: failed to start worker');
      this.scheduleWorkerCooldown(role, spawnGen);
      return null;
    }
  }

  /** Start (or extend) the respawn cooldown after a worker fault. */
  private scheduleWorkerCooldown(role: WorkerRole = 'writer', expectedGen = this.lifecycleGeneration): void {
    if (this.lifecycleGeneration !== expectedGen) return;
    const failures = role === 'writer'
      ? (this.consecutiveFailures += 1)
      : (this.readConsecutiveFailures += 1);
    const backoff = Math.min(
      WORKER_RESPAWN_MAX_BACKOFF_MS,
      WORKER_RESPAWN_BASE_BACKOFF_MS * 2 ** (failures - 1),
    );
    const until = Date.now() + backoff;
    if (role === 'writer') {
      this.cooldownUntil = until;
      if (this.retentionStarted) {
        clearTimeout(this.retentionRespawn);
        this.retentionRespawn = setTimeout(() => {
          if (this.lifecycleGeneration !== expectedGen || !this.retentionStarted) return;
          this.ensureWorker('writer');
        }, backoff + 1);
        this.retentionRespawn.unref();
      }
    } else {
      this.readCooldownUntil = until;
    }
  }

  private handleWorkerMessage(
    role: WorkerRole,
    worker: Worker,
    spawnGen: number,
    message: ProjectionWorkerResponse,
  ): void {
    if (this.getRoleWorker(role) !== worker || this.lifecycleGeneration !== spawnGen) return;
    // A response of any kind proves the (possibly just-respawned) worker is
    // alive again — clear the crash backoff so future faults start fresh.
    this.resetRoleCooldown(role);
    if (role === 'writer' && message.ok) {
      this.writerSchemaReady = true;
    }
    const pendingMap = this.getRolePending(role);
    const pending = pendingMap.get(message.id);
    if (!pending) return;
    pendingMap.delete(message.id);
    if (pending.timer) clearTimeout(pending.timer);
    if (message.ok) pending.resolve(message.result);
    else pending.reject(new Error(message.error));
  }

  private failAllPending(role: WorkerRole, err: Error): void {
    const pendingMap = this.getRolePending(role);
    for (const [id, pending] of pendingMap) {
      pendingMap.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(err);
    }
  }

  /** True only for the timeout errors raised by `request` itself. */
  private isTransientRequestFailure(err: unknown): boolean {
    return err instanceof Error && TIMELINE_PROJECTION_TIMEOUT.test(err.message);
  }

  private request<T, TOp extends ProjectionWorkerRequestType>(
    type: TOp,
    payload: ProjectionWorkerRequestMap[TOp],
    timeoutMs: number,
    role: WorkerRole = 'writer',
  ): Promise<T> {
    const worker = this.ensureWorker(role);
    if (!worker) return Promise.reject(new Error('timeline_projection_unavailable'));
    const pendingMap = this.getRolePending(role);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        pendingMap.delete(id);
        reject(new Error(`timeline_projection_timeout:${type}`));
      }, timeoutMs) : undefined;
      pendingMap.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      const request: ProjectionWorkerEnvelope<TOp> = { id, type, payload };
      worker.postMessage(request);
    });
  }

  private scheduleBackgroundSyncIfStale(
    sessionId: string,
    staleFileMeta: { size: number; mtimeMs: number } | undefined,
    expectedGen: number,
  ): void {
    if (!staleFileMeta || this.lifecycleGeneration !== expectedGen) return;
    void this.request(
      'syncIfStale',
      { sessionId, expectedSize: staleFileMeta.size, expectedMtimeMs: staleFileMeta.mtimeMs },
      DEFAULT_BULK_MAINTENANCE_TIMEOUT_MS,
      'writer',
    ).catch((err) => {
      logger.debug({ err, sessionId }, 'TimelineProjection: background syncIfStale failed');
    });
  }

  private async executeRead<
    TResult,
    TOp extends 'queryHistory' | 'queryByTypes' | 'queryCompletedTextTail' | 'queryLatest' | 'hasEventId',
  >(type: TOp, payload: ProjectionWorkerRequestMap[TOp]): Promise<{ result: TResult; gen: number }> {
    const requestGen = this.lifecycleGeneration;
    if (this.writerSchemaReady) {
      try {
        const readResult = await this.request<TResult | TimelineProjectionNeedsWriterResult, TOp>(
          type,
          payload,
          DEFAULT_QUERY_TIMEOUT_MS,
          'reader',
        );
        if (this.lifecycleGeneration !== requestGen) {
          throw new Error('timeline_projection_shutdown');
        }
        if (!isNeedsWriterResult(readResult)) {
          return { result: readResult, gen: requestGen };
        }
      } catch (err) {
        if (
          this.lifecycleGeneration !== requestGen
          || (err instanceof Error && err.message === 'timeline_projection_shutdown')
        ) {
          throw err;
        }
        if (this.isTransientRequestFailure(err)) {
          throw new TimelineProjectionBusyError();
        }
        logger.debug({ err, type, sessionId: payload.sessionId }, 'TimelineProjection: read worker fell back to writer');
      }
    }
    try {
      const writerResult = await this.request<TResult, TOp>(type, payload, DEFAULT_QUERY_TIMEOUT_MS, 'writer');
      return { result: writerResult, gen: requestGen };
    } catch (err) {
      if (this.isTransientRequestFailure(err)) {
        throw new TimelineProjectionBusyError();
      }
      throw err;
    }
  }

  /** Own the daily scheduler in the existing writer, including when no chat is active. */
  startRetention(): void {
    this.retentionStarted = true;
    this.ensureWorker('writer');
  }

  async recordAppendedEvent(event: TimelineEvent): Promise<void> {
    await this.request('recordAppendedEvent', { event }, DEFAULT_WRITE_TIMEOUT_MS).catch((err) => {
      logger.debug({ err, sessionId: event.sessionId, eventId: event.eventId }, 'TimelineProjection: recordAppendedEvent failed');
    });
  }

  async queryHistory(query: ProjectionWorkerRequestMap['queryHistory']): Promise<TimelineEvent[] | null> {
    try {
      const { result, gen } = await this.executeRead<TimelineProjectionQueryResult, 'queryHistory'>('queryHistory', query);
      if (isNeedsWriterResult(result)) return null;
      this.scheduleBackgroundSyncIfStale(query.sessionId, result.staleFileMeta, gen);
      return result.events;
    } catch (err) {
      if (err instanceof TimelineProjectionBusyError) throw err;
      logger.debug({ err, sessionId: query.sessionId }, 'TimelineProjection: queryHistory unavailable');
      return null;
    }
  }

  async queryLatest(sessionId: string): Promise<TimelineProjectionLatest | null> {
    try {
      const { result, gen } = await this.executeRead<TimelineProjectionLatestEnvelope | TimelineProjectionLatest | null, 'queryLatest'>(
        'queryLatest',
        { sessionId, includeMeta: true },
      );
      if (isNeedsWriterResult(result)) return null;
      if (result && 'latest' in result) {
        this.scheduleBackgroundSyncIfStale(sessionId, result.staleFileMeta, gen);
        return result.latest;
      }
      return result;
    } catch (err) {
      logger.debug({ err, sessionId }, 'TimelineProjection: queryLatest unavailable');
      return null;
    }
  }

  async getLatest(sessionId: string): Promise<TimelineProjectionLatest | null> {
    return this.queryLatest(sessionId);
  }

  async queryCompletedTextTail(sessionId: string, limit = 50, options?: TimelineTextTailOptions): Promise<TimelineEvent[] | null> {
    try {
      const { result, gen } = await this.executeRead<TimelineProjectionCompletedText, 'queryCompletedTextTail'>(
        'queryCompletedTextTail',
        { sessionId, limit, ...(options ? { options } : {}) },
      );
      if (isNeedsWriterResult(result)) return null;
      this.scheduleBackgroundSyncIfStale(sessionId, result.staleFileMeta, gen);
      return result.events;
    } catch (err) {
      if (err instanceof TimelineProjectionBusyError) throw err;
      logger.debug({ err, sessionId }, 'TimelineProjection: queryCompletedTextTail unavailable');
      return null;
    }
  }

  async hasEventId(sessionId: string, eventId: string): Promise<boolean | null> {
    try {
      const { result, gen } = await this.executeRead<
        { exists: boolean; staleFileMeta?: { size: number; mtimeMs: number } },
        'hasEventId'
      >('hasEventId', { sessionId, eventId });
      this.scheduleBackgroundSyncIfStale(sessionId, result.staleFileMeta, gen);
      return result.exists;
    } catch (err) {
      if (err instanceof TimelineProjectionBusyError) throw err;
      logger.debug({ err, sessionId, eventId }, 'TimelineProjection: hasEventId unavailable');
      return null;
    }
  }

  async queryByTypes(query: ProjectionWorkerRequestMap['queryByTypes']): Promise<TimelineEvent[] | null> {
    try {
      const { result, gen } = await this.executeRead<TimelineProjectionQueryResult, 'queryByTypes'>('queryByTypes', query);
      if (isNeedsWriterResult(result)) return null;
      this.scheduleBackgroundSyncIfStale(query.sessionId, result.staleFileMeta, gen);
      return result.events;
    } catch (err) {
      if (err instanceof TimelineProjectionBusyError) throw err;
      logger.debug({ err, sessionId: query.sessionId, types: query.types }, 'TimelineProjection: queryByTypes unavailable');
      return null;
    }
  }

  async rebuildSession(sessionId: string): Promise<boolean> {
    try {
      return await this.request<boolean, 'rebuildSession'>('rebuildSession', { sessionId }, DEFAULT_BULK_MAINTENANCE_TIMEOUT_MS);
    } catch (err) {
      logger.debug({ err, sessionId }, 'TimelineProjection: rebuildSession failed');
      return false;
    }
  }

  async pruneSessionToAuthoritative(sessionId: string, keepLast = 5000): Promise<void> {
    try {
      await this.request('pruneSessionToAuthoritative', { sessionId, keepLast }, DEFAULT_BULK_MAINTENANCE_TIMEOUT_MS);
    } catch (err) {
      logger.debug({ err, sessionId, keepLast }, 'TimelineProjection: pruneSessionToAuthoritative failed');
    }
  }

  async deleteSession(sessionId: string): Promise<void> {
    try {
      await this.request('deleteSession', { sessionId }, DEFAULT_WRITE_TIMEOUT_MS);
    } catch (err) {
      logger.debug({ err, sessionId }, 'TimelineProjection: deleteSession failed');
    }
  }

  async checkpointIfNeeded(): Promise<void> {
    try {
      await this.request('checkpointIfNeeded', {}, DEFAULT_WRITE_TIMEOUT_MS);
    } catch (err) {
      logger.debug({ err }, 'TimelineProjection: checkpointIfNeeded failed');
    }
  }

  /**
   * Wait for in-flight write/query requests to settle without rejecting
   * them. Polls `pending.size` every 10ms up to `timeoutMs`. Use during
   * SIGTERM **before** `shutdown()` so legitimate appends mirror into
   * SQLite instead of being failed with a synthetic shutdown error.
   *
   * Unlike `shutdown()`, this method does NOT terminate the worker.
   */
  async drain(timeoutMs: number): Promise<void> {
    if (this.getPendingCount() === 0) return;
    const start = Date.now();
    while (this.getPendingCount() > 0 && Date.now() - start < timeoutMs) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    if (this.getPendingCount() > 0) {
      logger.warn({
        pendingCount: this.getPendingCount(),
        elapsedMs: Date.now() - start,
        timeoutMs,
      }, 'TimelineProjection: drain timed out');
    }
  }

  /** Current number of in-flight worker requests. */
  getPendingCount(): number {
    return this.pending.size + this.readPending.size;
  }

  private async shutdownRole(role: WorkerRole): Promise<void> {
    const worker = this.getRoleWorker(role);
    this.setRoleWorker(role, null);
    this.failAllPending(role, new Error('timeline_projection_shutdown'));
    if (worker) {
      try {
        await worker.terminate();
      } catch (err) {
        logger.debug({ err, role }, 'TimelineProjection: worker terminate failed');
      }
    }
    this.resetRoleCooldown(role);
  }

  async shutdown(): Promise<void> {
    this.lifecycleGeneration += 1;
    this.retentionStarted = false;
    clearTimeout(this.retentionRespawn);
    this.writerSchemaReady = false;
    await Promise.all([
      this.shutdownRole('reader'),
      this.shutdownRole('writer'),
    ]);
  }
}

export const timelineProjection = new TimelineProjectionClient();

export type {
  ProjectionSessionMeta,
};
