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
  TimelineProjectionQuery,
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

export function buildProjectionWorkerData(env: NodeJS.ProcessEnv = process.env): {
  dbPath: string;
  stateDir: string;
  retention: (typeof HISTORY_RETENTION & { configPath: string }) | undefined;
} {
  return {
    dbPath: getProjectionDbPath(),
    stateDir: resolveImcodesHome(),
    // Skip background settings dir watcher in test runners so idle projection workers do not burn Linux inotify instances.
    retention: isUnderTestRunner(env) ? undefined : { ...HISTORY_RETENTION, configPath: historyRetentionPath() },
  };
}

class TimelineProjectionClient {
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer?: NodeJS.Timeout;
  }>();
  // Self-heal instead of permanent disable. A worker crash / abnormal exit
  // starts an exponential cooldown (cooldownUntil); the next request after it
  // elapses lazily respawns the worker. Previously a single crash set a
  // permanent `permanentlyDisabled` flag that stranded the SQLite fast path for
  // the entire daemon lifetime, forcing every history read down the JSONL
  // fallback — exactly the failure mode this subsystem must never enter now
  // that JSONL is no longer a read fallback.
  private consecutiveFailures = 0;
  private cooldownUntil = 0;
  private retentionStarted = false;
  private retentionRespawn?: NodeJS.Timeout;

  private ensureWorker(): Worker | null {
    if (this.worker) return this.worker;
    // Still cooling down from a recent crash — fail fast without respawning so
    // we don't hot-loop spawning workers against a persistent fault.
    if (this.cooldownUntil > Date.now()) return null;
    try {
      // Suppress the node:sqlite ExperimentalWarning at the worker boundary
      // (it fires on first node:sqlite load in every worker thread and floods
      // the log). Done via execArgv rather than a module-level emitWarning
      // shim because adding an import to the worker entry destabilises its
      // loading. ExperimentalWarning is the only experimental warning these
      // SQLite workers can emit, so disabling the type here is safe.
      const worker = spawnWorkerWithSafeExecArgv(
        getWorkerModuleUrl(),
        { workerData: buildProjectionWorkerData() },
        ['--disable-warning=ExperimentalWarning'],
      );
      worker.unref();
      worker.on('message', (message: ProjectionWorkerResponse) => this.handleWorkerMessage(message));
      worker.on('error', (err) => {
        if (this.worker !== worker) return;
        logger.warn({ err }, 'TimelineProjection: worker failed');
        this.failAllPending(err instanceof Error ? err : new Error(String(err)));
        this.worker = null;
        this.scheduleWorkerCooldown();
      });
      worker.on('exit', (code) => {
        if (this.worker !== worker) return;
        if (code !== 0) {
          logger.warn({ code }, 'TimelineProjection: worker exited unexpectedly');
        }
        this.failAllPending(new Error(`timeline_projection_worker_exit:${code}`));
        this.worker = null;
        if (code !== 0) this.scheduleWorkerCooldown();
      });
      this.worker = worker;
      return worker;
    } catch (err) {
      logger.warn({ err }, 'TimelineProjection: failed to start worker');
      this.scheduleWorkerCooldown();
      return null;
    }
  }

  /** Start (or extend) the respawn cooldown after a worker fault. */
  private scheduleWorkerCooldown(): void {
    this.consecutiveFailures += 1;
    const backoff = Math.min(
      WORKER_RESPAWN_MAX_BACKOFF_MS,
      WORKER_RESPAWN_BASE_BACKOFF_MS * 2 ** (this.consecutiveFailures - 1),
    );
    this.cooldownUntil = Date.now() + backoff;
    if (this.retentionStarted) {
      clearTimeout(this.retentionRespawn);
      this.retentionRespawn = setTimeout(() => this.ensureWorker(), backoff + 1);
      this.retentionRespawn.unref();
    }
  }

  private handleWorkerMessage(message: ProjectionWorkerResponse): void {
    // A response of any kind proves the (possibly just-respawned) worker is
    // alive again — clear the crash backoff so future faults start fresh.
    this.consecutiveFailures = 0;
    this.cooldownUntil = 0;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    if (pending.timer) clearTimeout(pending.timer);
    if (message.ok) pending.resolve(message.result);
    else pending.reject(new Error(message.error));
  }

  private failAllPending(err: Error): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(err);
    }
  }

  /** True only for the timeout errors raised by `request` itself. */
  private isTransientRequestFailure(err: unknown): boolean {
    return err instanceof Error && TIMELINE_PROJECTION_TIMEOUT.test(err.message);
  }

  private request<T, TOp extends ProjectionWorkerRequestType>(type: TOp, payload: ProjectionWorkerRequestMap[TOp], timeoutMs: number): Promise<T> {
    const worker = this.ensureWorker();
    if (!worker) return Promise.reject(new Error('timeline_projection_unavailable'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeline_projection_timeout:${type}`));
      }, timeoutMs) : undefined;
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      const request: ProjectionWorkerEnvelope<TOp> = { id, type, payload };
      worker.postMessage(request);
    });
  }

  /** Own the daily scheduler in the existing writer, including when no chat is active. */
  startRetention(): void {
    this.retentionStarted = true;
    this.ensureWorker();
  }

  async recordAppendedEvent(event: TimelineEvent): Promise<void> {
    await this.request('recordAppendedEvent', { event }, DEFAULT_WRITE_TIMEOUT_MS).catch((err) => {
      logger.debug({ err, sessionId: event.sessionId, eventId: event.eventId }, 'TimelineProjection: recordAppendedEvent failed');
    });
  }

  async queryHistory(query: ProjectionWorkerRequestMap['queryHistory']): Promise<TimelineEvent[] | null> {
    try {
      const result = await this.request<{ source: 'sqlite'; events: TimelineEvent[] }, 'queryHistory'>('queryHistory', query, DEFAULT_QUERY_TIMEOUT_MS);
      return result.events;
    } catch (err) {
      if (this.isTransientRequestFailure(err)) {
        // Surface saturation as itself: returning null would be read as "no
        // projection", and the caller answers that with main-thread work.
        throw new TimelineProjectionBusyError();
      }
      logger.debug({ err, sessionId: query.sessionId }, 'TimelineProjection: queryHistory unavailable');
      return null;
    }
  }

  async queryLatest(sessionId: string): Promise<TimelineProjectionLatest | null> {
    try {
      return await this.request<TimelineProjectionLatest | null, 'queryLatest'>('queryLatest', { sessionId }, DEFAULT_QUERY_TIMEOUT_MS);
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
      const result = await this.request<{ source: 'sqlite'; events: TimelineEvent[] }, 'queryCompletedTextTail'>('queryCompletedTextTail', { sessionId, limit, ...(options ? { options } : {}) }, DEFAULT_QUERY_TIMEOUT_MS);
      return result.events;
    } catch (err) {
      logger.debug({ err, sessionId }, 'TimelineProjection: queryCompletedTextTail unavailable');
      return null;
    }
  }

  async queryByTypes(query: ProjectionWorkerRequestMap['queryByTypes']): Promise<TimelineEvent[] | null> {
    try {
      const result = await this.request<{ source: 'sqlite'; events: TimelineEvent[] }, 'queryByTypes'>('queryByTypes', query, DEFAULT_QUERY_TIMEOUT_MS);
      return result.events;
    } catch (err) {
      if (this.isTransientRequestFailure(err)) {
        // Surface saturation as itself: returning null would be read as "no
        // projection", and the caller answers that with main-thread work.
        throw new TimelineProjectionBusyError();
      }
      logger.debug({ err, sessionId: query.sessionId, types: query.types }, 'TimelineProjection: queryByTypes unavailable');
      return null;
    }
  }

  async rebuildSession(sessionId: string): Promise<boolean> {
    try {
      return await this.request<boolean, 'rebuildSession'>('rebuildSession', { sessionId }, DEFAULT_WRITE_TIMEOUT_MS);
    } catch (err) {
      logger.debug({ err, sessionId }, 'TimelineProjection: rebuildSession failed');
      return false;
    }
  }

  async pruneSessionToAuthoritative(sessionId: string, keepLast = 5000): Promise<void> {
    try {
      await this.request('pruneSessionToAuthoritative', { sessionId, keepLast }, DEFAULT_WRITE_TIMEOUT_MS);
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
    if (this.pending.size === 0) return;
    const start = Date.now();
    while (this.pending.size > 0 && Date.now() - start < timeoutMs) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    if (this.pending.size > 0) {
      logger.warn({
        pendingCount: this.pending.size,
        elapsedMs: Date.now() - start,
        timeoutMs,
      }, 'TimelineProjection: drain timed out');
    }
  }

  /** Current number of in-flight worker requests. */
  getPendingCount(): number {
    return this.pending.size;
  }

  async shutdown(): Promise<void> {
    this.retentionStarted = false;
    clearTimeout(this.retentionRespawn);
    const worker = this.worker;
    this.worker = null;
    if (!worker) return;
    this.failAllPending(new Error('timeline_projection_shutdown'));
    try {
      await worker.terminate();
    } catch (err) {
      logger.debug({ err }, 'TimelineProjection: worker terminate failed');
    }
    this.consecutiveFailures = 0;
    this.cooldownUntil = 0;
  }
}

export const timelineProjection = new TimelineProjectionClient();

export type {
  ProjectionSessionMeta,
};
