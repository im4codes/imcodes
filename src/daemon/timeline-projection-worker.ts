import { nextHistoryCleanupAt } from './history-retention-clock.mjs';
import { startRetentionSettingsWatcher, type RetentionSettingsWatcherHandle } from './history-retention-watcher.mjs';
import type { TimelineTextTailOptions } from './timeline-projection-types.js';
import { parentPort, workerData, type Worker as NodeWorker } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { mkdirSync, statSync, existsSync, readFileSync, openSync, readSync, closeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { TimelineEvent, TimelineEventType } from './timeline-event.js';
import type {
  ProjectionSessionMeta,
  ProjectionWorkerEnvelope,
  ProjectionWorkerRequestType,
  ProjectionWorkerResponse,
} from './timeline-projection-types.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
type DatabaseSyncInstance = InstanceType<typeof DatabaseSync>;

type ProjectionStatus = 'missing' | 'building' | 'ready' | 'stale' | 'corrupt';
type WorkerRequest = {
  [K in ProjectionWorkerRequestType]: ProjectionWorkerEnvelope<K>;
}[ProjectionWorkerRequestType];
type ReadAccessDecision =
  | { route: 'serve'; staleFileMeta?: { size: number; mtimeMs: number } }
  | { route: 'empty' }
  | { route: 'needs_writer' };

const PROJECTION_VERSION = 1;
const WORKER_BUSY_TIMEOUT_MS = 5000;
const READ_ONLY_BUSY_TIMEOUT_MS = 4000;
const COLD_REBUILD_WAIT_MS = 1_200;
const PRUNE_DELETE_BATCH_SIZE = 5000;
const QUERY_BY_TYPES_UNION_LIMIT = 20;
const INCREMENTAL_VACUUM_MIN_FREELIST_PAGES = 64;
const INCREMENTAL_VACUUM_MAX_PAGES = 512;
const INCREMENTAL_VACUUM_BUSY_TIMEOUT_MS = 50;
const SMALL_WAL_CHECKPOINT_MAX_FRAMES = 512;
const DEFERRED_MAINTENANCE_PROGRESS_MS = 20;
const DEFERRED_MAINTENANCE_INITIAL_MS = 100;
const DEFERRED_MAINTENANCE_MAX_MS = 30_000;
const DEFERRED_MAINTENANCE_LOW_FREQ_MS = 5 * 60_000;
const DEFERRED_MAINTENANCE_MAX_ATTEMPTS = 12;
const MAINTENANCE_ERROR_LOG_INTERVAL_MS = 60 * 60_000;

const MAINTENANCE_CHECKPOINT_WORKER_CODE = `
'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(workerData.dbPath);
try {
  const busyMs = Math.max(1, Math.trunc(workerData.busyTimeoutMs || 50));
  db.exec('PRAGMA busy_timeout = ' + busyMs + ';');
  const passive = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
  const passiveBusy = Number((passive && passive.busy) || 0);
  const logFrames = Number((passive && passive.log) || 0);
  const checkpointedFrames = Number((passive && passive.checkpointed) || 0);
  let truncBusy = 0;
  let remainingLog = logFrames;
  if (passiveBusy === 0 && checkpointedFrames >= logFrames) {
    const trunc = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    truncBusy = Number((trunc && trunc.busy) || 0);
    remainingLog = Number((trunc && trunc.log) || 0);
  }
  parentPort.postMessage({
    ok: true,
    busy: passiveBusy !== 0 || truncBusy !== 0 || checkpointedFrames < logFrames || remainingLog > 0,
    log: logFrames,
    checkpointed: checkpointedFrames,
    remainingLog,
  });
} catch (err) {
  parentPort.postMessage({
    ok: false,
    error: err instanceof Error ? err.message : String(err),
  });
} finally {
  try { db.close(); } catch {}
}
`;
// The worker entry must not import local modules (it loads as raw .ts without a `.js` resolver), so it cannot ask the state-dir
// resolver itself: the client resolves the paths once and hands them over. There is deliberately no homedir() guess here — a worker
// that guessed would open the real ~/.imcodes for a scoped daemon.
if (typeof workerData?.dbPath !== 'string' || !workerData.dbPath) {
  throw new Error('timeline projection worker requires workerData.dbPath (resolved by the client)');
}
const dbPath: string = workerData.dbPath;
const isReadOnlyWorker = Boolean(workerData?.readOnly);
/** State directory the client resolved (IMCODES_HOME aware); defaults to the directory holding the projection db. */
const stateDir: string = typeof workerData?.stateDir === 'string' && workerData.stateDir ? workerData.stateDir : dirname(dbPath);
function timelineDir(): string {
  // Production clients pass the canonical <home>/timeline.sqlite path. The
  // worker contract also allows an arbitrary test db path, in which case the
  // JSONL fixture remains under the client-supplied state directory's timeline tree.
  return dbPath.endsWith('timeline.sqlite')
    ? join(dirname(dbPath), 'timeline')
    : join(stateDir, 'timeline');
}

let db: DatabaseSyncInstance | null = null;
const rebuildPromises = new Map<string, Promise<boolean>>();
const syncPromises = new Map<string, Promise<boolean>>();
const sessionMutationGenerations = new Map<string, number>();
const deletedSessions = new Set<string>();
let writesSinceCheckpoint = 0;
// Runtime constants are supplied by the client; this raw-TS entry has no runtime local imports.
const retention = workerData?.retention as { configPath: string; dayMs: number; maxDays: number; retryMs: number; batchSize: number } | undefined;
let retentionCutoff: number | null = null;
let retentionRunning = false;
let retentionRetryAfter = 0;
let retentionTimer: NodeJS.Timeout | undefined;
let retentionStopped = false;
let retentionWatchHandle: RetentionSettingsWatcherHandle | undefined;
let deferredMaintenanceTimer: NodeJS.Timeout | undefined;
let deferredMaintenanceAttempts = 0;
let deferredMaintenanceRunning = false;
let activeMaintenanceWorker: NodeWorker | null = null;
let activeMaintenanceWorkerExitPromise: Promise<number | null> | null = null;
let maintenanceWorkerFactory: ((code: string, options: Record<string, unknown>) => NodeWorker) | null = null;
let largeWalCheckpointPromise: Promise<{ busy: boolean; error?: string }> | null = null;
let lastMaintenanceErrorLogAt = 0;

function sessionFilePath(sessionId: string): string {
  const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return join(timelineDir(), `${safe}.jsonl`);
}

function ensureDb(): DatabaseSyncInstance {
  if (db) return db;
  if (retentionStopped) {
    throw new Error('Timeline projection worker is stopped');
  }
  if (isReadOnlyWorker) {
    const instance = new DatabaseSync(dbPath, { readOnly: true });
    instance.exec(`
      PRAGMA busy_timeout = ${READ_ONLY_BUSY_TIMEOUT_MS};
      PRAGMA query_only = ON;
      PRAGMA cache_size = -16000;
      PRAGMA mmap_size = 268435456;
    `);
    db = instance;
    return instance;
  }
  mkdirSync(dirname(dbPath), { recursive: true });
  const instance = new DatabaseSync(dbPath);
  const initialPageCount = Number(
    (instance.prepare('PRAGMA page_count').get() as { page_count: number | bigint }).page_count,
  );
  if (initialPageCount === 0) {
    // Must be set before allocating any tables or WAL pages; existing
    // auto_vacuum = 0 databases stay untouched to avoid blocking startup.
    instance.exec('PRAGMA auto_vacuum = INCREMENTAL;');
  }
  instance.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    -- Keep WAL autocheckpoint disabled so SQLite never triggers an unbounded
    -- synchronous checkpoint inside bounded delete/prune/retention/vacuum steps.
    -- Explicit maintenance (maybeCheckpoint / checkpointIfNeeded) owns full checkpoints.
    PRAGMA wal_autocheckpoint = 0;
    -- Without busy_timeout, any lock contention (e.g. a read worker holding a
    -- shared lock while this writer checkpoints the 500MB+ WAL) surfaces as an
    -- immediate SQLITE_BUSY throw. That throw bubbles up as projection_unavailable
    -- and used to trigger the synchronous JSONL fallback. Block-and-retry inside
    -- the worker thread instead (the worker thread is off the main event loop, so
    -- waiting here never stalls command handling).
    PRAGMA busy_timeout = ${WORKER_BUSY_TIMEOUT_MS};
    PRAGMA cache_size = -16000;
    PRAGMA mmap_size = 268435456;
    CREATE TABLE IF NOT EXISTS timeline_projection_events (
      session_id TEXT NOT NULL,
      append_ordinal INTEGER NOT NULL,
      event_id TEXT NOT NULL,
      ts INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      epoch INTEGER NOT NULL,
      type TEXT NOT NULL,
      source TEXT NOT NULL,
      confidence TEXT NOT NULL,
      streaming INTEGER NOT NULL DEFAULT 0,
      hidden INTEGER NOT NULL DEFAULT 0,
      text TEXT,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(session_id, append_ordinal)
    );
    CREATE INDEX IF NOT EXISTS idx_timeline_projection_events_session_ts
      ON timeline_projection_events(session_id, ts DESC, append_ordinal DESC);
    CREATE INDEX IF NOT EXISTS idx_timeline_projection_events_session_type_ts
      ON timeline_projection_events(session_id, type, ts DESC, append_ordinal DESC);
    CREATE INDEX IF NOT EXISTS idx_timeline_projection_events_session_streaming_ts
      ON timeline_projection_events(session_id, streaming, ts DESC, append_ordinal DESC);
    CREATE INDEX IF NOT EXISTS idx_timeline_projection_events_session_event_id
      ON timeline_projection_events(session_id, event_id);

    CREATE TABLE IF NOT EXISTS timeline_projection_sessions (
      session_id TEXT PRIMARY KEY,
      last_projected_append_ordinal INTEGER NOT NULL,
      source_file_size_bytes INTEGER NOT NULL,
      source_file_mtime_ms INTEGER NOT NULL,
      projection_version INTEGER NOT NULL,
      status TEXT NOT NULL,
      last_rebuilt_at INTEGER
    );
  `);
  instance.exec(`
    CREATE TABLE IF NOT EXISTS timeline_projection_cursors (
      session_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL, seq INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS timeline_retention (
      id INTEGER PRIMARY KEY CHECK(id = 1), cutoff INTEGER,
      last_success INTEGER, enabled_at INTEGER, next_run INTEGER, retry_after INTEGER NOT NULL DEFAULT 0,
      runs INTEGER NOT NULL DEFAULT 0, batches INTEGER NOT NULL DEFAULT 0,
      deleted INTEGER NOT NULL DEFAULT 0, last_error TEXT
    );
    INSERT OR IGNORE INTO timeline_retention(id) VALUES (1);
  `);
  retentionCutoff = (instance.prepare('SELECT cutoff FROM timeline_retention WHERE id = 1').get() as { cutoff: number | null }).cutoff;
  db = instance;
  return instance;
}

function runInTransaction(work: () => void): void {
  const database = ensureDb();
  database.exec('BEGIN IMMEDIATE');
  try {
    work();
    database.exec('COMMIT');
  } catch (err) {
    try {
      database.exec('ROLLBACK');
    } catch {
      // ignore rollback failures
    }
    throw err;
  }
}

function readSessionMeta(sessionId: string): ProjectionSessionMeta | null {
  const row = ensureDb().prepare(`
    SELECT session_id, last_projected_append_ordinal, source_file_size_bytes, source_file_mtime_ms, projection_version, status, last_rebuilt_at
    FROM timeline_projection_sessions
    WHERE session_id = ?
  `).get(sessionId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    sessionId: String(row.session_id),
    lastProjectedAppendOrdinal: Number(row.last_projected_append_ordinal),
    sourceFileSizeBytes: Number(row.source_file_size_bytes),
    sourceFileMtimeMs: Number(row.source_file_mtime_ms),
    projectionVersion: Number(row.projection_version),
    status: String(row.status) as ProjectionStatus,
    lastRebuiltAt: typeof row.last_rebuilt_at === 'number' ? row.last_rebuilt_at : null,
  };
}

function upsertSessionMeta(sessionId: string, meta: {
  lastProjectedAppendOrdinal: number;
  sourceFileSizeBytes: number;
  sourceFileMtimeMs: number;
  status: ProjectionStatus;
  lastRebuiltAt?: number | null;
}): void {
  ensureDb().prepare(`
    INSERT INTO timeline_projection_sessions (
      session_id, last_projected_append_ordinal, source_file_size_bytes, source_file_mtime_ms, projection_version, status, last_rebuilt_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      last_projected_append_ordinal = excluded.last_projected_append_ordinal,
      source_file_size_bytes = excluded.source_file_size_bytes,
      source_file_mtime_ms = excluded.source_file_mtime_ms,
      projection_version = excluded.projection_version,
      status = excluded.status,
      last_rebuilt_at = excluded.last_rebuilt_at
  `).run(
    sessionId,
    meta.lastProjectedAppendOrdinal,
    meta.sourceFileSizeBytes,
    meta.sourceFileMtimeMs,
    PROJECTION_VERSION,
    meta.status,
    meta.lastRebuiltAt ?? null,
  );
}

function bumpSessionMutationGeneration(sessionId: string): number {
  const next = (sessionMutationGenerations.get(sessionId) ?? 0) + 1;
  sessionMutationGenerations.set(sessionId, next);
  return next;
}

function deleteSessionRows(sessionId: string): void {
  bumpSessionMutationGeneration(sessionId);
  const database = ensureDb();
  database.prepare('DELETE FROM timeline_projection_events WHERE session_id = ?').run(sessionId);
  database.prepare('DELETE FROM timeline_projection_sessions WHERE session_id = ?').run(sessionId);
  database.prepare('DELETE FROM timeline_projection_cursors WHERE session_id = ?').run(sessionId);
}

function currentFileMeta(sessionId: string): { exists: boolean; size: number; mtimeMs: number } {
  const filePath = sessionFilePath(sessionId);
  if (!existsSync(filePath)) return { exists: false, size: 0, mtimeMs: 0 };
  const stat = statSync(filePath);
  return { exists: true, size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) };
}

function parseLinesAscending(sessionId: string): TimelineEvent[] {
  const filePath = sessionFilePath(sessionId);
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, 'utf8');
  if (!raw.trim()) return [];
  const events: TimelineEvent[] = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try {
      const event = JSON.parse(line) as TimelineEvent;
      if (event.sessionId === sessionId) events.push(event);
    } catch {
      // preserve JSONL tolerance: corrupt lines are skipped
    }
  }
  return events;
}

function parseAppendedEvents(sessionId: string, startOffset: number, endOffset: number): TimelineEvent[] | null {
  const filePath = sessionFilePath(sessionId);
  if (!existsSync(filePath)) return [];
  if (endOffset <= startOffset) return [];

  let fd: number | null = null;
  try {
    fd = openSync(filePath, 'r');
    const expectedLength = endOffset - startOffset;
    const buf = Buffer.alloc(expectedLength);
    let totalRead = 0;
    while (totalRead < expectedLength) {
      const bytesRead = readSync(fd, buf, totalRead, expectedLength - totalRead, startOffset + totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    if (totalRead !== expectedLength) return null;

    const raw = buf.toString('utf8');
    if (!raw.trim()) return [];

    const events: TimelineEvent[] = [];
    for (const line of raw.split('\n')) {
      if (!line) continue;
      try {
        const event = JSON.parse(line) as TimelineEvent;
        if (event.sessionId === sessionId) events.push(event);
      } catch {
        return null;
      }
    }
    return events;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function extractTextAndStreaming(event: TimelineEvent): { text: string | null; streaming: number } {
  const text = typeof event.payload?.text === 'string' ? event.payload.text : null;
  const streaming = event.payload?.streaming === true ? 1 : 0;
  return { text, streaming };
}

function insertProjectedEvent(database: DatabaseSyncInstance, sessionId: string, appendOrdinal: number, event: TimelineEvent): void {
  database.prepare(`
    INSERT INTO timeline_projection_cursors(session_id, epoch, seq) VALUES (?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET epoch = excluded.epoch, seq = excluded.seq
    WHERE excluded.epoch > epoch OR (excluded.epoch = epoch AND excluded.seq > seq)
  `).run(sessionId, event.epoch, event.seq);
  // Invalid/missing timestamps are retained conservatively, never coerced to zero.
  const validTs = Number.isSafeInteger(event.ts) && event.ts >= 0 && event.ts <= 8.64e15;
  if (validTs && retentionCutoff !== null && event.ts < retentionCutoff) return;
  const storedTs = validTs ? event.ts : 'invalid';
  const { text, streaming } = extractTextAndStreaming(event);
  database.prepare(`
    INSERT INTO timeline_projection_events (
      session_id, append_ordinal, event_id, ts, seq, epoch, type, source, confidence, streaming, hidden, text, payload_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    sessionId,
    appendOrdinal,
    event.eventId,
    storedTs,
    event.seq,
    event.epoch,
    event.type,
    event.source,
    event.confidence,
    streaming,
    event.hidden === true ? 1 : 0,
    text,
    JSON.stringify(event.payload),
    storedTs,
    Date.now(),
  );
}

async function rebuildSessionInternal(sessionId: string): Promise<boolean> {
  const existing = rebuildPromises.get(sessionId);
  if (existing) return existing;
  const promise = Promise.resolve().then(() => {
    const database = ensureDb();
    const fileMeta = currentFileMeta(sessionId);
    if (!fileMeta.exists) {
      // A SQLite-only projection remains readable after retention. Explicit
      // session deletion / the existing JSONL cleanup still delete via deleteSession.
      if (retentionCutoff === null) deleteSessionRows(sessionId);
      return true;
    }
    upsertSessionMeta(sessionId, {
      lastProjectedAppendOrdinal: 0,
      sourceFileSizeBytes: fileMeta.size,
      sourceFileMtimeMs: fileMeta.mtimeMs,
      status: 'building',
      lastRebuiltAt: Date.now(),
    });
    const events = parseLinesAscending(sessionId);
    bumpSessionMutationGeneration(sessionId);
    runInTransaction(() => {
      database.prepare('DELETE FROM timeline_projection_events WHERE session_id = ?').run(sessionId);
      let appendOrdinal = 0;
      for (const event of events) {
        appendOrdinal += 1;
        insertProjectedEvent(database, sessionId, appendOrdinal, event);
      }
      upsertSessionMeta(sessionId, {
        lastProjectedAppendOrdinal: appendOrdinal,
        sourceFileSizeBytes: fileMeta.size,
        sourceFileMtimeMs: fileMeta.mtimeMs,
        status: 'ready',
        lastRebuiltAt: Date.now(),
      });
    });
    writesSinceCheckpoint += Math.max(events.length, 1);
    maybeCheckpoint();
    return true;
  }).finally(() => {
    rebuildPromises.delete(sessionId);
  });
  rebuildPromises.set(sessionId, promise);
  return promise;
}

function scheduleSessionRebuild(sessionId: string): void {
  if (deletedSessions.has(sessionId)) return;
  const scheduledGeneration = sessionMutationGenerations.get(sessionId) ?? 0;
  setImmediate(() => {
    if (deletedSessions.has(sessionId)) return;
    if ((sessionMutationGenerations.get(sessionId) ?? 0) !== scheduledGeneration) return;
    void rebuildSessionInternal(sessionId).catch(() => {
      // Query paths must stay fast and fail-open; an explicit rebuild request or
      // the next append/query can retry projection repair.
    });
  });
}

function markSessionReady(
  sessionId: string,
  meta: ProjectionSessionMeta | null,
  fileMeta: { exists: boolean; size: number; mtimeMs: number },
): void {
  upsertSessionMeta(sessionId, {
    lastProjectedAppendOrdinal: meta?.lastProjectedAppendOrdinal ?? 0,
    sourceFileSizeBytes: fileMeta.size,
    sourceFileMtimeMs: fileMeta.mtimeMs,
    status: fileMeta.exists ? 'ready' : 'missing',
    lastRebuiltAt: meta?.lastRebuiltAt ?? null,
  });
}

async function syncSessionDelta(sessionId: string, meta: ProjectionSessionMeta): Promise<boolean> {
  const fileMeta = currentFileMeta(sessionId);
  if (!fileMeta.exists) {
    if (retentionCutoff === null) deleteSessionRows(sessionId);
    return retentionCutoff !== null && readSessionMeta(sessionId) !== null;
  }

  if (fileMeta.size === meta.sourceFileSizeBytes) {
    // JSONL is append-only. If only mtime drifted, just refresh the tracked
    // source metadata instead of rebuilding the full projection.
    if (fileMeta.mtimeMs !== meta.sourceFileMtimeMs) {
      markSessionReady(sessionId, meta, fileMeta);
    }
    return true;
  }

  if (fileMeta.size < meta.sourceFileSizeBytes || fileMeta.mtimeMs < meta.sourceFileMtimeMs) {
    await rebuildSessionInternal(sessionId);
    return true;
  }

  const appendedEvents = parseAppendedEvents(sessionId, meta.sourceFileSizeBytes, fileMeta.size);
  if (appendedEvents === null) {
    await rebuildSessionInternal(sessionId);
    return true;
  }

  if (appendedEvents.length === 0) {
    markSessionReady(sessionId, meta, fileMeta);
    return true;
  }

  const database = ensureDb();
  runInTransaction(() => {
    let appendOrdinal = meta.lastProjectedAppendOrdinal;
    for (const event of appendedEvents) {
      appendOrdinal += 1;
      insertProjectedEvent(database, sessionId, appendOrdinal, event);
    }
    upsertSessionMeta(sessionId, {
      lastProjectedAppendOrdinal: appendOrdinal,
      sourceFileSizeBytes: fileMeta.size,
      sourceFileMtimeMs: fileMeta.mtimeMs,
      status: 'ready',
      lastRebuiltAt: meta.lastRebuiltAt,
    });
  });
  writesSinceCheckpoint += appendedEvents.length;
  maybeCheckpoint();
  return true;
}

async function syncSessionDeltaSerialized(sessionId: string): Promise<boolean> {
  const existing = syncPromises.get(sessionId);
  if (existing) return existing;
  const promise = Promise.resolve().then(async () => {
    const meta = readSessionMeta(sessionId);
    if (!meta || meta.status !== 'ready' || meta.projectionVersion !== PROJECTION_VERSION) {
      return rebuildSessionInternal(sessionId);
    }
    return syncSessionDelta(sessionId, meta);
  }).finally(() => {
    syncPromises.delete(sessionId);
  });
  syncPromises.set(sessionId, promise);
  return promise;
}

function hasAnyProjectedRow(database: DatabaseSyncInstance, sessionId: string): boolean {
  return (
    database.prepare('SELECT 1 FROM timeline_projection_events WHERE session_id = ? LIMIT 1').get(sessionId) !== undefined
  );
}

async function waitForBoundedSyncOrRebuild(sessionId: string, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      syncSessionDeltaSerialized(sessionId).then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function prepareSqliteRead(sessionId: string): Promise<boolean> {
  const database = ensureDb();
  const meta = readSessionMeta(sessionId);
  const fileMeta = currentFileMeta(sessionId);
  if (!fileMeta.exists) {
    if (retentionCutoff === null) deleteSessionRows(sessionId);
    return retentionCutoff !== null && readSessionMeta(sessionId) !== null;
  }
  if (!meta) {
    if (deletedSessions.has(sessionId) || fileMeta.size === 0) {
      return false;
    }
    const ready = await waitForBoundedSyncOrRebuild(sessionId, COLD_REBUILD_WAIT_MS);
    if (!ready) {
      throw new Error('timeline_projection_timeout:cold_rebuild');
    }
    return true;
  }
  if (meta.status !== 'ready' || meta.projectionVersion !== PROJECTION_VERSION) {
    if ((meta.lastProjectedAppendOrdinal === 0 || !hasAnyProjectedRow(database, sessionId)) && fileMeta.size > 0) {
      const ready = await waitForBoundedSyncOrRebuild(sessionId, COLD_REBUILD_WAIT_MS);
      if (!ready) {
        throw new Error('timeline_projection_timeout:cold_rebuild');
      }
      return true;
    }
    scheduleSessionRebuild(sessionId);
    return true;
  }
  if (meta.sourceFileSizeBytes === fileMeta.size && meta.sourceFileMtimeMs !== fileMeta.mtimeMs) {
    markSessionReady(sessionId, meta, fileMeta);
    return true;
  }
  if (meta.sourceFileSizeBytes !== fileMeta.size || meta.sourceFileMtimeMs !== fileMeta.mtimeMs) {
    if ((meta.lastProjectedAppendOrdinal === 0 || !hasAnyProjectedRow(database, sessionId)) && fileMeta.size > 0) {
      const ready = await waitForBoundedSyncOrRebuild(sessionId, COLD_REBUILD_WAIT_MS);
      if (!ready) {
        throw new Error('timeline_projection_timeout:cold_rebuild');
      }
      return true;
    }
    scheduleSessionRebuild(sessionId);
  }
  return true;
}

function readRetentionCutoffFromDb(database: DatabaseSyncInstance): number | null {
  try {
    const row = database.prepare('SELECT cutoff FROM timeline_retention WHERE id = 1').get() as
      | { cutoff: number | null }
      | undefined;
    return row?.cutoff ?? null;
  } catch {
    return null;
  }
}

async function prepareReadAccess(sessionId: string): Promise<ReadAccessDecision> {
  if (!isReadOnlyWorker) {
    return (await prepareSqliteRead(sessionId)) ? { route: 'serve' } : { route: 'empty' };
  }
  let meta: ProjectionSessionMeta | null;
  let database: DatabaseSyncInstance;
  try {
    database = ensureDb();
    meta = readSessionMeta(sessionId);
  } catch {
    return { route: 'needs_writer' };
  }
  const fileMeta = currentFileMeta(sessionId);
  if (!fileMeta.exists) {
    if (!meta) return { route: 'empty' };
    return readRetentionCutoffFromDb(database) !== null ? { route: 'serve' } : { route: 'needs_writer' };
  }
  if (!meta) {
    return fileMeta.size === 0 ? { route: 'empty' } : { route: 'needs_writer' };
  }
  if (meta.status !== 'ready' || meta.projectionVersion !== PROJECTION_VERSION) {
    return { route: 'needs_writer' };
  }
  if (meta.sourceFileSizeBytes === fileMeta.size && meta.sourceFileMtimeMs !== fileMeta.mtimeMs) {
    return {
      route: 'serve',
      staleFileMeta: { size: meta.sourceFileSizeBytes, mtimeMs: meta.sourceFileMtimeMs },
    };
  }
  if (meta.sourceFileSizeBytes !== fileMeta.size || meta.sourceFileMtimeMs !== fileMeta.mtimeMs) {
    if ((meta.lastProjectedAppendOrdinal === 0 || !hasAnyProjectedRow(database, sessionId)) && fileMeta.size > 0) {
      return { route: 'needs_writer' };
    }
    return {
      route: 'serve',
      staleFileMeta: { size: meta.sourceFileSizeBytes, mtimeMs: meta.sourceFileMtimeMs },
    };
  }
  return { route: 'serve' };
}

async function handleSyncIfStale(sessionId: string, expectedSize: number, expectedMtimeMs: number): Promise<boolean> {
  if (isReadOnlyWorker) {
    throw new Error('Timeline projection read worker cannot execute syncIfStale');
  }
  const meta = readSessionMeta(sessionId);
  if (!meta) return false;
  if (meta.status !== 'ready' || meta.projectionVersion !== PROJECTION_VERSION) {
    return rebuildSessionInternal(sessionId);
  }
  if (meta.sourceFileSizeBytes !== expectedSize || meta.sourceFileMtimeMs !== expectedMtimeMs) {
    return true;
  }
  return syncSessionDeltaSerialized(sessionId);
}

function rowToEvent(row: Record<string, unknown>): TimelineEvent {
  const payload = JSON.parse(String(row.payload_json)) as Record<string, unknown>;
  return {
    eventId: String(row.event_id),
    sessionId: String(row.session_id),
    ts: Number(row.ts),
    seq: Number(row.seq),
    epoch: Number(row.epoch),
    source: String(row.source) as TimelineEvent['source'],
    confidence: String(row.confidence) as TimelineEvent['confidence'],
    type: String(row.type) as TimelineEvent['type'],
    payload,
    ...(Number(row.hidden) === 1 ? { hidden: true } : {}),
  };
}

function estimateWalFrames(database: DatabaseSyncInstance): number {
  const walPath = `${dbPath}-wal`;
  if (!existsSync(walPath)) return 0;
  try {
    const walBytes = statSync(walPath).size;
    if (walBytes <= 32) return 0;
    const pageSize = Number(
      (database.prepare('PRAGMA page_size').get() as { page_size: number | bigint }).page_size,
    );
    const frameSize = (Number.isFinite(pageSize) && pageSize > 0 ? pageSize : 4096) + 24;
    return Math.floor((walBytes - 32) / frameSize);
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

function runNonBlockingCheckpoint(database: DatabaseSyncInstance): { completed: boolean; busy: boolean } {
  database.exec(`PRAGMA busy_timeout = ${INCREMENTAL_VACUUM_BUSY_TIMEOUT_MS};`);
  try {
    const passive = database.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as
      | { busy?: number | bigint; log?: number | bigint; checkpointed?: number | bigint }
      | undefined;
    const passiveBusy = Number(passive?.busy ?? 0);
    const logFrames = Number(passive?.log ?? 0);
    const checkpointedFrames = Number(passive?.checkpointed ?? 0);
    if (passiveBusy === 0 && checkpointedFrames >= logFrames) {
      const trunc = database.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
        | { busy?: number | bigint; log?: number | bigint; checkpointed?: number | bigint }
        | undefined;
      const truncBusy = Number(trunc?.busy ?? 0);
      const remainingLog = Number(trunc?.log ?? 0);
      if (truncBusy === 0 && remainingLog === 0) {
        return { completed: true, busy: false };
      }
    }
    return { completed: false, busy: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/locked|busy/i.test(msg)) {
      return { completed: false, busy: true };
    }
    throw err;
  } finally {
    try {
      database.exec(`PRAGMA busy_timeout = ${WORKER_BUSY_TIMEOUT_MS};`);
    } catch {
      // ignore if database is closing
    }
  }
}

function maybeCheckpoint(): void {
  if (writesSinceCheckpoint < 256) return;
  writesSinceCheckpoint = 0;
  const database = ensureDb();
  const walFrames = estimateWalFrames(database);
  if (walFrames <= 0) return;
  if (walFrames > SMALL_WAL_CHECKPOINT_MAX_FRAMES) {
    scheduleDeferredMaintenanceFromForeground();
    return;
  }
  const res = runNonBlockingCheckpoint(database);
  if (!res.completed) {
    scheduleDeferredMaintenanceFromForeground();
  }
}

export interface IncrementalVacuumResult {
  vacuumed: boolean;
  freelistBefore: number;
  freelistAfter: number;
  checkpointSkipped: boolean;
  checkpointBlocked: boolean;
  needsMaintenance: boolean;
}

export type LargeWalCheckpointResult = { busy: boolean; error?: string };

function logDeferredMaintenanceError(err: unknown): void {
  const now = Date.now();
  if (now - lastMaintenanceErrorLogAt < MAINTENANCE_ERROR_LOG_INTERVAL_MS) return;
  lastMaintenanceErrorLogAt = now;
  const message = err instanceof Error ? err.message : String(err);
  console.warn('SQLite timeline deferred maintenance failed; backing off:', message);
}

function getNodeWorkerConstructor(): (new (filename: string | URL, options?: Record<string, unknown>) => NodeWorker) | undefined {
  try {
    const wt = require('node:worker_threads') as { Worker?: new (filename: string | URL, options?: Record<string, unknown>) => NodeWorker };
    return typeof wt.Worker === 'function' ? wt.Worker : undefined;
  } catch {
    return undefined;
  }
}

export function setMaintenanceWorkerFactoryForTests(
  factory?: ((code: string, options: Record<string, unknown>) => NodeWorker) | null,
): void {
  maintenanceWorkerFactory = factory ?? null;
}

function defaultRunLargeWalCheckpoint(): Promise<LargeWalCheckpointResult> {
  if (retentionStopped) return Promise.resolve({ busy: false });
  if (activeMaintenanceWorkerExitPromise) {
    return activeMaintenanceWorkerExitPromise.then(() => ({ busy: false }));
  }
  let worker: NodeWorker;
  try {
    if (maintenanceWorkerFactory) {
      worker = maintenanceWorkerFactory(MAINTENANCE_CHECKPOINT_WORKER_CODE, {
        eval: true,
        workerData: { dbPath, busyTimeoutMs: INCREMENTAL_VACUUM_BUSY_TIMEOUT_MS },
        execArgv: ['--disable-warning=ExperimentalWarning'],
      });
    } else {
      const NodeWorkerCtor = getNodeWorkerConstructor();
      if (typeof NodeWorkerCtor !== 'function') {
        return Promise.resolve({ busy: true, error: 'worker_threads.Worker unavailable' });
      }
      worker = new NodeWorkerCtor(MAINTENANCE_CHECKPOINT_WORKER_CODE, {
        eval: true,
        workerData: { dbPath, busyTimeoutMs: INCREMENTAL_VACUUM_BUSY_TIMEOUT_MS },
        execArgv: ['--disable-warning=ExperimentalWarning'],
      });
    }
  } catch (err) {
    return Promise.resolve({ busy: true, error: err instanceof Error ? err.message : String(err) });
  }

  return new Promise<LargeWalCheckpointResult>((resolve) => {
    let savedResult: LargeWalCheckpointResult | null = null;
    let settled = false;
    const finish = (res: LargeWalCheckpointResult): void => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    activeMaintenanceWorker = worker;
    activeMaintenanceWorkerExitPromise = new Promise<number | null>((resolveExit) => {
      worker.once('exit', (code) => {
        if (activeMaintenanceWorker === worker) {
          activeMaintenanceWorker = null;
          activeMaintenanceWorkerExitPromise = null;
        }
        resolveExit(code);
        if (!savedResult) {
          savedResult = code === 0 ? { busy: false } : { busy: true, error: `maintenance worker exited with code ${code}` };
        }
        finish(savedResult);
      });
    });

    worker.unref();
    worker.once('message', (msg: { ok?: boolean; busy?: boolean; error?: string }) => {
      if (msg?.ok) {
        savedResult = { busy: Boolean(msg.busy) };
      } else {
        savedResult = { busy: true, error: msg?.error ?? 'maintenance checkpoint failed' };
      }
    });
    worker.once('error', (err) => {
      if (!savedResult) {
        savedResult = { busy: true, error: err instanceof Error ? err.message : String(err) };
      }
    });
  });
}

let largeWalCheckpointRunner: () => Promise<LargeWalCheckpointResult> = defaultRunLargeWalCheckpoint;

export function setLargeWalCheckpointRunnerForTests(
  runner?: (defaultRunner: () => Promise<LargeWalCheckpointResult>) => Promise<LargeWalCheckpointResult>,
): void {
  largeWalCheckpointRunner = runner ? () => runner(defaultRunLargeWalCheckpoint) : defaultRunLargeWalCheckpoint;
}

function runLargeWalCheckpoint(): Promise<LargeWalCheckpointResult> {
  if (largeWalCheckpointPromise) return largeWalCheckpointPromise;
  const promise = Promise.resolve()
    .then(() => largeWalCheckpointRunner())
    .catch((err): LargeWalCheckpointResult => ({
      busy: true,
      error: err instanceof Error ? err.message : String(err),
    }))
    .finally(() => {
      largeWalCheckpointPromise = null;
    });
  largeWalCheckpointPromise = promise;
  return promise;
}

let activeDeferredMaintenancePromise: Promise<void> | null = null;
let activeRetentionPromise: Promise<Record<string, unknown>> | null = null;

function nextMaintenanceBackoffMs(attempt: number): number {
  return Math.min(DEFERRED_MAINTENANCE_MAX_MS, DEFERRED_MAINTENANCE_INITIAL_MS * 2 ** Math.min(attempt + 1, 10));
}

function scheduleDeferredMaintenanceTimer(delayMs: number): void {
  if (retentionStopped || deferredMaintenanceTimer || deferredMaintenanceRunning) return;
  const clampedDelay = Math.max(20, Math.min(DEFERRED_MAINTENANCE_LOW_FREQ_MS, Math.trunc(delayMs)));
  deferredMaintenanceTimer = setTimeout(() => {
    deferredMaintenanceTimer = undefined;
    const p = runDeferredMaintenance();
    activeDeferredMaintenancePromise = p;
    void p.catch((err) => {
      logDeferredMaintenanceError(err);
    });
  }, clampedDelay);
  deferredMaintenanceTimer.unref();
}

function scheduleDeferredMaintenanceFromForeground(): void {
  if (retentionStopped || deferredMaintenanceTimer || deferredMaintenanceRunning) return;
  deferredMaintenanceAttempts = 0;
  scheduleDeferredMaintenanceTimer(DEFERRED_MAINTENANCE_INITIAL_MS);
}

export async function runDeferredMaintenance(): Promise<void> {
  if (retentionStopped || deferredMaintenanceRunning) return;
  deferredMaintenanceRunning = true;
  let madeProgress = false;
  let needsRetry = false;
  let hadError = false;
  try {
    const database = ensureDb();
    const vac = maybeIncrementalVacuum(database);
    if (vac.vacuumed && vac.freelistAfter < vac.freelistBefore) {
      madeProgress = true;
    }
    if (vac.needsMaintenance) {
      needsRetry = true;
    }
    const pendingFrames = estimateWalFrames(database);
    if (pendingFrames > SMALL_WAL_CHECKPOINT_MAX_FRAMES) {
      const ckpt = await runLargeWalCheckpoint();
      if (retentionStopped) return;
      if (ckpt.error) {
        hadError = true;
        needsRetry = true;
        logDeferredMaintenanceError(ckpt.error);
      } else if (ckpt.busy) {
        needsRetry = true;
      } else {
        writesSinceCheckpoint = 0;
        madeProgress = true;
        const remainingFreelist = Number(
          (database.prepare('PRAGMA freelist_count').get() as { freelist_count: number | bigint }).freelist_count,
        );
        needsRetry = remainingFreelist >= INCREMENTAL_VACUUM_MIN_FREELIST_PAGES || estimateWalFrames(database) > 0;
      }
    } else if (pendingFrames > 0 || writesSinceCheckpoint > 0) {
      database.exec(`PRAGMA busy_timeout = ${INCREMENTAL_VACUUM_BUSY_TIMEOUT_MS}`);
      try {
        const passive = database.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as
          | { busy?: number | bigint; log?: number | bigint; checkpointed?: number | bigint }
          | undefined;
        const passiveBusy = Number(passive?.busy ?? 0);
        const logFrames = Number(passive?.log ?? 0);
        const checkpointedFrames = Number(passive?.checkpointed ?? 0);
        if (passiveBusy === 0 && checkpointedFrames >= logFrames) {
          const trunc = database.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
            | { busy?: number | bigint; log?: number | bigint }
            | undefined;
          if (Number(trunc?.busy ?? 0) !== 0 || Number(trunc?.log ?? 0) > 0) {
            needsRetry = true;
          } else {
            writesSinceCheckpoint = 0;
            madeProgress = true;
            const remainingFreelist = Number(
              (database.prepare('PRAGMA freelist_count').get() as { freelist_count: number | bigint }).freelist_count,
            );
            needsRetry = remainingFreelist >= INCREMENTAL_VACUUM_MIN_FREELIST_PAGES;
          }
        } else {
          needsRetry = true;
        }
      } finally {
        try {
          database.exec(`PRAGMA busy_timeout = ${WORKER_BUSY_TIMEOUT_MS}`);
        } catch {
          // ignore if database is closing
        }
      }
    }
  } catch (err) {
    if (retentionStopped) return;
    hadError = true;
    needsRetry = true;
    logDeferredMaintenanceError(err);
  } finally {
    deferredMaintenanceRunning = false;
    activeDeferredMaintenancePromise = null;
    if (!retentionStopped && (hadError || needsRetry)) {
      if (!hadError && madeProgress) {
        deferredMaintenanceAttempts = 0;
        scheduleDeferredMaintenanceTimer(DEFERRED_MAINTENANCE_PROGRESS_MS);
      } else if (deferredMaintenanceAttempts < DEFERRED_MAINTENANCE_MAX_ATTEMPTS) {
        const delay = nextMaintenanceBackoffMs(deferredMaintenanceAttempts);
        deferredMaintenanceAttempts += 1;
        scheduleDeferredMaintenanceTimer(delay);
      } else {
        scheduleDeferredMaintenanceTimer(DEFERRED_MAINTENANCE_LOW_FREQ_MS);
      }
    } else {
      deferredMaintenanceAttempts = 0;
    }
  }
}

/**
 * Pure bounded incremental vacuum step for auto_vacuum=INCREMENTAL databases.
 * Returns pending/blocked flags so callers own retry scheduling without side effects.
 * Never checkpoints a large backlog WAL synchronously inside the worker step.
 */
export function maybeIncrementalVacuum(
  database: DatabaseSyncInstance,
  maxPages = INCREMENTAL_VACUUM_MAX_PAGES,
  minFreelistPages = INCREMENTAL_VACUUM_MIN_FREELIST_PAGES,
): IncrementalVacuumResult {
  const autoVacuum = Number(
    (database.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number | bigint }).auto_vacuum,
  );
  if (autoVacuum !== 2) {
    return {
      vacuumed: false,
      freelistBefore: 0,
      freelistAfter: 0,
      checkpointSkipped: false,
      checkpointBlocked: false,
      needsMaintenance: false,
    };
  }
  const threshold = Math.max(1, Math.trunc(minFreelistPages));
  const freelistBefore = Number(
    (database.prepare('PRAGMA freelist_count').get() as { freelist_count: number | bigint }).freelist_count,
  );
  if (freelistBefore < threshold) {
    return {
      vacuumed: false,
      freelistBefore,
      freelistAfter: freelistBefore,
      checkpointSkipped: false,
      checkpointBlocked: false,
      needsMaintenance: false,
    };
  }
  const boundedMaxPages = Math.max(1, Math.trunc(maxPages));
  database.exec(`PRAGMA busy_timeout = ${INCREMENTAL_VACUUM_BUSY_TIMEOUT_MS}`);
  let vacuumed = false;
  let checkpointSkipped = false;
  let checkpointBlocked = false;
  try {
    database.exec(`PRAGMA incremental_vacuum(${boundedMaxPages});`);
    vacuumed = true;
    // Only checkpoint inline when WAL pending frames are within the small budget;
    // large backlog WALs offload to the isolated maintenance worker.
    if (estimateWalFrames(database) <= SMALL_WAL_CHECKPOINT_MAX_FRAMES) {
      const ckpt = database.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as
        | { busy?: number | bigint; log?: number | bigint; checkpointed?: number | bigint }
        | undefined;
      if (Number(ckpt?.busy ?? 0) !== 0 || Number(ckpt?.checkpointed ?? 0) < Number(ckpt?.log ?? 0)) {
        checkpointBlocked = true;
      }
    } else {
      checkpointSkipped = true;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/locked|busy/i.test(msg)) {
      throw err;
    }
    checkpointBlocked = true;
  } finally {
    try {
      database.exec(`PRAGMA busy_timeout = ${WORKER_BUSY_TIMEOUT_MS}`);
    } catch {
      // ignore if database is closing
    }
  }
  const freelistAfter = Number(
    (database.prepare('PRAGMA freelist_count').get() as { freelist_count: number | bigint }).freelist_count,
  );
  const needsMaintenance = checkpointSkipped || checkpointBlocked || freelistAfter >= threshold;
  return {
    vacuumed,
    freelistBefore,
    freelistAfter,
    checkpointSkipped,
    checkpointBlocked,
    needsMaintenance,
  };
}

async function handleRecordAppendedEvent(event: TimelineEvent): Promise<boolean> {
  deletedSessions.delete(event.sessionId);
  const fileMeta = currentFileMeta(event.sessionId);
  if (!fileMeta.exists) return false;
  const meta = readSessionMeta(event.sessionId);
  const serializedEvent = JSON.stringify(event) + '\n';
  const appendedBytes = Buffer.byteLength(serializedEvent);
  if (
    !meta
    || meta.status !== 'ready'
    || meta.projectionVersion !== PROJECTION_VERSION
    || fileMeta.size !== meta.sourceFileSizeBytes + appendedBytes
    || fileMeta.mtimeMs < meta.sourceFileMtimeMs
  ) {
    if (meta && meta.status === 'ready' && meta.projectionVersion === PROJECTION_VERSION) {
      await syncSessionDelta(event.sessionId, meta);
    } else {
      await rebuildSessionInternal(event.sessionId);
    }
    return true;
  }
  const database = ensureDb();
  const nextOrdinal = (meta?.lastProjectedAppendOrdinal ?? 0) + 1;
  runInTransaction(() => {
    insertProjectedEvent(database, event.sessionId, nextOrdinal, event);
    upsertSessionMeta(event.sessionId, {
      lastProjectedAppendOrdinal: nextOrdinal,
      sourceFileSizeBytes: fileMeta.size,
      sourceFileMtimeMs: fileMeta.mtimeMs,
      status: 'ready',
      lastRebuiltAt: meta?.lastRebuiltAt ?? null,
    });
  });
  writesSinceCheckpoint += 1;
  maybeCheckpoint();
  return true;
}

function buildRangeSql(
  base: string,
  afterTs?: number,
  afterSeq?: number,
  epoch?: number,
  beforeTs?: number,
): { sql: string; params: unknown[] } {
  const clauses = [base];
  const params: unknown[] = [];
  if (epoch !== undefined) {
    clauses.push('AND epoch = ?');
    params.push(epoch);
  }
  if (afterSeq !== undefined) {
    clauses.push('AND seq > ?');
    params.push(afterSeq);
  }
  // A validated same-epoch sequence cursor is authoritative. Combining it
  // with a timestamp using AND would drop events sharing the boundary ts.
  if (afterTs !== undefined && (afterSeq === undefined || epoch === undefined)) {
    clauses.push('AND ts > ?');
    params.push(afterTs);
  }
  if (beforeTs !== undefined) {
    clauses.push('AND ts < ?');
    params.push(beforeTs);
  }
  return { sql: clauses.join(' '), params };
}

async function handleQueryHistory(
  sessionId: string,
  afterTs?: number,
  afterSeq?: number,
  epoch?: number,
  beforeTs?: number,
  limit = 500,
): Promise<
  | { source: 'sqlite'; events: TimelineEvent[]; staleFileMeta?: { size: number; mtimeMs: number } }
  | { source: 'needs_writer' }
> {
  const access = await prepareReadAccess(sessionId);
  if (access.route === 'needs_writer') return { source: 'needs_writer' };
  if (access.route === 'empty') return { source: 'sqlite', events: [] };
  const boundedLimit = Math.max(1, Math.min(limit, 10_000));
  const { sql, params } = buildRangeSql(
    'SELECT * FROM timeline_projection_events WHERE session_id = ?',
    afterTs,
    afterSeq,
    epoch,
    beforeTs,
  );
  const rows = ensureDb().prepare(`${sql} ORDER BY ts DESC, append_ordinal DESC LIMIT ?`).all(...([sessionId, ...params, boundedLimit] as any[])) as Array<Record<string, unknown>>;
  return {
    source: 'sqlite',
    events: rows.reverse().map(rowToEvent),
    ...(access.staleFileMeta ? { staleFileMeta: access.staleFileMeta } : {}),
  };
}

async function handleHasEventId(sessionId: string, eventId: string): Promise<
  | { exists: boolean; staleFileMeta?: { size: number; mtimeMs: number } }
  | { source: 'needs_writer' }
> {
  const access = await prepareReadAccess(sessionId);
  if (access.route === 'needs_writer') return { source: 'needs_writer' };
  if (access.route === 'empty') return { exists: false };
  const row = ensureDb().prepare(`
    SELECT 1 AS found
    FROM timeline_projection_events
    WHERE session_id = ? AND event_id = ?
    LIMIT 1
  `).get(sessionId, eventId) as { found: number } | undefined;
  return {
    exists: Boolean(row?.found),
    ...(access.staleFileMeta ? { staleFileMeta: access.staleFileMeta } : {}),
  };
}

async function handleQueryLatest(sessionId: string, includeMeta = false): Promise<
  | { epoch: number; seq: number }
  | { latest: { epoch: number; seq: number } | null; staleFileMeta?: { size: number; mtimeMs: number } }
  | null
  | { source: 'needs_writer' }
> {
  const access = await prepareReadAccess(sessionId);
  if (access.route === 'needs_writer') return { source: 'needs_writer' };
  if (access.route === 'empty') return includeMeta ? { latest: null } : null;
  let latest: { epoch: number; seq: number } | null = null;
  const cursor = ensureDb().prepare('SELECT epoch, seq FROM timeline_projection_cursors WHERE session_id = ?').get(sessionId) as { epoch: number; seq: number } | undefined;
  if (cursor) {
    latest = cursor;
  } else {
    const row = ensureDb().prepare(`
      SELECT epoch, seq
      FROM timeline_projection_events
      WHERE session_id = ?
      ORDER BY append_ordinal DESC
      LIMIT 1
    `).get(sessionId) as Record<string, unknown> | undefined;
    if (row) {
      latest = { epoch: Number(row.epoch), seq: Number(row.seq) };
    }
  }
  if (!includeMeta) return latest;
  return {
    latest,
    ...(access.staleFileMeta ? { staleFileMeta: access.staleFileMeta } : {}),
  };
}

async function handleQueryCompletedTextTail(
  sessionId: string,
  limit = 50,
  options?: TimelineTextTailOptions,
): Promise<
  | { source: 'sqlite'; events: TimelineEvent[]; staleFileMeta?: { size: number; mtimeMs: number } }
  | { source: 'needs_writer' }
> {
  const access = await prepareReadAccess(sessionId);
  if (access.route === 'needs_writer') return { source: 'needs_writer' };
  if (access.route === 'empty') return { source: 'sqlite', events: [] };
  const boundedLimit = Math.max(1, Math.min(limit, 500));
  const database = ensureDb();
  const boundary = options?.through;
  const hiddenFilter = options?.visibleOnly ? 'AND +hidden = 0' : '';
  const throughCte = boundary
    ? `WITH boundary AS (
         SELECT COALESCE(MAX(append_ordinal), -1) AS max_ordinal
         FROM timeline_projection_events
         WHERE session_id = ? AND ts = ? AND epoch = ? AND seq = ?
       )`
    : '';
  const throughFilter = boundary ? 'AND +append_ordinal <= (SELECT max_ordinal FROM boundary)' : '';
  const branchParams = (type: string): Array<string | number> => [sessionId, type, boundedLimit];
  const allParams: Array<string | number> = [];
  if (boundary) allParams.push(sessionId, boundary.ts, boundary.epoch, boundary.seq);
  allParams.push(...branchParams('user.message'), ...branchParams('assistant.text'), boundedLimit);
  const rows = database.prepare(`
    ${throughCte}
    SELECT * FROM (
      SELECT * FROM (
        SELECT *
        FROM timeline_projection_events
        WHERE session_id = ?
          AND type = ?
          ${hiddenFilter}
          ${throughFilter}
          AND text IS NOT NULL
          AND trim(text) <> ''
        ORDER BY ts DESC, append_ordinal DESC
        LIMIT ?
      )
      UNION ALL
      SELECT * FROM (
        SELECT *
        FROM timeline_projection_events
        WHERE session_id = ?
          AND type = ?
          ${hiddenFilter}
          AND +streaming = 0
          ${throughFilter}
          AND text IS NOT NULL
          AND trim(text) <> ''
        ORDER BY ts DESC, append_ordinal DESC
        LIMIT ?
      )
    )
    ORDER BY ts DESC, append_ordinal DESC
    LIMIT ?
  `).all(...allParams) as Array<Record<string, unknown>>;
  return {
    source: 'sqlite',
    events: rows.reverse().map(rowToEvent),
    ...(access.staleFileMeta ? { staleFileMeta: access.staleFileMeta } : {}),
  };
}

async function handleQueryByTypes(
  sessionId: string,
  types: TimelineEventType[],
  afterTs?: number,
  afterSeq?: number,
  epoch?: number,
  beforeTs?: number,
  limit = 500,
): Promise<
  | { source: 'sqlite'; events: TimelineEvent[]; staleFileMeta?: { size: number; mtimeMs: number } }
  | { source: 'needs_writer' }
> {
  const access = await prepareReadAccess(sessionId);
  if (access.route === 'needs_writer') return { source: 'needs_writer' };
  if (access.route === 'empty') return { source: 'sqlite', events: [] };
  const uniqueTypes = Array.from(new Set(types));
  if (uniqueTypes.length === 0) {
    return {
      source: 'sqlite',
      events: [],
      ...(access.staleFileMeta ? { staleFileMeta: access.staleFileMeta } : {}),
    };
  }
  const boundedLimit = Math.max(1, Math.min(limit, 10_000));
  const database = ensureDb();
  let rows: Array<Record<string, unknown>>;
  if (uniqueTypes.length === 1) {
    const { sql, params } = buildRangeSql(
      'SELECT * FROM timeline_projection_events WHERE session_id = ? AND type = ?',
      afterTs,
      afterSeq,
      epoch,
      beforeTs,
    );
    rows = database.prepare(`${sql} ORDER BY ts DESC, append_ordinal DESC LIMIT ?`)
      .all(...([sessionId, uniqueTypes[0], ...params, boundedLimit] as any[])) as Array<Record<string, unknown>>;
  } else if (uniqueTypes.length <= QUERY_BY_TYPES_UNION_LIMIT) {
    const { sql: branchSql, params: branchParams } = buildRangeSql(
      'SELECT * FROM timeline_projection_events WHERE session_id = ? AND type = ?',
      afterTs,
      afterSeq,
      epoch,
      beforeTs,
    );
    const branches = uniqueTypes
      .map(() => `SELECT * FROM (${branchSql} ORDER BY ts DESC, append_ordinal DESC LIMIT ?)`)
      .join(' UNION ALL ');
    const allParams: unknown[] = [];
    for (const type of uniqueTypes) {
      allParams.push(sessionId, type, ...branchParams, boundedLimit);
    }
    allParams.push(boundedLimit);
    rows = database.prepare(`SELECT * FROM (${branches}) ORDER BY ts DESC, append_ordinal DESC LIMIT ?`)
      .all(...(allParams as any[])) as Array<Record<string, unknown>>;
  } else {
    const placeholders = uniqueTypes.map(() => '?').join(', ');
    const { sql, params } = buildRangeSql(
      `SELECT * FROM timeline_projection_events WHERE session_id = ? AND type IN (${placeholders})`,
      afterTs,
      afterSeq,
      epoch,
      beforeTs,
    );
    rows = database.prepare(`${sql} ORDER BY ts DESC, append_ordinal DESC LIMIT ?`)
      .all(...([sessionId, ...uniqueTypes, ...params, boundedLimit] as any[])) as Array<Record<string, unknown>>;
  }
  return {
    source: 'sqlite',
    events: rows.reverse().map(rowToEvent),
    ...(access.staleFileMeta ? { staleFileMeta: access.staleFileMeta } : {}),
  };
}

async function handlePruneSessionToAuthoritative(sessionId: string, keepLast: number): Promise<boolean> {
  const database = ensureDb();
  const boundedKeep = Math.max(1, keepLast);
  const gen = bumpSessionMutationGeneration(sessionId);
  const cutoffRow = database.prepare(`
    SELECT append_ordinal
    FROM timeline_projection_events
    WHERE session_id = ?
    ORDER BY append_ordinal DESC
    LIMIT 1 OFFSET ?
  `).get(sessionId, boundedKeep - 1) as { append_ordinal: number | bigint } | undefined;
  let totalDeleted = 0;
  if (cutoffRow) {
    const minKeepOrdinal = Number(cutoffRow.append_ordinal);
    while (!retentionStopped && sessionMutationGenerations.get(sessionId) === gen) {
      let deletedInBatch = 0;
      let abortedByMutation = false;
      runInTransaction(() => {
        if (retentionStopped || sessionMutationGenerations.get(sessionId) !== gen) {
          abortedByMutation = true;
          return;
        }
        const result = database.prepare(`
          DELETE FROM timeline_projection_events
          WHERE rowid IN (
            SELECT rowid
            FROM timeline_projection_events
            WHERE session_id = ? AND append_ordinal < ?
            ORDER BY append_ordinal ASC
            LIMIT ?
          )
        `).run(sessionId, minKeepOrdinal, PRUNE_DELETE_BATCH_SIZE) as { changes?: number | bigint };
        deletedInBatch = Number(result.changes ?? 0);
      });
      if (abortedByMutation) return false;
      totalDeleted += deletedInBatch;
      if (deletedInBatch < PRUNE_DELETE_BATCH_SIZE) break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  let finalized = false;
  runInTransaction(() => {
    if (retentionStopped || sessionMutationGenerations.get(sessionId) !== gen) {
      return;
    }
    finalized = true;
    const meta = readSessionMeta(sessionId);
    if (meta) {
      const fileMeta = currentFileMeta(sessionId);
      const latestRow = database.prepare(`
        SELECT append_ordinal
        FROM timeline_projection_events
        WHERE session_id = ?
        ORDER BY append_ordinal DESC
        LIMIT 1
      `).get(sessionId) as Record<string, unknown> | undefined;
      upsertSessionMeta(sessionId, {
        lastProjectedAppendOrdinal: Math.max(meta.lastProjectedAppendOrdinal, latestRow ? Number(latestRow.append_ordinal) : 0),
        sourceFileSizeBytes: fileMeta.size,
        sourceFileMtimeMs: fileMeta.mtimeMs,
        status: fileMeta.exists ? 'ready' : 'missing',
        lastRebuiltAt: meta.lastRebuiltAt,
      });
    }
  });
  if (!finalized) {
    return false;
  }
  if (totalDeleted > 0) {
    writesSinceCheckpoint += 1;
    const vac = maybeIncrementalVacuum(database);
    if (vac.needsMaintenance || estimateWalFrames(database) > SMALL_WAL_CHECKPOINT_MAX_FRAMES) {
      scheduleDeferredMaintenanceFromForeground();
    }
  }
  return true;
}

async function handleDeleteSession(sessionId: string): Promise<boolean> {
  const database = ensureDb();
  deletedSessions.add(sessionId);
  deleteSessionRows(sessionId);
  writesSinceCheckpoint += 1;
  const vac = maybeIncrementalVacuum(database);
  if (vac.needsMaintenance || estimateWalFrames(database) > SMALL_WAL_CHECKPOINT_MAX_FRAMES) {
    scheduleDeferredMaintenanceFromForeground();
  }
  return true;
}

async function handleCheckpointIfNeeded(): Promise<boolean> {
  const database = ensureDb();
  const walFrames = estimateWalFrames(database);
  if (writesSinceCheckpoint <= 0 && walFrames <= 0) {
    return true;
  }
  writesSinceCheckpoint = 0;
  if (walFrames <= SMALL_WAL_CHECKPOINT_MAX_FRAMES) {
    const res = runNonBlockingCheckpoint(database);
    if (res.completed) return true;
  }
  const ckpt = await runLargeWalCheckpoint();
  if (ckpt.busy) {
    scheduleDeferredMaintenanceFromForeground();
  }
  return true;
}

/** Config changes are observed via directory notifications (atomic rename), not polling. */
function readRetentionConfig(): { days: number; enabledAt: number } | null {
  if (!retention) return null;
  try {
    const raw = JSON.parse(readFileSync(retention.configPath, 'utf8'));
    if (raw.keepDays === null) return null;
    if (!Number.isSafeInteger(raw.keepDays) || raw.keepDays < 1 || raw.keepDays > retention.maxDays
      || !Number.isSafeInteger(raw.enabledAt) || raw.enabledAt < 0 || raw.enabledAt > 8.64e15 - retention.dayMs) {
      throw new Error('Invalid history retention config; SQLite cleanup suspended');
    }
    return { days: raw.keepDays, enabledAt: raw.enabledAt };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** Retention never holds up the writer for the normal 5s lock timeout. */
function retentionWrite<T>(work: () => T): T {
  if (retentionStopped) {
    throw new Error('Timeline projection worker is stopped');
  }
  const database = ensureDb();
  database.exec(`PRAGMA busy_timeout = ${INCREMENTAL_VACUUM_BUSY_TIMEOUT_MS}`);
  try { return work(); } finally { database.exec(`PRAGMA busy_timeout = ${WORKER_BUSY_TIMEOUT_MS}`); }
}

function retentionState(): Record<string, unknown> {
  if (retentionStopped) return {};
  return (ensureDb().prepare('SELECT * FROM timeline_retention WHERE id = 1').get() as Record<string, unknown> | undefined) ?? {};
}

function prepareRetentionSchedule(enabledAt: number): Record<string, unknown> {
  const state = retentionState();
  if (retentionStopped) return state;
  if (state.enabled_at !== enabledAt || state.next_run === null) {
    retentionWrite(() => ensureDb().prepare('UPDATE timeline_retention SET enabled_at = ?, next_run = ?, retry_after = 0 WHERE id = 1')
      .run(enabledAt, nextHistoryCleanupAt(enabledAt)));
  }
  return retentionState();
}

async function runRetention(now = Date.now()): Promise<Record<string, unknown>> {
  if (!retention || retentionRunning || retentionStopped) return { skipped: true };
  if (!Number.isSafeInteger(now) || now < 0 || now > 8.64e15 - retention.dayMs) throw new Error('Invalid retention clock');
  retentionRunning = true;
  const currentPromise = runRetentionWork(now);
  activeRetentionPromise = currentPromise;
  try {
    return await currentPromise;
  } finally {
    if (activeRetentionPromise === currentPromise) {
      activeRetentionPromise = null;
    }
  }
}

async function runRetentionWork(now: number): Promise<Record<string, unknown>> {
  const activeRetention = retention;
  if (!activeRetention) return { skipped: true };
  let lastKnownState: Record<string, unknown> = {};
  try {
    const config = readRetentionConfig();
    if (!config) return { skipped: true };
    const { days, enabledAt } = config;
    const database = ensureDb();
    const state = prepareRetentionSchedule(enabledAt);
    lastKnownState = state;
    if (now < Number(state.next_run) || now < Math.max(Number(state.retry_after), retentionRetryAfter)) return { ...state, skipped: true };
    const cutoff = Math.max(retentionCutoff ?? 0, now - days * activeRetention.dayMs);
    // Fence imports before deletion, including a partially completed run. The
    // tombstone is monotonic: increasing days/off cannot resurrect purged ranges.
    retentionWrite(() => database.prepare('UPDATE timeline_retention SET cutoff = ? WHERE id = 1').run(cutoff));
    retentionCutoff = cutoff;
    const stillCurrent = (): boolean => {
      const current = readRetentionConfig();
      return !retentionStopped && current?.days === days && current.enabledAt === enabledAt;
    };
    let afterSession: string | null = null;
    while (stillCurrent()) {
      const session = (afterSession === null
        ? database.prepare('SELECT session_id FROM timeline_projection_sessions ORDER BY session_id LIMIT 1').get()
        : database.prepare('SELECT session_id FROM timeline_projection_sessions WHERE session_id > ? ORDER BY session_id LIMIT 1').get(afterSession)) as { session_id: string } | undefined;
      if (!session) break;
      let changed: number;
      do {
        if (!stillCurrent()) return { ...lastKnownState, interrupted: true };
        changed = 0;
        // Short synchronous transactions finish before yielding to queued
        // appends/reads/rebuilds. The existing session+ts index bounds each batch.
        retentionWrite(() => runInTransaction(() => {
          database.prepare(`INSERT OR IGNORE INTO timeline_projection_cursors(session_id, epoch, seq)
            SELECT session_id, epoch, seq FROM timeline_projection_events
            WHERE session_id = ? ORDER BY append_ordinal DESC LIMIT 1`).run(session.session_id);
          changed = Number(database.prepare(`DELETE FROM timeline_projection_events WHERE rowid IN (
            SELECT rowid FROM timeline_projection_events WHERE session_id = ?
              AND ts >= 0 AND ts < ? AND ts <= 8640000000000000
              AND typeof(ts) IN ('integer', 'real') AND ts = CAST(ts AS INTEGER)
            ORDER BY ts LIMIT ?
          )`).run(session.session_id, cutoff, activeRetention.batchSize).changes);
          database.prepare('UPDATE timeline_retention SET batches = batches + 1, deleted = deleted + ? WHERE id = 1').run(changed);
        }));
        await new Promise<void>((resolve) => setImmediate(resolve));
      } while (changed === activeRetention.batchSize);
      afterSession = session.session_id;
    }
    if (!stillCurrent()) return { ...lastKnownState, interrupted: true };
    // Downtime catches up ONCE; next run returns to the next local 03:00.
    retentionWrite(() => database.prepare(`UPDATE timeline_retention SET last_success = ?, next_run = ?, retry_after = 0,
      runs = runs + 1, last_error = NULL WHERE id = 1`).run(now, nextHistoryCleanupAt(now)));
    let needsMaintenance = false;
    for (let step = 0; step < 32 && stillCurrent(); step += 1) {
      const vac = maybeIncrementalVacuum(database);
      if (vac.vacuumed) {
        writesSinceCheckpoint += 1;
      }
      if (vac.needsMaintenance) {
        needsMaintenance = true;
      }
      if (!vac.vacuumed || vac.freelistAfter < INCREMENTAL_VACUUM_MIN_FREELIST_PAGES || vac.freelistAfter >= vac.freelistBefore) {
        break;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (needsMaintenance || estimateWalFrames(database) > SMALL_WAL_CHECKPOINT_MAX_FRAMES) {
      scheduleDeferredMaintenanceFromForeground();
    }
    return retentionState();
  } catch (err) {
    if (retentionStopped) {
      return { ...lastKnownState, interrupted: true };
    }
    retentionRetryAfter = now + activeRetention.retryMs;
    try {
      if (!retentionStopped && db) {
        retentionWrite(() => ensureDb().prepare('UPDATE timeline_retention SET retry_after = ?, last_error = ? WHERE id = 1')
          .run(now + activeRetention.retryMs, err instanceof Error ? err.message : String(err)));
      }
    } catch { /* a locked/unavailable database may prevent even the progress write */ }
    throw err;
  } finally {
    retentionRunning = false;
  }
}

function scheduleRetention(): void {
  if (!retention || retentionStopped || retentionRunning) return;
  clearTimeout(retentionTimer);
  try {
    const config = readRetentionConfig();
    if (!config) return; // Off means no cleanup timer and no new SQLite work.
    const state = prepareRetentionSchedule(config.enabledAt);
    const due = Math.max(Number(state.next_run), Number(state.retry_after), retentionRetryAfter);
    // Timer cap also tolerates a system-clock rollback. Recheck the wall clock
    // on wake, never run a future slot early.
    const delay = Math.min(2_147_483_647, Math.max(1, due - Date.now()));
    retentionTimer = setTimeout(() => {
      void runRetention().then(scheduleRetention, (err) => {
        console.warn('SQLite history retention failed; will retry:', err instanceof Error ? err.message : String(err));
        if (retentionStopped) return;
        clearTimeout(retentionTimer);
        retentionTimer = setTimeout(scheduleRetention, retention.retryMs);
        retentionTimer.unref();
      });
    }, delay);
    retentionTimer.unref();
  } catch (err) {
    console.warn('SQLite history retention schedule failed; will retry:', err instanceof Error ? err.message : String(err));
    if (retentionStopped) return;
    retentionTimer = setTimeout(scheduleRetention, retention.retryMs);
    retentionTimer.unref();
  }
}

async function handleShutdown(): Promise<true> {
  retentionStopped = true;
  if (retentionTimer) {
    clearTimeout(retentionTimer);
    retentionTimer = undefined;
  }
  if (deferredMaintenanceTimer) {
    clearTimeout(deferredMaintenanceTimer);
    deferredMaintenanceTimer = undefined;
  }
  deferredMaintenanceAttempts = 0;
  retentionWatchHandle?.stop();
  retentionWatchHandle = undefined;

  // 1. 保留大 WAL 子 worker 句柄直到 exit，先发终止或等待明确 exit
  const maintenanceWorker = activeMaintenanceWorker;
  const exitPromise = activeMaintenanceWorkerExitPromise;
  if (maintenanceWorker) {
    try {
      await maintenanceWorker.terminate();
    } catch {
      // ignore
    }
  }
  if (exitPromise) {
    try {
      await exitPromise;
    } catch {
      // ignore
    }
  }
  activeMaintenanceWorker = null;
  activeMaintenanceWorkerExitPromise = null;

  // 2. 再等待运行中的维护收尾与 retention 收尾
  const inFlightMaintenance = activeDeferredMaintenancePromise;
  if (inFlightMaintenance) {
    try {
      await inFlightMaintenance;
    } catch {
      // ignore
    }
  }
  const inFlightRetention = activeRetentionPromise;
  if (inFlightRetention) {
    try {
      await inFlightRetention;
    } catch {
      // ignore
    }
  }

  // 3. 最后关闭 SQLite 和端口
  if (db) {
    try {
      db.close();
    } catch {
      // ignore
    }
    db = null;
  }
  parentPort?.close();
  return true;
}

async function handleRequest(message: WorkerRequest): Promise<unknown> {
  if (
    isReadOnlyWorker
    && message.type !== 'queryHistory'
    && message.type !== 'queryLatest'
    && message.type !== 'queryCompletedTextTail'
    && message.type !== 'queryByTypes'
    && message.type !== 'shutdown'
  ) {
    throw new Error(`Timeline projection read worker cannot handle ${message.type}`);
  }
  switch (message.type) {
    case 'recordAppendedEvent':
      return handleRecordAppendedEvent(message.payload.event);
    case 'queryHistory':
      return handleQueryHistory(message.payload.sessionId, message.payload.afterTs, message.payload.afterSeq, message.payload.epoch, message.payload.beforeTs, message.payload.limit);
    case 'queryLatest':
      return handleQueryLatest(message.payload.sessionId, Boolean(message.payload.includeMeta));
    case 'hasEventId':
      return handleHasEventId(message.payload.sessionId, message.payload.eventId);
    case 'queryCompletedTextTail':
      return handleQueryCompletedTextTail(message.payload.sessionId, message.payload.limit, message.payload.options);
    case 'queryByTypes':
      return handleQueryByTypes(message.payload.sessionId, message.payload.types, message.payload.afterTs, message.payload.afterSeq, message.payload.epoch, message.payload.beforeTs, message.payload.limit);
    case 'syncIfStale':
      return handleSyncIfStale(message.payload.sessionId, message.payload.expectedSize, message.payload.expectedMtimeMs);
    case 'rebuildSession': {
      deletedSessions.delete(message.payload.sessionId);
      const existing = rebuildPromises.get(message.payload.sessionId);
      if (existing) return existing;
      try {
        return rebuildSessionInternal(message.payload.sessionId);
      } catch (result) {
        if (result instanceof Promise) return result;
        throw result;
      }
    }
    case 'pruneSessionToAuthoritative':
      return handlePruneSessionToAuthoritative(message.payload.sessionId, message.payload.keepLast);
    case 'deleteSession':
      return handleDeleteSession(message.payload.sessionId);
    case 'checkpointIfNeeded':
      return handleCheckpointIfNeeded();
    case 'retentionTick':
      return runRetention(message.payload.now);
    case 'shutdown':
      return handleShutdown();
  }
}

if (!parentPort) {
  throw new Error('timeline-projection-worker requires parentPort');
}

parentPort.on('message', async (message: WorkerRequest) => {
  try {
    const result = await handleRequest(message);
    const response: ProjectionWorkerResponse = { id: message.id, type: message.type, ok: true, result } as ProjectionWorkerResponse;
    parentPort?.postMessage(response);
  } catch (err) {
    const response: ProjectionWorkerResponse = {
      id: message.id,
      type: message.type,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    parentPort?.postMessage(response);
  }
});

// Watch the directory, not the inode: CLI settings are atomically renamed.
// No cron, poll loop, per-event expiry scan, or separate writer process.
retentionWatchHandle = !isReadOnlyWorker && retention
  ? startRetentionSettingsWatcher({
      configPath: retention.configPath,
      retryMs: retention.retryMs,
      onSchedule: scheduleRetention,
      isStopped: () => retentionStopped,
    })
  : undefined;
