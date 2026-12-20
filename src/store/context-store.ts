import { resolveImcodesHome } from '../util/windows-daemon-lock.js';
import { dirname, join } from 'node:path';
import { mkdirSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type {
  ContextDirtyTarget,
  ContextFreshness,
  ContextJobRecord,
  ContextJobStatus,
  ContextJobTrigger,
  ContextJobType,
  ContextNamespace,
  ContextReplicationState,
  ContextTargetRef,
  ContextPendingEventView,
  ContextMemoryProjectView,
  LocalContextEvent,
  ProcessedContextProjection,
  ProcessedContextClass,
  ProcessedContextProjectionStatus,
  ContextScope,
} from '../../shared/context-types.js';
import { classifyTimestampFreshness } from '../../shared/context-freshness.js';
import { serializeContextNamespace, serializeContextTarget } from '../context/context-keys.js';
import { isMemoryNoiseSummary } from '../../shared/memory-noise-patterns.js';
import { computeFingerprint, normalizeSummaryForFingerprint } from '../../shared/memory-fingerprint.js';
import { memoryTextMatchesQuery } from '../../shared/memory-search-text.js';
import { countTokensFallback } from '../context/tokenizer.js';
import { warnOncePerHour } from '../util/rate-limited-warn.js';
import { incrementCounter } from '../util/metrics.js';
import { assertMemoryDaemonEnabled, isMemoryDaemonEnabled } from './memory-daemon-switch.js';
import { mergeSourceIds } from './source-id-merge.js';
import { computeProjectionContentHash, projectionSemanticContent } from '../../shared/memory-content-hash.js';
import {
  isMemoryScope,
  isOwnerPrivateMemoryScope,
  isSharedProjectionScope,
  type MemoryScope,
  canPromoteMemoryScope,
} from '../../shared/memory-scope.js';
import {
  contextNamespaceToBinding,
  createContextNamespaceBinding,
  LEGACY_DAEMON_LOCAL_USER_ID,
  parseNamespaceKey,
  type CanonicalNamespaceInput,
  type ContextNamespaceBinding,
} from '../../shared/memory-namespace.js';
// Re-export relocated runtime values so existing importers keep resolving them
// from `context-store.js`. Definitions now live in `shared/memory-namespace.ts`.
export { LEGACY_DAEMON_LOCAL_USER_ID, parseNamespaceKey } from '../../shared/memory-namespace.js';
import {
  assertValidObservationInput,
  isObservationClass,
  isObservationState,
  normalizeObservationText,
  normalizeObservationSourceIds,
  observationSearchHaystack,
  type ContextObservationInput,
  type ObservationClass,
  type ObservationState,
} from '../../shared/memory-observation.js';
import { isMemoryOrigin, requireExplicitMemoryOrigin, type MemoryOrigin } from '../../shared/memory-origin.js';
import { suppressSqliteExperimentalWarning } from '../util/suppress-sqlite-warning.js';
import {
  USAGE_ANALYTICS_SCHEMA_VERSION,
  USAGE_FACT_STATUSES,
  USAGE_SYNC_STATUSES,
  computeTotalTokens,
  createCanonicalUsagePayloadHash,
  normalizeCostUsdMicros,
  type UsageFact,
  type UsageFactStatus,
  type UsageMetadataCompleteness,
  type UsagePrivacySafeDiagnostics,
  type UsageSessionKind,
  type UsageSyncStatus,
} from '../../shared/usage-analytics.js';
import {
  CODEX_CREDIT_HISTORY_DEFAULT_LIMIT,
  CODEX_CREDIT_HISTORY_MAX_LIMIT,
  type CodexCreditSnapshot,
} from '../../shared/codex-credit-history.js';
import {
  RECENT_SUMMARY_LOCAL_MAX_AGE_MS,
  RECENT_SUMMARY_LOCAL_PROTECT_NEWEST,
} from '../../shared/memory-summary-policy.js';

const require = createRequire(import.meta.url);
suppressSqliteExperimentalWarning();
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
export type DatabaseSyncInstance = InstanceType<typeof DatabaseSync>;

function defaultDbPath(): string { return join(resolveImcodesHome(), 'shared-agent-context.sqlite'); }
const DEFAULT_LOCAL_PROCESSED_FRESH_MS = 6 * 60 * 60 * 1000;

let db: DatabaseSyncInstance | null = null;
let currentDbPath: string | null = null;
let stagedReconciledForPath: string | null = null;
let materializationRepairRanForPath: string | null = null;
let archiveBackfillTimer: ReturnType<typeof setTimeout> | null = null;
let archiveBackfillScheduledForPath: string | null = null;
// Panel requests can arrive in a burst (stats, records and projects in the
// same render, followed by a refresh). Keep a very short-lived per-filter
// snapshot so repeated reads do not rescan a large historical table while
// background maintenance is yielding. Writes naturally invalidate this via
// the database path reset; the sub-second TTL bounds staleness for callers
// that share a long-lived worker connection.
const PANEL_READ_CACHE_TTL_MS = 250;
const panelReadCache = new Map<string, { expiresAt: number; value: unknown }>();
const PROCESSED_NOISE_BACKFILL_CURSOR_KEY = 'processed_noise_backfill_rowid';
const PROCESSED_NOISE_CLASSIFIER_VERSION_KEY = 'processed_noise_classifier_version';
const PROCESSED_NOISE_CLASSIFIER_VERSION = '2';

function panelCacheKey(kind: string, filters: unknown): string {
  return `${kind}:${JSON.stringify(filters ?? {})}`;
}

function panelCacheGet<T>(kind: string, filters: unknown): T | undefined {
  const key = panelCacheKey(kind, filters);
  const entry = panelReadCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    panelReadCache.delete(key);
    return undefined;
  }
  return entry.value as T;
}

function panelCacheSet(kind: string, filters: unknown, value: unknown): void {
  if (panelReadCache.size >= 128) panelReadCache.clear();
  panelReadCache.set(panelCacheKey(kind, filters), { expiresAt: Date.now() + PANEL_READ_CACHE_TTL_MS, value });
}

function clearPanelReadCache(): void {
  panelReadCache.clear();
}
// Whether THIS module instance may schedule the archive-backfill timer. Default
// enabled so tests, the CLI, and the context-store worker run it. The daemon
// MAIN thread disables it once it spawns the context-store worker, so the
// backfill runs EXCLUSIVELY in the worker (the single long-lived owner) and the
// main-thread connection never schedules it.
// The scheduling flag now lives in a no-DB module (`archive-backfill-scheduling`)
// so the daemon main thread can toggle it WITHOUT importing this synchronous
// store (task 4.5 import guard). Imported here for the `ensureDb` check + reset,
// and re-exported for back-compat with existing importers (tests).
import {
  isArchiveBackfillSchedulingEnabled,
  resetArchiveBackfillSchedulingForTests,
} from './archive-backfill-scheduling.js';
import { assertNotRealImcodesPathInTests } from '../util/test-home-guard.js';
export { setArchiveBackfillSchedulingEnabled } from './archive-backfill-scheduling.js';

function getDbPath(): string {
  return process.env.IMCODES_CONTEXT_DB_PATH?.trim() || defaultDbPath();
}


export const CONTEXT_META_SENTINELS = [
  'migration_archive_backfilled',
  'migration_fingerprint_backfilled_at',
  'last_archive_sweep_at',
  'fts_backfilled',
  'fts_tokenizer',
  'migration_archive_backfill_cursor',
  'last_materialization_repair_at',
  'migration_namespace_observation_backfilled',
  'last_observation_repair_at',
  'migration_namespace_filter_columns_backfilled',
  'usage_authority_id',
  'memory_noise_purge_rowid',
  'staged_reconcile_rowid',
] as const;

export function tryAlter(database: DatabaseSyncInstance, sql: string): boolean {
  try {
    database.exec(sql);
    return true;
  } catch {
    return false;
  }
}

function isSqliteBusy(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /SQLITE_BUSY|database is locked/i.test(message);
}

function sleepSync(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, end - Date.now()));
}

function internalGetContextMeta(database: DatabaseSyncInstance, key: string): string | undefined {
  const row = database.prepare('SELECT value FROM context_meta WHERE key = ?').get(key) as { value: string } | undefined;
  return typeof row?.value === 'string' ? row.value : undefined;
}

function internalSetContextMeta(database: DatabaseSyncInstance, key: string, value: string, now = Date.now()): void {
  database.prepare(`
    INSERT INTO context_meta (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, value, now);
}

function getLocalProcessedFreshMs(): number {
  const raw = process.env.IMCODES_LOCAL_PROCESSED_FRESH_MS?.trim();
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_LOCAL_PROCESSED_FRESH_MS;
}

interface NamespaceFilterColumns {
  scope: string;
  enterpriseId: string | null;
  workspaceId: string | null;
  userId: string | null;
  projectId: string | null;
}

function nullableNamespacePart(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function namespaceFilterColumns(namespace: ContextNamespace): NamespaceFilterColumns {
  return {
    scope: namespace.scope,
    enterpriseId: nullableNamespacePart(namespace.enterpriseId),
    workspaceId: nullableNamespacePart(namespace.workspaceId),
    userId: nullableNamespacePart(namespace.userId),
    projectId: nullableNamespacePart(namespace.projectId),
  };
}

function namespaceFilterColumnValues(namespace: ContextNamespace): [string, string | null, string | null, string | null, string | null] {
  const columns = namespaceFilterColumns(namespace);
  return [columns.scope, columns.enterpriseId, columns.workspaceId, columns.userId, columns.projectId];
}

function appendNamespaceFilterSql(
  conditions: string[],
  params: (string | number)[],
  filters: Pick<ProcessedProjectionQuery, 'scope' | 'enterpriseId' | 'workspaceId' | 'userId' | 'projectId' | 'includeLegacyPersonalOwner'>,
): void {
  if (hasFilterValue(filters.scope)) {
    conditions.push('scope = ?');
    params.push(filters.scope);
  }
  if (hasFilterValue(filters.enterpriseId)) {
    conditions.push('enterprise_id = ?');
    params.push(filters.enterpriseId);
  }
  if (hasFilterValue(filters.workspaceId)) {
    conditions.push('workspace_id = ?');
    params.push(filters.workspaceId);
  }
  if (hasFilterValue(filters.userId)) {
    if (filters.includeLegacyPersonalOwner && (!hasFilterValue(filters.scope) || filters.scope === 'personal')) {
      conditions.push("(user_id = ? OR user_id IS NULL OR TRIM(user_id) = '' OR user_id = ?)");
      params.push(filters.userId, LEGACY_DAEMON_LOCAL_USER_ID);
    } else {
      conditions.push('user_id = ?');
      params.push(filters.userId);
    }
  } else if (filters.userId !== undefined) {
    conditions.push("user_id = '__imcodes_empty_user_filter_never_matches__'");
  }
  if (hasFilterValue(filters.projectId)) {
    conditions.push('project_id = ?');
    params.push(filters.projectId);
  } else if (filters.projectId !== undefined) {
    conditions.push("project_id = '__imcodes_empty_project_filter_never_matches__'");
  }
}

/**
 * Legacy databases gained `is_noise` with a NOT NULL DEFAULT 0, so a row that
 * has not yet passed the resumable semantic backfill is indistinguishable from
 * a confirmed non-noise row at the SQL level. Until the cursor reaches the end
 * of the table, fence panel reads to the portion that has actually been
 * classified. This prevents request-failure/noise rows from becoming visible
 * (or inflating aggregates) during the backfill window. New databases mark the
 * fence complete while empty; new writes compute `is_noise` synchronously and
 * are therefore immediately visible. The fence is shared by all panel query
 * paths so a future aggregate cannot accidentally bypass it.
 */
const isNoiseNullableCache = new WeakMap<DatabaseSyncInstance, boolean>();

function isProcessedNoiseNullable(database: DatabaseSyncInstance): boolean {
  const cached = isNoiseNullableCache.get(database);
  if (cached !== undefined) return cached;
  const columns = database.prepare('PRAGMA table_info(context_processed_local)').all() as Array<{ name: string; notnull: number }>;
  const col = columns.find((c) => c.name === 'is_noise');
  const nullable = col ? Number(col.notnull) === 0 : false;
  isNoiseNullableCache.set(database, nullable);
  return nullable;
}

function* iterateOrderedMerged<T extends { updated_at: unknown }>(
  iterA: IterableIterator<T>,
  iterB: IterableIterator<T>,
): IterableIterator<T> {
  let stepA = iterA.next();
  let stepB = iterB.next();
  try {
    while (!stepA.done && !stepB.done) {
      if (Number(stepA.value.updated_at) >= Number(stepB.value.updated_at)) {
        yield stepA.value;
        stepA = iterA.next();
      } else {
        yield stepB.value;
        stepB = iterB.next();
      }
    }
    while (!stepA.done) {
      yield stepA.value;
      stepA = iterA.next();
    }
    while (!stepB.done) {
      yield stepB.value;
      stepB = iterB.next();
    }
  } finally {
    iterA.return?.();
    iterB.return?.();
  }
}

function iterateProcessedNonNoiseOrdered<T extends { updated_at: unknown }>(
  database: DatabaseSyncInstance,
  selectColumns: string,
  baseClauses: readonly string[],
  params: readonly (string | number)[],
): IterableIterator<T> {
  const makeIter = (noiseClause: string): IterableIterator<T> => {
    const where = [...baseClauses, noiseClause].join(' AND ');
    return database.prepare(
      `SELECT ${selectColumns} FROM context_processed_local WHERE ${where} ORDER BY updated_at DESC`,
    ).iterate(...params) as IterableIterator<T>;
  };
  if (!isProcessedNoiseNullable(database)) {
    return makeIter('is_noise = 0');
  }
  return iterateOrderedMerged(makeIter('is_noise = 0'), makeIter('is_noise IS NULL'));
}

function appendProcessedNoiseVisibilitySql(
  database: DatabaseSyncInstance,
  conditions: string[],
  params: (string | number)[],
): void {
  if (!isProcessedNoiseNullable(database)) {
    conditions.push('is_noise = 0');
  } else if (typeof database.function === 'function') {
    conditions.push('(is_noise = 0 OR (is_noise IS NULL AND imcodes_is_noise_summary(summary) = 0))');
  } else {
    conditions.push('is_noise = 0');
  }
  if (internalGetContextMeta(database, 'processed_noise_backfill_complete') === '1') return;
  const cursor = Number(internalGetContextMeta(database, PROCESSED_NOISE_BACKFILL_CURSOR_KEY) ?? 0) || 0;
  conditions.push('rowid <= ?');
  params.push(cursor);
}

/** Keep the SQL candidate set bounded without requiring the whole query to be
 * contiguous.  The final token-aware matcher still decides exact/trigram
 * semantics; SQL only needs to admit rows containing at least one token. */
function appendTextSearchSql(
  conditions: string[],
  params: (string | number)[],
  normalizedQuery: string,
): void {
  const tokens = normalizedQuery.split(/\s+/).map((token) => token.trim()).filter(Boolean).slice(0, 16);
  if (tokens.length === 0) return;
  conditions.push(`(${tokens.map(() => '(summary LIKE ? OR content_json LIKE ?)').join(' OR ')})`);
  for (const token of tokens) {
    const pattern = `%${token}%`;
    params.push(pattern, pattern);
  }
}

function hasFilterValue(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isLegacyPersonalOwner(userId: string | undefined): boolean {
  return !userId?.trim() || userId === LEGACY_DAEMON_LOCAL_USER_ID;
}

function namespaceMatchesFilters(
  namespace: ContextNamespace,
  filters: Pick<ProcessedProjectionQuery, 'scope' | 'enterpriseId' | 'workspaceId' | 'userId' | 'projectId' | 'includeLegacyPersonalOwner'>,
): boolean {
  if (hasFilterValue(filters.scope) && namespace.scope !== filters.scope) return false;
  if (hasFilterValue(filters.enterpriseId) && namespace.enterpriseId !== filters.enterpriseId) return false;
  if (hasFilterValue(filters.workspaceId) && namespace.workspaceId !== filters.workspaceId) return false;
  if (filters.userId !== undefined) {
    if (!hasFilterValue(filters.userId)) return false;
    if (namespace.userId !== filters.userId) {
      if (!(filters.includeLegacyPersonalOwner && namespace.scope === 'personal' && isLegacyPersonalOwner(namespace.userId))) {
        return false;
      }
    }
  }
  if (filters.projectId !== undefined) {
    if (!hasFilterValue(filters.projectId)) return false;
    if (namespace.projectId !== filters.projectId) return false;
  }
  return true;
}

function backfillNamespaceFilterColumnsForTable(
  database: DatabaseSyncInstance,
  table: 'context_staged_events' | 'context_dirty_targets' | 'context_jobs' | 'context_processed_local',
  idColumn: 'id' | 'target_key',
  limit = 256,
): number {
  const cursorKey = `namespace_filter_cursor_${table}`;
  const cursor = Number(internalGetContextMeta(database, cursorKey) ?? 0) || 0;
  const maxRow = database.prepare(`SELECT COALESCE(MAX(rowid), 0) AS max_rowid FROM ${table}`).get() as { max_rowid?: number } | undefined;
  const maxRowid = Number(maxRow?.max_rowid ?? 0) || 0;
  if (maxRowid <= cursor) return 0;
  const rows = database.prepare(`
    SELECT rowid, ${idColumn} AS row_id, namespace_key
    FROM ${table}
    WHERE rowid > ? AND (scope IS NULL OR scope = '')
    ORDER BY rowid ASC LIMIT ?
  `).all(cursor, limit) as Array<{ rowid: number; row_id: string; namespace_key: string }>;
  if (rows.length === 0) {
    // Advance cursor past already-populated rows so future ticks (especially on
    // context_jobs which has no leading scope index) never rescan history.
    internalSetContextMeta(database, cursorKey, String(maxRowid));
    return 0;
  }
  const update = database.prepare(`
    UPDATE ${table}
    SET scope = ?,
        enterprise_id = ?,
        workspace_id = ?,
        user_id = ?,
        project_id = ?
    WHERE ${idColumn} = ?
  `);
  let updated = 0;
  for (const row of rows) {
    const values = namespaceFilterColumnValues(parseNamespaceKey(String(row.namespace_key)));
    const result = update.run(...values, String(row.row_id)) as { changes?: number };
    updated += result.changes ?? 0;
  }
  internalSetContextMeta(database, cursorKey, String(rows[rows.length - 1]!.rowid));
  return updated;
}

function backfillNamespaceFilterColumnsForDb(database: DatabaseSyncInstance, limit = 256): void {
  try {
    database.exec('BEGIN');
    const updated =
      backfillNamespaceFilterColumnsForTable(database, 'context_staged_events', 'id', limit) +
      backfillNamespaceFilterColumnsForTable(database, 'context_dirty_targets', 'target_key', limit) +
      backfillNamespaceFilterColumnsForTable(database, 'context_jobs', 'id', limit) +
      backfillNamespaceFilterColumnsForTable(database, 'context_processed_local', 'id', limit);
    if (updated > 0) {
      internalSetContextMeta(database, 'migration_namespace_filter_columns_backfilled', String(Date.now()));
    }
    database.exec('COMMIT');
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch { /* ignore */ }
    incrementCounter('mem.startup.silent_failure', { source: 'namespace-filter-column-backfill' });
    warnOncePerHour('mem.startup.silent_failure.namespace-filter-column-backfill', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Advance normalized namespace columns without making startup proportional to
 * the historical row count. */
export function backfillNamespaceFilterColumnsBatch(limit = 256): void {
  backfillNamespaceFilterColumnsForDb(ensureDb(), Math.max(1, Math.min(1000, Math.floor(limit))));
}

function initializeProcessedNoiseBackfillState(database: DatabaseSyncInstance): void {
  if (internalGetContextMeta(database, PROCESSED_NOISE_CLASSIFIER_VERSION_KEY) === PROCESSED_NOISE_CLASSIFIER_VERSION) return;
  // Older stores classified only request failures. Reuse the bounded cursor
  // pass and visibility fence to reclassify their rows with the new patterns.
  const row = database.prepare('SELECT 1 AS present FROM context_processed_local LIMIT 1').get();
  internalSetContextMeta(database, PROCESSED_NOISE_BACKFILL_CURSOR_KEY, '0');
  internalSetContextMeta(database, 'processed_noise_backfill_complete', row ? '0' : '1');
  internalSetContextMeta(database, PROCESSED_NOISE_CLASSIFIER_VERSION_KEY, PROCESSED_NOISE_CLASSIFIER_VERSION);
}

function ensureDb(): DatabaseSyncInstance {
  const dbPath = getDbPath();
  if (db && currentDbPath === dbPath) return db;
  assertNotRealImcodesPathInTests(dbPath, 'shared-agent-context.sqlite');
  mkdirSync(dirname(dbPath), { recursive: true });
  db = new DatabaseSync(dbPath);
  currentDbPath = dbPath;
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA wal_autocheckpoint = 1000;
    CREATE TABLE IF NOT EXISTS context_staged_events (
      id TEXT PRIMARY KEY,
      namespace_key TEXT NOT NULL,
      scope TEXT,
      enterprise_id TEXT,
      workspace_id TEXT,
      user_id TEXT,
      project_id TEXT,
      target_key TEXT NOT NULL,
      target_kind TEXT NOT NULL,
      session_name TEXT,
      event_type TEXT NOT NULL,
      content TEXT,
      metadata_json TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_context_staged_events_target_created
      ON context_staged_events(target_key, created_at);

    CREATE TABLE IF NOT EXISTS context_dirty_targets (
      target_key TEXT PRIMARY KEY,
      namespace_key TEXT NOT NULL,
      scope TEXT,
      enterprise_id TEXT,
      workspace_id TEXT,
      user_id TEXT,
      project_id TEXT,
      target_kind TEXT NOT NULL,
      session_name TEXT,
      event_count INTEGER NOT NULL,
      oldest_event_at INTEGER NOT NULL,
      newest_event_at INTEGER NOT NULL,
      last_trigger TEXT,
      pending_job_id TEXT
    );

    CREATE TABLE IF NOT EXISTS context_jobs (
      id TEXT PRIMARY KEY,
      namespace_key TEXT NOT NULL,
      scope TEXT,
      enterprise_id TEXT,
      workspace_id TEXT,
      user_id TEXT,
      project_id TEXT,
      target_key TEXT NOT NULL,
      target_kind TEXT NOT NULL,
      session_name TEXT,
      job_type TEXT NOT NULL,
      trigger TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      attempt_count INTEGER NOT NULL,
      error TEXT,
      claim_owner TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_context_jobs_target_status
      ON context_jobs(target_key, status, created_at);

    CREATE TABLE IF NOT EXISTS context_processed_local (
      id TEXT PRIMARY KEY,
      namespace_key TEXT NOT NULL,
      scope TEXT,
      enterprise_id TEXT,
      workspace_id TEXT,
      user_id TEXT,
      project_id TEXT,
      class TEXT NOT NULL,
      source_event_ids_json TEXT NOT NULL,
      summary TEXT NOT NULL,
      content_json TEXT NOT NULL,
      content_hash TEXT,
      origin TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      summary_fingerprint TEXT,
      hit_count INTEGER NOT NULL DEFAULT 0,
      last_used_at INTEGER,
      status TEXT NOT NULL DEFAULT 'active',
      -- Computed once from the summary at write time.  Panel aggregates can
      -- exclude legacy/noise rows in SQL without reparsing every summary.
      is_noise INTEGER NOT NULL DEFAULT 0,
      -- Normalized feature-extraction embedding of the summary, encoded as
      -- little-endian Float32 bytes. NULL when the model was unavailable at
      -- write time; recall lazy-fills these on first read.
      embedding BLOB,
      -- Source text used to compute the embedding — comparing against this
      -- tells us whether the stored blob is still current when the summary
      -- gets edited.
      embedding_source TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_context_processed_local_namespace
      ON context_processed_local(namespace_key, class, updated_at DESC);

    CREATE TABLE IF NOT EXISTS context_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS context_event_archive (
      id TEXT PRIMARY KEY,
      namespace_key TEXT NOT NULL,
      target_key TEXT NOT NULL,
      event_type TEXT NOT NULL,
      content TEXT NOT NULL,
      metadata_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      archived_at INTEGER NOT NULL,
      token_count INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_archive_target_created
      ON context_event_archive(target_key, created_at);
    CREATE INDEX IF NOT EXISTS idx_archive_archived_at
      ON context_event_archive(archived_at);

    CREATE TABLE IF NOT EXISTS context_projection_sources (
      projection_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      PRIMARY KEY (projection_id, event_id)
    );
    CREATE INDEX IF NOT EXISTS idx_cps_event ON context_projection_sources(event_id);

    CREATE TABLE IF NOT EXISTS context_pinned_notes (
      id TEXT PRIMARY KEY,
      namespace_key TEXT NOT NULL,
      content TEXT NOT NULL,
      origin TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pinned_namespace ON context_pinned_notes(namespace_key);

    -- ref → id map for the compact memory handles injected into agent context.
    -- Durable so a handle still resolves after a daemon restart. Replaces a
    -- whole-file JSON rewrite per registration whose failures were swallowed —
    -- a full disk silently stopped persisting handles entirely.
    CREATE TABLE IF NOT EXISTS memory_short_refs (
      ref TEXT NOT NULL,
      kind TEXT NOT NULL,
      id TEXT NOT NULL,
      namespace_key TEXT NOT NULL DEFAULT '',
      namespace_json TEXT,
      last_seen_at INTEGER NOT NULL,
      PRIMARY KEY (ref, kind, id, namespace_key)
    );
    CREATE INDEX IF NOT EXISTS idx_memory_short_refs_seen ON memory_short_refs(last_seen_at);

    CREATE TABLE IF NOT EXISTS context_replication_state (
      namespace_key TEXT PRIMARY KEY,
      pending_projection_ids_json TEXT NOT NULL,
      last_replicated_at INTEGER,
      last_error TEXT
    );

    -- Persisted rolling-window bucket IDs for recent_summary rows, scoped by
    -- (source_server_id, target_key, bucket_index) so two daemons sharing a
    -- project/sessionName never collide on a deterministic hash ID.
    CREATE TABLE IF NOT EXISTS context_summary_buckets (
      source_server_id TEXT NOT NULL,
      target_key TEXT NOT NULL,
      bucket_index INTEGER NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0,
      projection_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (source_server_id, target_key, bucket_index)
    );
    CREATE INDEX IF NOT EXISTS idx_context_summary_buckets_projection_id
      ON context_summary_buckets(projection_id);
    CREATE INDEX IF NOT EXISTS idx_context_summary_buckets_updated_at
      ON context_summary_buckets(updated_at);

    CREATE TABLE IF NOT EXISTS context_namespaces (
      id TEXT PRIMARY KEY,
      tenant_id TEXT,
      local_tenant TEXT NOT NULL,
      scope TEXT NOT NULL,
      user_id TEXT,
      root_session_id TEXT,
      session_tree_id TEXT,
      session_id TEXT,
      workspace_id TEXT,
      project_id TEXT,
      org_id TEXT,
      key TEXT NOT NULL,
      visibility TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      CHECK (scope IN ('user_private', 'personal', 'project_shared', 'workspace_shared', 'org_shared'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_context_namespaces_tenant_scope_key
      ON context_namespaces(local_tenant, scope, key);
    CREATE INDEX IF NOT EXISTS idx_context_namespaces_lookup
      ON context_namespaces(local_tenant, scope, user_id, project_id, workspace_id, org_id);
    CREATE INDEX IF NOT EXISTS idx_context_namespaces_session_tree
      ON context_namespaces(root_session_id, session_tree_id, session_id);

    CREATE TABLE IF NOT EXISTS context_observations (
      id TEXT PRIMARY KEY,
      namespace_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      class TEXT NOT NULL,
      origin TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      content_json TEXT NOT NULL,
      text_hash TEXT NOT NULL,
      source_event_ids_json TEXT NOT NULL,
      projection_id TEXT,
      state TEXT NOT NULL,
      confidence REAL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      promoted_at INTEGER,
      CHECK (scope IN ('user_private', 'personal', 'project_shared', 'workspace_shared', 'org_shared')),
      CHECK (class IN ('fact', 'decision', 'bugfix', 'feature', 'refactor', 'discovery', 'preference', 'skill_candidate', 'workflow', 'code_pattern', 'note')),
      CHECK (origin IN ('chat_compacted', 'user_note', 'skill_import', 'manual_pin', 'agent_learned', 'md_ingest')),
      FOREIGN KEY(namespace_id) REFERENCES context_namespaces(id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_context_observations_idempotency
      ON context_observations(namespace_id, class, fingerprint, text_hash);
    CREATE INDEX IF NOT EXISTS idx_context_observations_projection
      ON context_observations(projection_id);
    CREATE INDEX IF NOT EXISTS idx_context_observations_scope_state
      ON context_observations(scope, state, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_context_observations_namespace_state
      ON context_observations(namespace_id, state, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_context_observations_namespace_state_projection_updated
      ON context_observations(namespace_id, state, COALESCE(projection_id, ''), updated_at DESC, id ASC);

    CREATE TABLE IF NOT EXISTS observation_promotion_audit (
      id TEXT PRIMARY KEY,
      observation_id TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      action TEXT NOT NULL,
      from_scope TEXT NOT NULL,
      to_scope TEXT NOT NULL,
      reason TEXT,
      created_at INTEGER NOT NULL,
      FOREIGN KEY(observation_id) REFERENCES context_observations(id)
    );
    CREATE INDEX IF NOT EXISTS idx_observation_promotion_audit_observation
      ON observation_promotion_audit(observation_id, created_at);

    -- ── Compression runs — telemetry for memory-compression cost analysis ──
    --
    -- One row per call to compressWithSdk(). Persists which model/backend was
    -- used, how many tokens were spent, and how long it took, so operators can
    -- query later: "which sessions burn the most input tokens", "is qwen3
    -- producing materially shorter outputs than claude-sonnet", "how often
    -- does primary fail-over to backup", etc. Row insert is best-effort —
    -- a recording failure must never block compression itself.
    --
    -- Retention is governed by the same archiveRetentionDays config knob as
    -- the event archive; -1 keeps forever.
    CREATE TABLE IF NOT EXISTS context_compression_runs (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at      INTEGER NOT NULL,
      backend         TEXT    NOT NULL,
      model           TEXT    NOT NULL,
      used_backup     INTEGER NOT NULL,
      from_sdk        INTEGER NOT NULL,
      namespace_key   TEXT,
      target_kind     TEXT,
      session_name    TEXT,
      trigger         TEXT,
      mode            TEXT,
      event_count     INTEGER NOT NULL,
      input_tokens    INTEGER NOT NULL,
      output_tokens   INTEGER NOT NULL,
      target_tokens   INTEGER NOT NULL,
      duration_ms     INTEGER NOT NULL,
      outcome         TEXT    NOT NULL,
      error_code      TEXT,
      error_message   TEXT,
      projection_id   TEXT,
      CHECK (outcome IN ('success', 'fallback', 'admission_closed', 'error', 'noop'))
    );
    CREATE INDEX IF NOT EXISTS idx_compression_runs_created
      ON context_compression_runs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_compression_runs_backend_created
      ON context_compression_runs(backend, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_compression_runs_namespace_created
      ON context_compression_runs(namespace_key, created_at DESC);

    -- Per-turn SDK token usage telemetry. Every time a transport provider
    -- emits a usage.update timeline event with token data, the emitter writes
    -- a row here. Inserts are best-effort: a recording failure MUST NOT
    -- escape the timeline emit hot path. Retention follows the same
    -- archiveRetentionDays as the event archive.
    CREATE TABLE IF NOT EXISTS context_turn_usage (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at      INTEGER NOT NULL,
      session_name    TEXT    NOT NULL,
      agent_type      TEXT,
      model           TEXT,
      input_tokens    INTEGER NOT NULL DEFAULT 0,
      cache_tokens    INTEGER NOT NULL DEFAULT 0,
      output_tokens   INTEGER NOT NULL DEFAULT 0,
      context_window  INTEGER,
      cost_usd        REAL
    );
    CREATE INDEX IF NOT EXISTS idx_turn_usage_created
      ON context_turn_usage(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_turn_usage_session_created
      ON context_turn_usage(session_name, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_turn_usage_agent_model_created
      ON context_turn_usage(agent_type, model, created_at DESC);

    CREATE TABLE IF NOT EXISTS context_turn_usage_sync (
      turn_usage_rowid      INTEGER PRIMARY KEY REFERENCES context_turn_usage(id) ON DELETE CASCADE,
      usage_authority_id    TEXT    NOT NULL,
      usage_fact_id         TEXT    NOT NULL,
      payload_hash          TEXT    NOT NULL,
      sync_status           TEXT    NOT NULL,
      retry_count           INTEGER NOT NULL DEFAULT 0,
      next_attempt_at_ms    INTEGER,
      last_attempt_at_ms    INTEGER,
      synced_at_ms          INTEGER,
      last_error_reason     TEXT,
      terminal_reason       TEXT,
      metadata_completeness TEXT    NOT NULL,
      created_at_ms         INTEGER NOT NULL,
      updated_at_ms         INTEGER NOT NULL,
      CHECK (sync_status IN (
        'pending',
        'retryable_failed',
        'in_flight',
        'accepted',
        'duplicate',
        'conflict_terminal',
        'invalid_terminal',
        'too_old_terminal',
        'clock_skew_terminal',
        'local_pruned_unsynced'
      )),
      CHECK (metadata_completeness IN ('complete', 'partial'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_turn_usage_sync_fact
      ON context_turn_usage_sync(usage_authority_id, usage_fact_id);
    CREATE INDEX IF NOT EXISTS idx_turn_usage_sync_status_attempt
      ON context_turn_usage_sync(sync_status, next_attempt_at_ms, created_at_ms);

    -- Codex account-level pay-as-you-go usage credit balance, snapshotted
    -- every time a real (non-cached) account/rateLimits/read refresh
    -- happens (src/agent/codex-runtime-config.ts). Account-level, not
    -- per-session -- one row per refresh, not per session. Distinct from the
    -- rate-limit "reset credits" (shared/codex-reset-credits.ts), which are
    -- never persisted (they're a live-fetched, on-demand action list).
    CREATE TABLE IF NOT EXISTS codex_credit_snapshots (
      id                     INTEGER PRIMARY KEY AUTOINCREMENT,
      captured_at            INTEGER NOT NULL,
      account_id             TEXT,
      plan_type              TEXT,
      balance                TEXT    NOT NULL,
      has_credits            INTEGER NOT NULL,
      unlimited              INTEGER NOT NULL,
      five_hour_left_percent REAL,
      weekly_left_percent    REAL
    );
    CREATE INDEX IF NOT EXISTS idx_codex_credit_snapshots_captured
      ON codex_credit_snapshots(captured_at DESC);
  `);
  // Round-2 audit (0699ea64-3e6 finding A1): every daemon restart re-emits
  // historical `usage.update` events from JSONL replay (gemini-watcher's
  // deterministic stableId AND jsonl-watcher's final-usage emit). Without a
  // unique key on event_id, recordTurnUsage inflates SUM(input_tokens) by N×
  // every restart. Partial index excludes legacy rows (event_id IS NULL) so
  // the migration is idempotent on existing databases.
  tryAlter(db, 'ALTER TABLE context_turn_usage ADD COLUMN event_id TEXT');
  tryAlter(db, 'ALTER TABLE context_turn_usage ADD COLUMN provider TEXT');
  tryAlter(db, "ALTER TABLE context_turn_usage ADD COLUMN session_kind TEXT NOT NULL DEFAULT 'main'");
  tryAlter(db, 'ALTER TABLE context_turn_usage ADD COLUMN parent_session_name TEXT');
  tryAlter(db, "ALTER TABLE context_turn_usage ADD COLUMN metadata_completeness TEXT NOT NULL DEFAULT 'partial'");
  tryAlter(db, 'ALTER TABLE context_turn_usage ADD COLUMN cost_usd_micros INTEGER');
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS uq_turn_usage_event ON context_turn_usage(session_name, event_id) WHERE event_id IS NOT NULL'
  );
  // Migrate existing DBs — add columns if missing
  tryAlter(db, 'ALTER TABLE context_processed_local ADD COLUMN hit_count INTEGER NOT NULL DEFAULT 0');
  tryAlter(db, 'ALTER TABLE context_processed_local ADD COLUMN last_used_at INTEGER');
  tryAlter(db, "ALTER TABLE context_processed_local ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
  tryAlter(db, 'ALTER TABLE context_processed_local ADD COLUMN embedding BLOB');
  tryAlter(db, 'ALTER TABLE context_processed_local ADD COLUMN embedding_source TEXT');
  tryAlter(db, 'ALTER TABLE context_processed_local ADD COLUMN summary_fingerprint TEXT');
  tryAlter(db, 'ALTER TABLE context_processed_local ADD COLUMN content_hash TEXT');
  tryAlter(db, 'ALTER TABLE context_processed_local ADD COLUMN origin TEXT');
  tryAlter(db, 'ALTER TABLE context_processed_local ADD COLUMN is_noise INTEGER NOT NULL DEFAULT 0');
  tryAlter(db, 'ALTER TABLE context_jobs ADD COLUMN claim_owner TEXT');
  for (const table of ['context_staged_events', 'context_dirty_targets', 'context_jobs', 'context_processed_local']) {
    tryAlter(db, `ALTER TABLE ${table} ADD COLUMN scope TEXT`);
    tryAlter(db, `ALTER TABLE ${table} ADD COLUMN enterprise_id TEXT`);
    tryAlter(db, `ALTER TABLE ${table} ADD COLUMN workspace_id TEXT`);
    tryAlter(db, `ALTER TABLE ${table} ADD COLUMN user_id TEXT`);
    tryAlter(db, `ALTER TABLE ${table} ADD COLUMN project_id TEXT`);
  }
  initializeProcessedNoiseBackfillState(db);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS uq_proj_fp ON context_processed_local(namespace_key, class, summary_fingerprint) WHERE summary_fingerprint IS NOT NULL');
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_context_processed_local_scope_project
      ON context_processed_local(scope, project_id, status, class, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_context_processed_local_scope_owner_project
      ON context_processed_local(scope, user_id, project_id, status, class, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_context_processed_local_project
      ON context_processed_local(project_id, status, class, updated_at DESC);
    -- Created/advanced by the idle maintenance pass on large existing stores;
    -- keeping this out of synchronous warmup avoids a first-start index scan.
    CREATE INDEX IF NOT EXISTS idx_context_staged_events_scope_project
      ON context_staged_events(scope, project_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_context_staged_events_scope_owner_project
      ON context_staged_events(scope, user_id, project_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_context_staged_events_project_created
      ON context_staged_events(project_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_context_staged_events_namespace_created
      ON context_staged_events(namespace_key, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_context_dirty_targets_scope_project
      ON context_dirty_targets(scope, project_id, newest_event_at DESC);
    CREATE INDEX IF NOT EXISTS idx_context_dirty_targets_scope_owner_project
      ON context_dirty_targets(scope, user_id, project_id, newest_event_at DESC);
    CREATE INDEX IF NOT EXISTS idx_context_dirty_targets_project_newest
      ON context_dirty_targets(project_id, newest_event_at DESC);
    CREATE INDEX IF NOT EXISTS idx_context_dirty_targets_namespace_newest
      ON context_dirty_targets(namespace_key, newest_event_at DESC);
    CREATE INDEX IF NOT EXISTS idx_context_jobs_status_scope_project
      ON context_jobs(status, scope, project_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_context_jobs_status_scope_owner_project
      ON context_jobs(status, scope, user_id, project_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_context_jobs_status_project_created
      ON context_jobs(status, project_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_context_jobs_namespace_status_created
      ON context_jobs(namespace_key, status, created_at);
  `);
  backfillNamespaceFilterColumnsForDb(db);
  // FTS5 setup MUST NOT crash daemon startup. `setupArchiveFts` already
  // detects unavailable FTS5 (e.g. Node 23.11.0's built-in SQLite) and
  // skips the virtual table + triggers when so. This outer try-catch is
  // defense-in-depth so any unforeseen exception (driver mismatch, perms,
  // disk pressure during virtual-table creation) leaves the daemon in a
  // working state rather than degraded with no server connection.
  // The chat_search_fts read tool falls back to bounded LIKE in this case.
  try {
    setupArchiveFts(db);
  } catch (error) {
    incrementCounter('mem.archive_fts.unavailable', { source: 'setupArchiveFts.outer' });
    warnOncePerHour('mem.archive_fts.unavailable', {
      reason: 'setupArchiveFts threw at startup; daemon continues without FTS index',
      error: error instanceof Error ? error.message : String(error),
    });
    try { internalSetContextMeta(db, 'fts_tokenizer', 'unavailable'); } catch { /* ignore */ }
  }
  if (stagedReconciledForPath !== dbPath) {
    reconcileMaterializedStagedEvents(db);
    // Keep worker warmup bounded. Remaining legacy noise is removed by the
    // worker's idle maintenance pass using the persisted rowid cursor.
    purgeMemoryNoiseProjectionsBatchForDb(db);
    stagedReconciledForPath = dbPath;
  }
  if (materializationRepairRanForPath !== dbPath) {
    // Startup repair must not scan every historical projection before the
    // worker can answer interactive RPCs.  A bounded pass is resumed by the
    // normal idle maintenance loop; explicit repair callers retain the full
    // sweep behavior by omitting this option.
    repairMaterializationStateForDb(db, {
      now: Date.now(),
      pollutedScanLimit: 256,
      dirtyReferenceScanLimit: 256,
      onlyUnownedStaleRunning: true,
    });
    materializationRepairRanForPath = dbPath;
  }
  // A brand-new store has nothing to scan, so its summary-lookup and recall
  // indexes are created here for free; an existing (large) store gets them
  // from the cursor-driven maintenance step instead of paying the build at startup.
  if (!db.prepare('SELECT 1 FROM context_processed_local LIMIT 1').get()) {
    for (const ddl of SUMMARY_LOOKUP_INDEX_DDL) db.exec(ddl);
    for (const ddl of PROCESSED_RECALL_AND_LOOKUP_INDEX_DDL) db.exec(ddl);
  }
  if (!db.prepare('SELECT 1 FROM context_observations LIMIT 1').get()) {
    db.exec(OBSERVATION_RECALL_INDEX_DDL);
  }
  registerSearchFunctions(db);
  scheduleArchiveBackfillIfNeeded(db, dbPath);
  return db;
}

function registerSearchFunctions(database: DatabaseSyncInstance): void {
  if (typeof database.function !== 'function') return;
  database.function(
    'imcodes_obs_matches_query',
    { deterministic: true },
    (obsClass: unknown, contentJson: unknown, sourceIdsJson: unknown, queryText: unknown) => {
      const query = typeof queryText === 'string' ? queryText : '';
      if (!query.trim()) return 1;
      const haystack = observationSearchHaystack({
        observationClass: typeof obsClass === 'string' ? obsClass : '',
        content: parseJson<Record<string, unknown>>(contentJson, {}),
        sourceEventIds: parseJson<string[]>(sourceIdsJson, []),
      });
      return memoryTextMatchesQuery(haystack, query) ? 1 : 0;
    },
  );
  database.function(
    'imcodes_proj_matches_query',
    { deterministic: true },
    (summary: unknown, contentJson: unknown, projClass: unknown, sourceIdsJson: unknown, queryText: unknown) => {
      const query = typeof queryText === 'string' ? queryText : '';
      if (!query.trim()) return 1;
      const content = projectionSemanticContent(parseJson<Record<string, unknown>>(contentJson, {}));
      const contentRecord = content && typeof content === 'object' && !Array.isArray(content)
        ? content as Record<string, unknown>
        : undefined;
      const sourceIds = parseJson<string[]>(sourceIdsJson, []);
      const haystack = [
        typeof summary === 'string' ? summary : '',
        contentRecord ? JSON.stringify(contentRecord) : undefined,
        typeof projClass === 'string' ? projClass : undefined,
        ...sourceIds,
      ].filter((value): value is string => typeof value === 'string' && value.length > 0).join(' ').toLowerCase();
      return memoryTextMatchesQuery(haystack, query) ? 1 : 0;
    },
  );
  database.function(
    'imcodes_is_noise_summary',
    { deterministic: true },
    (summary: unknown) => (isMemoryNoiseSummary(typeof summary === 'string' ? summary : undefined) ? 1 : 0),
  );
}

/** Expressions the summary-lookup indexes are built on. The lookup queries MUST
 * spell them identically or SQLite cannot use the index. */
const SESSION_NAME_EXPR = "json_extract(content_json, '$.sessionName')";
const TARGET_KIND_EXPR = "json_extract(content_json, '$.targetKind')";
const PROCESSED_SESSION_SUMMARY_INDEX = 'idx_context_processed_local_session_summary';
const PROCESSED_TARGET_KIND_SUMMARY_INDEX = 'idx_context_processed_local_target_kind_summary';
const SUMMARY_LOOKUP_INDEX_DDL = [
  `CREATE INDEX IF NOT EXISTS ${PROCESSED_SESSION_SUMMARY_INDEX} ON context_processed_local(class, namespace_key, ${SESSION_NAME_EXPR}, updated_at DESC, status)`,
  `CREATE INDEX IF NOT EXISTS ${PROCESSED_TARGET_KIND_SUMMARY_INDEX} ON context_processed_local(class, namespace_key, ${TARGET_KIND_EXPR}, updated_at DESC, status)`,
] as const;
const PROCESSED_RECALL_AND_LOOKUP_INDEX_DDL = [
  `CREATE INDEX IF NOT EXISTS idx_context_processed_local_session_lookup ON context_processed_local(namespace_key, class, ${SESSION_NAME_EXPR}, is_noise, updated_at DESC, status, ${TARGET_KIND_EXPR})`,
  `CREATE INDEX IF NOT EXISTS idx_context_processed_local_target_kind_lookup ON context_processed_local(namespace_key, class, ${TARGET_KIND_EXPR}, is_noise, updated_at DESC, status)`,
  'CREATE INDEX IF NOT EXISTS idx_context_processed_local_recall_owner_project ON context_processed_local(scope, user_id, project_id, status, is_noise, updated_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_context_processed_local_recall_scope_project ON context_processed_local(scope, project_id, status, is_noise, updated_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_context_processed_local_recall_project ON context_processed_local(project_id, status, is_noise, updated_at DESC)',
] as const;
const OBSERVATION_RECALL_INDEX_DDL =
  "CREATE INDEX IF NOT EXISTS idx_context_observations_ns_proj_updated ON context_observations(namespace_id, COALESCE(projection_id, ''), updated_at DESC, id ASC)";
const NOT_ARCHIVED_SQL = "status NOT IN ('archived', 'archived_dedup')";

/**
 * Build optional maintenance indexes outside the synchronous warmup path.
 * The worker invokes this only from its idle maintenance tick, after it has
 * already announced readiness; a first start therefore cannot consume the
 * RPC warmup budget while SQLite scans a large table.
 */
export function ensureContextStoreMaintenanceIndexes(): { created: number; done: boolean } {
  const database = ensureDb();
  const indexes = [
    'CREATE INDEX IF NOT EXISTS idx_context_processed_local_panel ON context_processed_local(scope, enterprise_id, workspace_id, user_id, project_id, status, is_noise, updated_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_context_processed_local_project_panel ON context_processed_local(project_id, status, is_noise, class, updated_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_context_processed_local_panel_owner ON context_processed_local(scope, user_id, status, is_noise, updated_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_context_processed_local_panel_owner_project ON context_processed_local(scope, user_id, status, is_noise, project_id, class, updated_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_context_jobs_target_type_status_created ON context_jobs(target_key, job_type, status, created_at)',
    'CREATE INDEX IF NOT EXISTS idx_context_jobs_target_type_status_updated ON context_jobs(target_key, job_type, status, updated_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_context_jobs_status_type_updated ON context_jobs(status, job_type, updated_at)',
    'CREATE INDEX IF NOT EXISTS idx_turn_usage_sync_status_created ON context_turn_usage_sync(sync_status, created_at_ms)',
    // Per-target latest-summary lookups (run on every live event) and the 15 s
    // master-summary sweep resolve through these expression indexes instead of
    // json-parsing every summary row of a namespace. `class` leads so the
    // un-namespaced GROUP BY sweep reads one contiguous, already-ordered range.
    ...SUMMARY_LOOKUP_INDEX_DDL,
    // Appended after index 9 so existing stores with maintenance_indexes_cursor=10
    // seamlessly build only the new recall/lookup indexes without rebuilding 0..9.
    ...PROCESSED_RECALL_AND_LOOKUP_INDEX_DDL,
    OBSERVATION_RECALL_INDEX_DDL,
  ];
  const cursorKey = 'maintenance_indexes_cursor';
  const cursor = Number(internalGetContextMeta(database, cursorKey) ?? 0);
  const index = Math.max(0, Math.min(indexes.length, Math.trunc(cursor)));
  if (index >= indexes.length) return { created: 0, done: true };
  database.exec(indexes[index]!);
  internalSetContextMeta(database, cursorKey, String(index + 1));
  return { created: 1, done: index + 1 >= indexes.length };
}

/** Compute the noise bit once for legacy rows.  This is intentionally a small
 * cursor pass: it runs from idle maintenance and never makes ensureDb/query
 * latency proportional to the size of a historical store. */
export function backfillProcessedNoiseBatch(limit = 256): { processed: number; done: boolean } {
  const database = ensureDb();
  if (internalGetContextMeta(database, 'processed_noise_backfill_complete') === '1') {
    return { processed: 0, done: true };
  }
  const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
  const cursor = Number(internalGetContextMeta(database, PROCESSED_NOISE_BACKFILL_CURSOR_KEY) ?? 0) || 0;
  const rows = database.prepare(`
    SELECT rowid, id, summary FROM context_processed_local
    WHERE rowid > ? ORDER BY rowid ASC LIMIT ?
  `).all(cursor, safeLimit) as Array<{ rowid: number; id: string; summary: string }>;
  if (rows.length === 0) {
    internalSetContextMeta(database, 'processed_noise_backfill_complete', '1');
    clearPanelReadCache();
    return { processed: 0, done: true };
  }
  const update = database.prepare('UPDATE context_processed_local SET is_noise = ? WHERE rowid = ?');
  const noiseIds: string[] = [];
  const done = rows.length < safeLimit;
  database.exec('BEGIN IMMEDIATE');
  try {
    for (const row of rows) {
      const isNoise = isMemoryNoiseSummary(row.summary);
      update.run(isNoise ? 1 : 0, row.rowid);
      if (isNoise) noiseIds.push(row.id);
    }
    // The replication reader excludes noise. Drop newly classified noise from
    // its pending queue too, including rows the older purge cursor has passed.
    removeProjectionIdsFromReplicationState(database, noiseIds);
    internalSetContextMeta(database, PROCESSED_NOISE_BACKFILL_CURSOR_KEY, String(rows[rows.length - 1]!.rowid));
    if (done) internalSetContextMeta(database, 'processed_noise_backfill_complete', '1');
    database.exec('COMMIT');
  } catch (err) {
    try { database.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
  clearPanelReadCache();
  return { processed: rows.length, done };
}

function decodeTarget(row: Record<string, unknown>, namespace: ContextNamespace): ContextTargetRef {
  return {
    namespace,
    kind: String(row.target_kind) as ContextTargetRef['kind'],
    sessionName: typeof row.session_name === 'string' && row.session_name ? row.session_name : undefined,
  };
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function toNullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function toNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function canonicalScopeFromNamespace(namespace: ContextNamespace): MemoryScope {
  const scope = namespace.scope as string;
  if (isMemoryScope(scope)) return scope;
  return 'personal';
}

function canPromoteScope(fromScope: MemoryScope, toScope: MemoryScope, explicitAuthorizedAction: boolean): boolean {
  if (
    isOwnerPrivateMemoryScope(fromScope)
    && isSharedProjectionScope(toScope)
    && !explicitAuthorizedAction
  ) {
    return false;
  }
  return canPromoteMemoryScope(fromScope, toScope);
}

function canonicalizeContextNamespace(namespace: ContextNamespace): ContextNamespace {
  if (namespace.scope === 'personal' && !namespace.userId?.trim()) {
    return namespace;
  }
  const binding = contextNamespaceToBinding(namespace);
  return {
    scope: binding.scope as ContextNamespace['scope'],
    projectId: binding.projectId ?? '',
    userId: binding.userId,
    workspaceId: binding.workspaceId,
    enterpriseId: binding.orgId,
  };
}

function namespaceBindingId(binding: Pick<ContextNamespaceBinding, 'localTenant' | 'scope' | 'key'>): string {
  return computeFingerprint(`ctxns:v1:${binding.localTenant}:${binding.scope}:${binding.key}`);
}

function observationIdFor(namespaceId: string, observationClass: ObservationClass, fingerprint: string, textHash: string): string {
  return computeFingerprint(`ctxobs:v1:${namespaceId}:${observationClass}:${fingerprint}:${textHash}`);
}

function computeObservationTextHash(text: string): string {
  return `sha256:${computeFingerprint(normalizeObservationText(text))}`;
}

function normalizeOptional(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function metadataUserId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function applyImplicitOwnerMetadata(namespace: ContextNamespace, content: Record<string, unknown>): Record<string, unknown> {
  if (!isOwnerPrivateMemoryScope(namespace.scope)) return content;
  const ownerUserId = metadataUserId(namespace.userId);
  if (!ownerUserId) return content;
  return {
    ...content,
    ownerUserId: metadataUserId(content.ownerUserId) ?? metadataUserId(content.ownedByUserId) ?? ownerUserId,
    createdByUserId: metadataUserId(content.createdByUserId) ?? metadataUserId(content.authorUserId) ?? ownerUserId,
    updatedByUserId: metadataUserId(content.updatedByUserId) ?? metadataUserId(content.createdByUserId) ?? metadataUserId(content.authorUserId) ?? ownerUserId,
  };
}

function isCanonicalNamespaceInput(input: CanonicalNamespaceInput | ContextNamespace): input is CanonicalNamespaceInput {
  return input.scope === 'user_private'
    || 'canonicalRepoId' in input
    || 'localTenant' in input
    || 'tenantId' in input
    || 'key' in input
    || 'visibility' in input
    || 'orgId' in input
    || 'rootSessionId' in input
    || 'sessionTreeId' in input
    || 'sessionId' in input
    || 'name' in input;
}

function contextNamespaceToStoreBinding(namespace: ContextNamespace): ContextNamespaceBinding {
  return createContextNamespaceBinding({
    scope: namespace.scope as MemoryScope,
    userId: namespace.userId ?? (namespace.scope === 'personal' ? LEGACY_DAEMON_LOCAL_USER_ID : undefined),
    workspaceId: namespace.workspaceId,
    projectId: namespace.projectId,
    orgId: namespace.enterpriseId,
    enterpriseId: namespace.enterpriseId,
  });
}

function ensureContextNamespaceForDb(
  database: DatabaseSyncInstance,
  input: CanonicalNamespaceInput | ContextNamespace,
  now = Date.now(),
): ContextNamespaceRow {
  const binding = isCanonicalNamespaceInput(input)
    ? createContextNamespaceBinding(input)
    : contextNamespaceToStoreBinding(input as ContextNamespace);
  const id = namespaceBindingId(binding);
  database.prepare(`
    INSERT INTO context_namespaces (
      id, tenant_id, local_tenant, scope, user_id, root_session_id, session_tree_id,
      session_id, workspace_id, project_id, org_id, key, visibility, created_at, updated_at
    ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(local_tenant, scope, key) DO UPDATE SET
      user_id = excluded.user_id,
      root_session_id = excluded.root_session_id,
      session_tree_id = excluded.session_tree_id,
      session_id = excluded.session_id,
      workspace_id = excluded.workspace_id,
      project_id = excluded.project_id,
      org_id = excluded.org_id,
      visibility = excluded.visibility,
      updated_at = excluded.updated_at
  `).run(
    id,
    binding.localTenant,
    binding.scope,
    normalizeOptional(binding.userId),
    normalizeOptional(binding.rootSessionId),
    normalizeOptional(binding.sessionTreeId),
    normalizeOptional(binding.sessionId),
    normalizeOptional(binding.workspaceId),
    normalizeOptional(binding.projectId),
    normalizeOptional(binding.orgId),
    binding.key,
    binding.visibility,
    now,
    now,
  );
  const row = database.prepare('SELECT * FROM context_namespaces WHERE local_tenant = ? AND scope = ? AND key = ?')
    .get(binding.localTenant, binding.scope, binding.key) as Record<string, unknown> | undefined;
  if (!row) throw new Error('failed to create context namespace');
  return namespaceRowFromDb(row);
}

function inferObservationClass(content: Record<string, unknown>, projectionClass?: ProcessedContextClass): ObservationClass {
  const explicit = content.observationClass ?? content.memoryClass;
  if (isObservationClass(explicit)) return explicit;
  if (projectionClass === 'durable_memory_candidate') return 'note';
  if (projectionClass === 'master_summary') return 'workflow';
  return 'note';
}

function inferObservationOrigin(content: Record<string, unknown>, fallback: MemoryOrigin): MemoryOrigin {
  const explicit = content.origin ?? content.memoryOrigin;
  return explicit == null ? fallback : requireExplicitMemoryOrigin(explicit, 'observation');
}

function projectionOriginForInput(input: { origin?: MemoryOrigin; content: Record<string, unknown> }): MemoryOrigin {
  return input.origin ?? inferObservationOrigin(input.content, 'chat_compacted');
}

function upsertContextObservationForDb(database: DatabaseSyncInstance, input: ContextObservationInput): ContextObservationRow {
  assertValidObservationInput(input);
  if (!isMemoryScope(input.scope)) throw new Error(`invalid observation scope: ${String(input.scope)}`);
  const namespaceScopeRow = database.prepare('SELECT scope, user_id, project_id, workspace_id, org_id FROM context_namespaces WHERE id = ?')
    .get(input.namespaceId) as { scope: string; user_id?: string | null; project_id?: string | null; workspace_id?: string | null; org_id?: string | null } | undefined;
  if (!namespaceScopeRow) throw new Error(`namespace not found for observation: ${input.namespaceId}`);
  if (namespaceScopeRow.scope !== input.scope) {
    throw new Error(`observation scope ${input.scope} does not match namespace scope ${namespaceScopeRow.scope}`);
  }
  const observationNamespace: ContextNamespace = {
    scope: input.scope,
    userId: typeof namespaceScopeRow.user_id === 'string' ? namespaceScopeRow.user_id : undefined,
    projectId: typeof namespaceScopeRow.project_id === 'string' ? namespaceScopeRow.project_id : undefined,
    workspaceId: typeof namespaceScopeRow.workspace_id === 'string' ? namespaceScopeRow.workspace_id : undefined,
    enterpriseId: typeof namespaceScopeRow.org_id === 'string' ? namespaceScopeRow.org_id : undefined,
  };
  const contentForDb = applyImplicitOwnerMetadata(observationNamespace, input.content);
  const now = input.now ?? Date.now();
  const sourceEventIds = normalizeObservationSourceIds(input.sourceEventIds);
  const textHash = input.textHash ?? computeObservationTextHash(input.text ?? JSON.stringify(contentForDb));
  const id = input.id ?? observationIdFor(input.namespaceId, input.class, input.fingerprint, textHash);
  const prior = database.prepare(`
    SELECT id, source_event_ids_json, created_at, projection_id, state
    FROM context_observations
    WHERE namespace_id = ? AND class = ? AND fingerprint = ? AND text_hash = ?
    LIMIT 1
  `).get(input.namespaceId, input.class, input.fingerprint, textHash) as
    | { id: string; source_event_ids_json: string; created_at: number; projection_id: string | null; state: string }
    | undefined;
  const mergedSourceIds = mergeSourceIds(parseJson<string[]>(prior?.source_event_ids_json, []), sourceEventIds);
  // If an earlier observation with the same deterministic ID had its
  // (fingerprint, text_hash) edited in place (e.g. manual summary edit), do
  // not crash with UNIQUE constraint failed: context_observations.id.
  let targetId = prior?.id ?? id;
  if (!prior && !input.id) {
    const idOccupied = database.prepare('SELECT 1 FROM context_observations WHERE id = ? LIMIT 1').get(targetId);
    if (idOccupied) {
      targetId = randomUUID();
    }
  }
  const state = (input.state === 'candidate' && (prior?.state === 'active' || prior?.state === 'promoted'))
    ? (prior.state as ObservationState)
    : (input.state ?? (prior?.state as ObservationState | undefined) ?? 'active');
  database.prepare(`
    INSERT INTO context_observations (
      id, namespace_id, scope, class, origin, fingerprint, content_json, text_hash,
      source_event_ids_json, projection_id, state, confidence, created_at, updated_at, promoted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    ON CONFLICT(namespace_id, class, fingerprint, text_hash) DO UPDATE SET
      scope = excluded.scope,
      origin = excluded.origin,
      content_json = excluded.content_json,
      source_event_ids_json = excluded.source_event_ids_json,
      projection_id = COALESCE(excluded.projection_id, context_observations.projection_id),
      state = CASE
        WHEN excluded.state = 'candidate' AND context_observations.state IN ('active', 'promoted')
          THEN context_observations.state
        ELSE excluded.state
      END,
      confidence = excluded.confidence,
      updated_at = excluded.updated_at
  `).run(
    targetId,
    input.namespaceId,
    input.scope,
    input.class,
    input.origin,
    input.fingerprint,
    JSON.stringify(contentForDb),
    textHash,
    JSON.stringify(mergedSourceIds),
    input.projectionId ?? prior?.projection_id ?? null,
    state,
    input.confidence ?? null,
    prior?.created_at ?? now,
    now,
  );
  const row = database.prepare('SELECT * FROM context_observations WHERE namespace_id = ? AND class = ? AND fingerprint = ? AND text_hash = ?')
    .get(input.namespaceId, input.class, input.fingerprint, textHash) as Record<string, unknown> | undefined;
  if (!row) throw new Error('failed to upsert context observation');
  return observationRowFromDb(row);
}

function upsertProjectionObservationForDb(
  database: DatabaseSyncInstance,
  input: {
    namespace: ContextNamespace;
    projectionId: string;
    projectionClass: ProcessedContextClass;
    sourceEventIds: readonly string[];
    summary: string;
    content: Record<string, unknown>;
    createdAt: number;
    updatedAt: number;
    fingerprint: string;
    origin: MemoryOrigin;
  },
): ContextObservationRow {
  const namespace = ensureContextNamespaceForDb(database, input.namespace, input.updatedAt);
  const observationClass = inferObservationClass(input.content, input.projectionClass);
  const provenanceFingerprint = typeof input.content.provenanceFingerprint === 'string' && input.content.provenanceFingerprint.trim()
    ? computeFingerprint(input.content.provenanceFingerprint.trim())
    : input.fingerprint;
  return upsertContextObservationForDb(database, {
    namespaceId: namespace.id,
    scope: canonicalScopeFromNamespace(input.namespace),
    class: observationClass,
    origin: input.origin,
    fingerprint: provenanceFingerprint,
    content: {
      ...input.content,
      text: typeof input.content.text === 'string' ? input.content.text : input.summary,
      projectionClass: input.projectionClass,
    },
    text: input.summary,
    sourceEventIds: [...input.sourceEventIds],
    projectionId: input.projectionId,
    state: 'active',
    now: input.updatedAt,
  });
}


export function getContextMeta(key: string): string | undefined {
  return internalGetContextMeta(ensureDb(), key);
}

export function setContextMeta(key: string, value: string): void {
  internalSetContextMeta(ensureDb(), key, value);
}

/** WAL byte size above which an idle checkpoint escalates from PASSIVE to
 *  TRUNCATE. TRUNCATE only actually shrinks the WAL file once the context-store
 *  worker is the single long-lived connection (see the design's WAL-scope
 *  coupling); while other connections still hold locks it is best-effort. */
export const WAL_TRUNCATE_THRESHOLD_BYTES = 64 * 1024 * 1024;

/** Resolve the WAL TRUNCATE threshold, allowing a test/ops override via
 *  `IMCODES_CONTEXT_WAL_TRUNCATE_BYTES` (default {@link WAL_TRUNCATE_THRESHOLD_BYTES}). */
function walTruncateThresholdBytes(): number {
  const raw = process.env.IMCODES_CONTEXT_WAL_TRUNCATE_BYTES?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return WAL_TRUNCATE_THRESHOLD_BYTES;
}

export type WalCheckpointMode = 'PASSIVE' | 'TRUNCATE';

export interface WalCheckpointResult {
  mode: WalCheckpointMode;
  /** WAL file size in bytes observed immediately before the checkpoint. */
  walBytesBefore: number;
  /** WAL file size in bytes observed immediately after the checkpoint. */
  walBytesAfter: number;
}

export interface WalCheckpointOptions {
  /** Allow escalating past `walTruncateThresholdBytes()` to TRUNCATE. When
   *  false (e.g. worker forced checkpoint while requests are queued), uses
   *  PASSIVE unless the WAL exceeds `emergencyTruncateBytes`. */
  allowTruncate?: boolean;
  /** Override emergency ceiling above which TRUNCATE still runs even when
   *  `allowTruncate` is false. */
  emergencyTruncateBytes?: number;
}

/** Run a WAL checkpoint on the context store. Defaults to a steady-state
 *  PASSIVE checkpoint and escalates to TRUNCATE only when the WAL has grown past
 *  {@link WAL_TRUNCATE_THRESHOLD_BYTES}. This is intended to be called ONLY from
 *  the context-store worker (the daemon main thread must never checkpoint). */
export function checkpointWal(options?: WalCheckpointOptions): WalCheckpointResult {
  const database = ensureDb();
  const walPath = `${currentDbPath ?? getDbPath()}-wal`;
  const walBytes = (): number => {
    try {
      return statSync(walPath).size;
    } catch {
      return 0;
    }
  };
  const walBytesBefore = walBytes();
  const threshold = walTruncateThresholdBytes();
  const wantsTruncate = walBytesBefore > threshold
    && (options?.allowTruncate !== false
      || (typeof options?.emergencyTruncateBytes === 'number' && walBytesBefore > options.emergencyTruncateBytes));
  const mode: WalCheckpointMode = wantsTruncate ? 'TRUNCATE' : 'PASSIVE';
  // node:sqlite has no parameter binding for PRAGMA; mode is a fixed literal
  // from the union above, never user input.
  if (mode === 'TRUNCATE') {
    // Flush as many pages as possible without waiting on busy_timeout first,
    // then attempt TRUNCATE with zero busy_timeout so an external reader holding
    // a snapshot never stalls the worker event loop for 5 seconds.
    database.exec('PRAGMA wal_checkpoint(PASSIVE);');
    database.exec('PRAGMA busy_timeout = 0;');
    try {
      database.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } finally {
      database.exec('PRAGMA busy_timeout = 5000;');
    }
  } else {
    database.exec('PRAGMA wal_checkpoint(PASSIVE);');
  }
  return { mode, walBytesBefore, walBytesAfter: walBytes() };
}

function projectionFingerprint(summary: string): string {
  return computeFingerprint(normalizeSummaryForFingerprint(summary));
}

function projectionContentHash(summary: string, content: unknown): string {
  return computeProjectionContentHash({ summary, content });
}

// Keep each low-lane migration slice below the interactive read budget. A
// 1000-row synchronous transaction was enough to hold the worker for hundreds
// of milliseconds on a large store, defeating priority scheduling.
const ARCHIVE_BACKFILL_BATCH_SIZE = 32;
const ARCHIVE_BACKFILL_CURSOR_KEY = 'migration_archive_backfill_cursor';

type ArchiveBackfillCursor = { updatedAt: number; id: string };

interface ArchiveBackfillRow {
  id: string;
  namespace_key: string;
  class: string;
  source_event_ids_json: string;
  summary: string;
  updated_at: number;
  summary_fingerprint: string | null;
}

function parseArchiveBackfillCursor(raw: string | undefined): ArchiveBackfillCursor | undefined {
  const parsed = parseJson<Partial<ArchiveBackfillCursor> | null>(raw, null);
  if (!parsed) return undefined;
  if (typeof parsed.id !== 'string' || !parsed.id) return undefined;
  if (typeof parsed.updatedAt !== 'number' || !Number.isFinite(parsed.updatedAt)) return undefined;
  return { id: parsed.id, updatedAt: parsed.updatedAt };
}

function scheduleArchiveBackfillIfNeeded(database: DatabaseSyncInstance, dbPath: string, delayMs = 0): void {
  // Runs EXCLUSIVELY in the context-store worker once the daemon disables it on
  // the main thread; tests/CLI (the sole connection) keep it enabled.
  if (!isArchiveBackfillSchedulingEnabled()) return;
  if (internalGetContextMeta(database, 'migration_archive_backfilled') === '1') return;
  if (archiveBackfillScheduledForPath === dbPath) return;
  archiveBackfillScheduledForPath = dbPath;
  archiveBackfillTimer = setTimeout(() => {
    archiveBackfillTimer = null;
    archiveBackfillScheduledForPath = null;
    if (currentDbPath !== dbPath || !db) return;
    runArchiveBackfillScheduledBatch(dbPath);
  }, delayMs);
  archiveBackfillTimer.unref?.();
}

function runArchiveBackfillScheduledBatch(dbPath: string): void {
  if (currentDbPath !== dbPath || !db) return;
  const result = runArchiveBackfillBatchForDb(db, ARCHIVE_BACKFILL_BATCH_SIZE);
  if (!result.done && currentDbPath === dbPath && db) {
    scheduleArchiveBackfillIfNeeded(db, dbPath, result.processed > 0 ? 0 : 60_000);
  }
}

function runArchiveBackfillBatchForDb(database: DatabaseSyncInstance, batchSize: number): { processed: number; done: boolean } {
  if (internalGetContextMeta(database, 'migration_archive_backfilled') === '1') {
    return { processed: 0, done: true };
  }
  const requestedBatchSize = Math.floor(batchSize);
  const safeBatchSize = Number.isFinite(requestedBatchSize) ? Math.max(1, Math.min(10_000, requestedBatchSize)) : ARCHIVE_BACKFILL_BATCH_SIZE;
  const cursor = parseArchiveBackfillCursor(internalGetContextMeta(database, ARCHIVE_BACKFILL_CURSOR_KEY));
  try {
    database.exec('BEGIN IMMEDIATE');
    const rows = cursor
      ? database.prepare(`
          SELECT id, namespace_key, class, source_event_ids_json, summary, updated_at, summary_fingerprint
          FROM context_processed_local
          WHERE updated_at < ? OR (updated_at = ? AND id < ?)
          ORDER BY updated_at DESC, id DESC
          LIMIT ?
        `).all(cursor.updatedAt, cursor.updatedAt, cursor.id, safeBatchSize) as unknown as ArchiveBackfillRow[]
      : database.prepare(`
          SELECT id, namespace_key, class, source_event_ids_json, summary, updated_at, summary_fingerprint
          FROM context_processed_local
          ORDER BY updated_at DESC, id DESC
          LIMIT ?
        `).all(safeBatchSize) as unknown as ArchiveBackfillRow[];

    const sourceStmt = database.prepare('INSERT OR IGNORE INTO context_projection_sources (projection_id, event_id) VALUES (?, ?)');
    const existingFingerprintStmt = database.prepare(`
      SELECT id, updated_at
      FROM context_processed_local
      WHERE namespace_key = ? AND class = ? AND summary_fingerprint = ? AND id <> ?
      ORDER BY updated_at DESC, id DESC
      LIMIT 1
    `);
    const fpStmt = database.prepare('UPDATE context_processed_local SET summary_fingerprint = ? WHERE id = ?');
    const archiveDupStmt = database.prepare("UPDATE context_processed_local SET status = 'archived_dedup', summary_fingerprint = NULL WHERE id = ?");

    for (const row of rows) {
      for (const eventId of parseJson<string[]>(row.source_event_ids_json, [])) {
        if (eventId) sourceStmt.run(row.id, eventId);
      }
      if (row.summary_fingerprint) continue;

      const fingerprint = projectionFingerprint(row.summary);
      const existing = existingFingerprintStmt.get(row.namespace_key, row.class, fingerprint, row.id) as
        | { id: string; updated_at: number }
        | undefined;
      if (existing && Number(existing.updated_at) >= Number(row.updated_at)) {
        archiveDupStmt.run(row.id);
        continue;
      }
      if (existing) {
        archiveDupStmt.run(existing.id);
      }
      fpStmt.run(fingerprint, row.id);
    }

    if (rows.length < safeBatchSize) {
      internalSetContextMeta(database, 'migration_archive_backfilled', '1');
      internalSetContextMeta(database, 'migration_fingerprint_backfilled_at', String(Date.now()));
      database.prepare('DELETE FROM context_meta WHERE key = ?').run(ARCHIVE_BACKFILL_CURSOR_KEY);
    } else {
      const last = rows[rows.length - 1];
      internalSetContextMeta(database, ARCHIVE_BACKFILL_CURSOR_KEY, JSON.stringify({ updatedAt: Number(last.updated_at), id: last.id }));
    }
    database.exec('COMMIT');
    return { processed: rows.length, done: rows.length < safeBatchSize };
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch { /* ignore */ }
    incrementCounter('mem.startup.silent_failure', { source: 'archive-backfill' });
    warnOncePerHour('mem.startup.silent_failure.archive-backfill', { error: error instanceof Error ? error.message : String(error) });
    return { processed: 0, done: false };
  }
}

export function runArchiveBackfillBatch(batchSize = ARCHIVE_BACKFILL_BATCH_SIZE): { processed: number; done: boolean } {
  return runArchiveBackfillBatchForDb(ensureDb(), batchSize);
}

function sqliteVersionAtLeast(version: string, major: number, minor: number): boolean {
  const [rawMajor, rawMinor] = version.split('.').map((part) => Number(part));
  if (!Number.isFinite(rawMajor) || !Number.isFinite(rawMinor)) return false;
  return rawMajor > major || (rawMajor === major && rawMinor >= minor);
}

function chooseFtsTokenizer(database: DatabaseSyncInstance): 'trigram' | 'unicode61' {
  const existing = internalGetContextMeta(database, 'fts_tokenizer');
  if (existing === 'trigram' || existing === 'unicode61') return existing;
  const versionRow = database.prepare('SELECT sqlite_version() AS version').get() as { version: string } | undefined;
  const compileRows = database.prepare('PRAGMA compile_options').all() as Array<Record<string, unknown>>;
  const compileText = compileRows.map((row) => Object.values(row).join(' ')).join('\n');
  const preferred: 'trigram' | 'unicode61' = (compileText.includes('ENABLE_FTS5_TRIGRAM') || sqliteVersionAtLeast(versionRow?.version ?? '', 3, 34)) ? 'trigram' : 'unicode61';
  internalSetContextMeta(database, 'fts_tokenizer', preferred);
  return preferred;
}

/**
 * FTS5 is not always available in the host SQLite build. Some Node.js
 * builds (notably Node 23.11.0's bundled SQLite at the time of writing)
 * ship without FTS5 compiled in. We MUST detect that and degrade
 * gracefully — the virtual table AND the AFTER INSERT/UPDATE/DELETE
 * triggers all reference `context_event_archive_fts`. If FTS5 is missing
 * and we install the triggers anyway, every archive write fails with
 * "no such table" because the trigger body is lazily resolved at fire
 * time, breaking the entire memory pipeline (`archiveEventsForMaterialization`,
 * materialization, `/compact` etc).
 *
 * Strategy: probe with a throwaway temp FTS5 table. If that succeeds,
 * install the real virtual table + triggers + backfill. If it fails,
 * record an 'unavailable' sentinel in context_meta, warn-once, and do
 * NOT create the virtual table or triggers. `searchArchiveFts` already
 * falls back to a bounded LIKE scan when the FTS query fails for any
 * reason — including "no such table" — so read-side tools keep working.
 */
function isFtsAvailable(database: DatabaseSyncInstance): boolean {
  try {
    database.exec("CREATE VIRTUAL TABLE IF NOT EXISTS __imc_fts_probe USING fts5(content)");
    database.exec('DROP TABLE IF EXISTS __imc_fts_probe');
    return true;
  } catch {
    return false;
  }
}


function disableArchiveFts(database: DatabaseSyncInstance, source: string, reason: string, error?: unknown): void {
  for (const ddl of [
    'DROP TRIGGER IF EXISTS context_event_archive_ai',
    'DROP TRIGGER IF EXISTS context_event_archive_ad',
    'DROP TRIGGER IF EXISTS context_event_archive_au',
    'DROP TABLE IF EXISTS context_event_archive_fts',
  ]) {
    try { database.exec(ddl); } catch { /* best-effort cleanup */ }
  }
  internalSetContextMeta(database, 'fts_tokenizer', 'unavailable');
  incrementCounter('mem.archive_fts.unavailable', { source });
  warnOncePerHour('mem.archive_fts.unavailable', {
    reason,
    ...(error ? { error: error instanceof Error ? error.message : String(error) } : {}),
  });
}

function setupArchiveFts(database: DatabaseSyncInstance): void {
  if (!isFtsAvailable(database)) {
    disableArchiveFts(database, 'setupArchiveFts', 'host SQLite build lacks FTS5; chat_search_fts will use LIKE fallback');
    return;
  }
  const tokenizer = chooseFtsTokenizer(database);
  const tokenizerSql = tokenizer === 'trigram' ? "tokenize='trigram'" : "tokenize='unicode61 remove_diacritics 2'";
  try {
    database.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS context_event_archive_fts USING fts5(content, content='context_event_archive', content_rowid='rowid', ${tokenizerSql})`);
  } catch (error) {
    try {
      database.exec("CREATE VIRTUAL TABLE IF NOT EXISTS context_event_archive_fts USING fts5(content, content='context_event_archive', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2')");
      internalSetContextMeta(database, 'fts_tokenizer', 'unicode61');
    } catch (fallbackError) {
      // Even the simpler tokenizer failed — treat as unavailable. (The
      // probe should have caught this; this catch is defense-in-depth.)
      disableArchiveFts(database, 'setupArchiveFts.fallback', 'FTS5 probe passed but virtual table creation failed', fallbackError ?? error);
      return;
    }
  }
  try {
    database.exec(`
      CREATE TRIGGER IF NOT EXISTS context_event_archive_ai AFTER INSERT ON context_event_archive BEGIN
        INSERT INTO context_event_archive_fts(rowid, content) VALUES (new.rowid, new.content);
      END;
      CREATE TRIGGER IF NOT EXISTS context_event_archive_ad AFTER DELETE ON context_event_archive BEGIN
        INSERT INTO context_event_archive_fts(context_event_archive_fts, rowid, content) VALUES('delete', old.rowid, old.content);
      END;
      CREATE TRIGGER IF NOT EXISTS context_event_archive_au AFTER UPDATE ON context_event_archive BEGIN
        INSERT INTO context_event_archive_fts(context_event_archive_fts, rowid, content) VALUES('delete', old.rowid, old.content);
        INSERT INTO context_event_archive_fts(rowid, content) VALUES (new.rowid, new.content);
      END;
    `);
  } catch (error) {
    disableArchiveFts(database, 'setupArchiveFts.triggers', 'FTS5 trigger creation failed; using LIKE fallback', error);
    return;
  }
  if (internalGetContextMeta(database, 'fts_backfilled') !== '1') {
    try {
      database.exec("INSERT INTO context_event_archive_fts(context_event_archive_fts) VALUES('rebuild')");
      internalSetContextMeta(database, 'fts_backfilled', '1');
    } catch (error) {
      disableArchiveFts(database, 'setupArchiveFts.rebuild', 'FTS5 rebuild failed; cleaned up partial FTS objects and will use LIKE fallback', error);
    }
  }
}

function normalizeSourceEventIds(eventIds: readonly string[]): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const eventId of eventIds) {
    if (!eventId || seen.has(eventId)) continue;
    seen.add(eventId);
    normalized.push(eventId);
  }
  return normalized;
}

function syncProjectionSourcesForDb(database: DatabaseSyncInstance, projectionId: string, eventIds: readonly string[]): string[] {
  const normalized = normalizeSourceEventIds(eventIds);
  database.prepare('DELETE FROM context_projection_sources WHERE projection_id = ?').run(projectionId);
  const stmt = database.prepare('INSERT OR IGNORE INTO context_projection_sources (projection_id, event_id) VALUES (?, ?)');
  for (const eventId of normalized) {
    stmt.run(projectionId, eventId);
  }
  return normalized;
}

function parseTargetKey(targetKey: string): ContextTargetRef {
  const parts = targetKey.split('::');
  const namespace = parseNamespaceKey(parts.slice(0, 5).join('::'));
  return {
    namespace,
    kind: (parts[5] || 'session') as ContextTargetRef['kind'],
    sessionName: parts[6] || undefined,
  };
}


function removeProjectionIdsFromReplicationState(database: DatabaseSyncInstance, projectionIds: string[]): void {
  if (projectionIds.length === 0) return;
  const projectionIdSet = new Set(projectionIds);
  const replicationRows = database.prepare('SELECT namespace_key, pending_projection_ids_json, last_replicated_at, last_error FROM context_replication_state').all() as Array<Record<string, unknown>>;
  for (const row of replicationRows) {
    const pending = parseJson<string[]>(row.pending_projection_ids_json, []);
    const filtered = pending.filter((id) => !projectionIdSet.has(id));
    if (filtered.length === pending.length) continue;
    database.prepare(`
      UPDATE context_replication_state
      SET pending_projection_ids_json = ?, last_replicated_at = ?, last_error = ?
      WHERE namespace_key = ?
    `).run(
      JSON.stringify(filtered),
      toNullableNumber(row.last_replicated_at),
      toNullableString(row.last_error),
      String(row.namespace_key),
    );
  }
}

const MEMORY_NOISE_PURGE_BATCH_SIZE = 256;
const MEMORY_NOISE_PURGE_CURSOR_KEY = 'memory_noise_purge_rowid';

interface NoisePurgeBatchResult {
  deleted: number;
  done: boolean;
  nextCursor: number;
}

/**
 * Remove legacy request-failure projections without loading the whole summary
 * column into memory.  This is deliberately cursor-bounded: the old startup
 * sweep selected every summary (hundreds of MB on a long-lived daemon), so a
 * worker respawn repeatedly spent >5s in SQLite/JS and timed out all callers.
 */
function purgeMemoryNoiseProjectionsBatchForDb(
  database: DatabaseSyncInstance,
  limit = MEMORY_NOISE_PURGE_BATCH_SIZE,
  persistCursor = true,
  cursorOverride?: number,
): NoisePurgeBatchResult {
  const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
  const cursorRaw = persistCursor ? internalGetContextMeta(database, MEMORY_NOISE_PURGE_CURSOR_KEY) : undefined;
  const cursor = cursorOverride ?? (cursorRaw && Number.isSafeInteger(Number(cursorRaw)) ? Number(cursorRaw) : 0);
  const rows = database.prepare(`
    SELECT rowid, id, summary
    FROM context_processed_local
    WHERE rowid > ?
    ORDER BY rowid ASC
    LIMIT ?
  `).all(cursor, safeLimit) as Array<{ rowid: number; id: string; summary: string }>;
  const nextCursor = rows.length > 0 ? Number(rows[rows.length - 1].rowid) : cursor;
  if (persistCursor && nextCursor !== cursor) {
    internalSetContextMeta(database, MEMORY_NOISE_PURGE_CURSOR_KEY, String(nextCursor));
  }
  const done = rows.length < safeLimit;

  const badIds = rows.filter((row) => isMemoryNoiseSummary(row.summary)).map((row) => row.id);
  if (badIds.length === 0) return { deleted: 0, done, nextCursor };
  const placeholders = badIds.map(() => '?').join(', ');
  database.prepare(`DELETE FROM context_processed_local WHERE id IN (${placeholders})`).run(...badIds);
  rotateSummaryBucketsForProjectionIdsForDb(database, badIds);
  removeProjectionIdsFromReplicationState(database, badIds);
  return { deleted: badIds.length, done, nextCursor };
}

function purgeMemoryNoiseProjections(database: DatabaseSyncInstance): number {
  let deleted = 0;
  let cursor = 0;
  for (;;) {
    const batch = purgeMemoryNoiseProjectionsBatchForDb(database, 1000, false, cursor);
    deleted += batch.deleted;
    cursor = batch.nextCursor;
    if (batch.done) return deleted;
  }
}

/** One bounded cleanup pass for the worker's idle maintenance loop. */
export function purgeMemoryNoiseProjectionsBatch(limit = MEMORY_NOISE_PURGE_BATCH_SIZE): number {
  return purgeMemoryNoiseProjectionsBatchForDb(ensureDb(), limit).deleted;
}

export function removeMemoryNoiseProjections(): number {
  return purgeMemoryNoiseProjections(ensureDb());
}

export interface MaterializationRepairOptions {
  now?: number;
  /** Running jobs older than this are from a dead daemon/process and are reset. */
  staleRunningMs?: number;
  /** Keep this many failed materialization jobs per target/job_type for diagnostics. */
  failedJobsRetainPerTarget?: number;
  /** Never retain failed materialization jobs older than this window, except for the newest retained rows. */
  failedJobRetentionMs?: number;
  /** Limit startup's polluted-projection scan; omitted means an unbounded repair pass. */
  pollutedScanLimit?: number;
  /** Limit startup's dirty-target reference scan; omitted means an unbounded repair pass. */
  dirtyReferenceScanLimit?: number;
  /** Live claim owner that must never be reset as stale during repair. */
  activeClaimOwner?: string;
  /** Live daemon instance prefixes (`<pid>:<uuid>`) whose claims must never be reset. */
  activeClaimOwnerPrefixes?: readonly string[];
  /** Reset owner-stamped running jobs not matching active prefixes back to `pending` (daemon startup only). */
  releaseClaimedOnOpen?: boolean;
  /** When true, time-based stale-running cleanup only resets legacy unowned (`claim_owner IS NULL`) rows. */
  onlyUnownedStaleRunning?: boolean;
}

export interface MaterializationRepairStats {
  staleRunningReset: number;
  dirtyPendingRefsCleared: number;
  pollutedFallbackArchived: number;
  failedJobsPruned: number;
}

const DEFAULT_STALE_RUNNING_JOB_MS = 10 * 60_000;
const DEFAULT_FAILED_JOB_RETAIN_PER_TARGET = 20;
const DEFAULT_FAILED_JOB_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function isPollutedFallbackProjection(row: { summary: string; content_json: string }): boolean {
  const content = parseJson<Record<string, unknown>>(row.content_json, {});
  const compressionFromSdk = content.compressionFromSdk;
  const fromSdkFalse = compressionFromSdk === false || compressionFromSdk === 0;
  const compressionModel = typeof content.compressionModel === 'string' ? content.compressionModel : '';
  const compressionBackend = typeof content.compressionBackend === 'string' ? content.compressionBackend : '';
  return row.summary.includes('Structured summary unavailable')
    || row.summary.includes('--- Updated ---')
    || (fromSdkFalse && (compressionModel === 'local-fallback' || compressionBackend === 'none'))
    || isLegacyRawTranscriptProjection(row.summary, content);
}

const RAW_TRANSCRIPT_PREFIX_RE = /^(assistant\.(?:turn|text|thinking)|user\.(?:turn|message)|tool\.(?:call|result)|system\.(?:event|message)|decision|constraint|preference):\s/m;

function isLegacyRawTranscriptProjection(summary: string, content: Record<string, unknown>): boolean {
  const trimmed = summary.trimStart();
  if (!RAW_TRANSCRIPT_PREFIX_RE.test(trimmed)) return false;
  if (trimmed.startsWith('## ')) return false;
  const hasCompressionProvenance =
    Object.prototype.hasOwnProperty.call(content, 'compressionFromSdk')
    || Object.prototype.hasOwnProperty.call(content, 'compressionBackend')
    || Object.prototype.hasOwnProperty.call(content, 'compressionModel');
  if (hasCompressionProvenance) return false;
  return content.targetKind === 'session' || content.targetKind === 'project';
}

function repairMaterializationStateForDb(
  database: DatabaseSyncInstance,
  options: MaterializationRepairOptions = {},
): MaterializationRepairStats {
  // Repair mutates projection status/job visibility.  Invalidate the bounded
  // panel/search snapshot before doing any work so callers cannot observe a
  // pre-repair active row after it has been archived.
  clearPanelReadCache();
  const now = options.now ?? Date.now();
  const staleRunningMs = options.staleRunningMs ?? DEFAULT_STALE_RUNNING_JOB_MS;
  const failedJobsRetainPerTarget = Math.max(0, options.failedJobsRetainPerTarget ?? DEFAULT_FAILED_JOB_RETAIN_PER_TARGET);
  const failedJobRetentionMs = Math.max(0, options.failedJobRetentionMs ?? DEFAULT_FAILED_JOB_RETENTION_MS);
  const pollutedScanLimit = options.pollutedScanLimit === undefined
    ? undefined
    : Math.max(1, Math.min(1000, Math.floor(options.pollutedScanLimit)));
  const dirtyReferenceScanLimit = options.dirtyReferenceScanLimit === undefined
    ? undefined
    : Math.max(1, Math.min(1000, Math.floor(options.dirtyReferenceScanLimit)));

  let releasedOrphanedClaimed = 0;
  if (options.releaseClaimedOnOpen) {
    releasedOrphanedClaimed = releaseOrphanedRunningContextJobsForDb(
      database,
      options.activeClaimOwnerPrefixes,
      now,
      options.activeClaimOwner,
    );
  }

  const staleCutoff = now - staleRunningMs;
  const activePrefixes = normalizeActiveClaimPrefixes(options.activeClaimOwnerPrefixes);
  const staleConditions: string[] = [
    "status = 'running'",
    "job_type IN ('materialize_session', 'materialize_project')",
    'updated_at < ?',
  ];
  const staleParams: Array<string | number> = [now, staleCutoff];
  if (options.onlyUnownedStaleRunning) {
    staleConditions.push('claim_owner IS NULL');
  }
  if (options.activeClaimOwner) {
    staleConditions.push('(claim_owner IS NULL OR claim_owner <> ?)');
    staleParams.push(options.activeClaimOwner);
  }
  for (const prefix of activePrefixes) {
    const stem = `${prefix}:`;
    staleConditions.push('(claim_owner IS NULL OR substr(claim_owner, 1, length(?)) <> ?)');
    staleParams.push(stem, stem);
  }
  const staleRunningResult = database.prepare(`
    UPDATE context_jobs
    SET status = 'materialization_failed',
        updated_at = ?,
        claim_owner = NULL,
        error = COALESCE(error, 'stale running materialization job reset on daemon startup/repair')
    WHERE ${staleConditions.join('\n      AND ')}
  `).run(...staleParams) as { changes?: number };

  const dirtyRows = database.prepare(`
    SELECT d.target_key, d.pending_job_id, j.status
    FROM context_dirty_targets d
    LEFT JOIN context_jobs j ON j.id = d.pending_job_id
    WHERE d.pending_job_id IS NOT NULL
    ${dirtyReferenceScanLimit === undefined ? '' : 'LIMIT ?'}
  `).all(...(dirtyReferenceScanLimit === undefined ? [] : [dirtyReferenceScanLimit])) as Array<{ target_key: string; pending_job_id: string | null; status: string | null }>;
  let dirtyPendingRefsCleared = 0;
  const clearDirtyStmt = database.prepare('UPDATE context_dirty_targets SET pending_job_id = NULL WHERE target_key = ?');
  for (const row of dirtyRows) {
    if (row.status === 'pending' || row.status === 'running') continue;
    clearDirtyStmt.run(row.target_key);
    dirtyPendingRefsCleared += 1;
  }

  const pollutedRows = database.prepare(`
    SELECT id, summary, content_json
    FROM context_processed_local
    WHERE status = 'active'
    ${pollutedScanLimit === undefined ? '' : 'LIMIT ?'}
  `).all(...(pollutedScanLimit === undefined ? [] : [pollutedScanLimit])) as Array<{ id: string; summary: string; content_json: string }>;
  const pollutedIds = pollutedRows
    .filter(isPollutedFallbackProjection)
    .map((row) => row.id);
  let pollutedFallbackArchived = 0;
  if (pollutedIds.length > 0) {
    const placeholders = pollutedIds.map(() => '?').join(', ');
    const archiveResult = database.prepare(`
      UPDATE context_processed_local
      SET status = 'archived'
      WHERE id IN (${placeholders}) AND status = 'active'
    `).run(...pollutedIds) as { changes?: number };
    removeProjectionIdsFromReplicationState(database, pollutedIds);
    pollutedFallbackArchived = archiveResult.changes ?? 0;
  }

  const failedRows = database.prepare(`
    SELECT id, target_key, job_type, updated_at
    FROM context_jobs
    WHERE status = 'materialization_failed'
      AND job_type IN ('materialize_session', 'materialize_project')
    ORDER BY target_key ASC, job_type ASC, updated_at DESC
  `).all() as Array<{ id: string; target_key: string; job_type: string; updated_at: number }>;
  const failedCutoff = now - failedJobRetentionMs;
  const seenByTarget = new Map<string, number>();
  const deleteIds: string[] = [];
  for (const row of failedRows) {
    const key = `${row.target_key}\u0000${row.job_type}`;
    const seen = seenByTarget.get(key) ?? 0;
    seenByTarget.set(key, seen + 1);
    if (seen < failedJobsRetainPerTarget && row.updated_at >= failedCutoff) continue;
    deleteIds.push(row.id);
  }
  let failedJobsPruned = 0;
  if (deleteIds.length > 0) {
    const chunkSize = 500;
    for (let i = 0; i < deleteIds.length; i += chunkSize) {
      const chunk = deleteIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const result = database.prepare(`DELETE FROM context_jobs WHERE id IN (${placeholders})`).run(...chunk) as { changes?: number };
      failedJobsPruned += result.changes ?? 0;
    }
  }

  internalSetContextMeta(database, 'last_materialization_repair_at', String(now));
  return {
    staleRunningReset: releasedOrphanedClaimed + (staleRunningResult.changes ?? 0),
    dirtyPendingRefsCleared,
    pollutedFallbackArchived,
    failedJobsPruned,
  };
}

export function repairMaterializationState(options: MaterializationRepairOptions = {}): MaterializationRepairStats {
  return repairMaterializationStateForDb(ensureDb(), options);
}

export function resetContextStoreForTests(): void {
  if (archiveBackfillTimer) {
    clearTimeout(archiveBackfillTimer);
  }
  archiveBackfillTimer = null;
  archiveBackfillScheduledForPath = null;
  resetArchiveBackfillSchedulingForTests();
  if (db) {
    turnUsageSyncBackfillState.delete(db);
    db.close();
  }
  db = null;
  currentDbPath = null;
  stagedReconciledForPath = null;
  materializationRepairRanForPath = null;
  clearPanelReadCache();
}


/**
 * Transaction-free body of {@link archiveEventsForMaterialization}: archives
 * `events` directly on `database` with NO BEGIN/COMMIT/ensureDb. The caller
 * MUST run this inside a transaction.
 */
export function archiveEventsForMaterializationForDb(database: DatabaseSyncInstance, events: LocalContextEvent[], archivedAt: number): void {
  if (events.length === 0) return;
  // Content / metadata stay byte-identical to the first archive write per the
  // foundations spec ("archive content is byte-identical to original event
  // content"). `token_count` is the only field that may legitimately change
  // between writes — for example if `countTokens()` is upgraded — so we
  // refresh it on conflict while leaving the rest untouched.
  // (memory-system-1.1-foundations P6)
  const stmt = database.prepare(`
    INSERT INTO context_event_archive (
      id, namespace_key, target_key, event_type, content, metadata_json, created_at, archived_at, token_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET token_count = excluded.token_count
  `);
  for (const event of events) {
    const content = event.content ?? '';
    stmt.run(
      event.id,
      serializeContextNamespace(event.target.namespace),
      serializeContextTarget(event.target),
      event.eventType,
      content,
      JSON.stringify(event.metadata ?? null),
      event.createdAt,
      archivedAt,
      countTokensFallback(content),
    );
  }
}

export function archiveEventsForMaterialization(events: LocalContextEvent[], archivedAt = Date.now()): void {
  if (events.length === 0) return;
  const database = ensureDb();
  database.exec('BEGIN IMMEDIATE');
  try {
    archiveEventsForMaterializationForDb(database, events, archivedAt);
    database.exec('COMMIT');
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch { /* ignore */ }
    incrementCounter('mem.startup.silent_failure', { source: 'archive-events' });
    warnOncePerHour('mem.startup.silent_failure.archive-events', { error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}

function archiveRowToEvent(row: Record<string, unknown>): LocalContextEvent {
  return {
    id: String(row.id),
    target: parseTargetKey(String(row.target_key)),
    eventType: String(row.event_type),
    content: String(row.content),
    metadata: parseJson<Record<string, unknown> | null>(row.metadata_json, null) ?? undefined,
    createdAt: Number(row.created_at),
  };
}

export function getArchivedEvent(id: string): LocalContextEvent | undefined {
  const database = ensureDb();
  const row = database.prepare('SELECT * FROM context_event_archive WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? archiveRowToEvent(row) : undefined;
}

export function listArchivedEventsForTarget(target: ContextTargetRef, since = 0, limit = 200): LocalContextEvent[] {
  const database = ensureDb();
  const targetKey = serializeContextTarget(target);
  const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
  const rows = database.prepare(`
    SELECT * FROM context_event_archive
    WHERE target_key = ? AND created_at > ?
    ORDER BY created_at DESC
    LIMIT ?
  `).all(targetKey, since, safeLimit) as Array<Record<string, unknown>>;
  return rows.reverse().map(archiveRowToEvent);
}

export function insertProjectionSources(projectionId: string, eventIds: string[]): void {
  const database = ensureDb();
  database.exec('BEGIN IMMEDIATE');
  try {
    const stmt = database.prepare('INSERT OR IGNORE INTO context_projection_sources (projection_id, event_id) VALUES (?, ?)');
    for (const eventId of normalizeSourceEventIds(eventIds)) {
      stmt.run(projectionId, eventId);
    }
    database.exec('COMMIT');
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}

export function pruneArchive(retentionDays: number, now = Date.now()): { deleted: number } {
  if (retentionDays === -1) return { deleted: 0 };
  // Defense-in-depth against an out-of-domain `archiveRetentionDays`. The
  // `.imc/memory.yaml` loader normally clamps invalid values to the default,
  // but a direct caller (test, future scheduler) MUST NOT be able to wipe
  // every uncited archive row by passing `0` or a negative non-sentinel value.
  // (memory-system-1.1-foundations P1)
  if (!Number.isFinite(retentionDays) || retentionDays < 1) {
    incrementCounter('mem.config.invalid_value', { field: 'archiveRetentionDays' });
    warnOncePerHour('memory_config_invalid_retention', {
      retentionDays,
      action: 'skipped sweep',
    });
    return { deleted: 0 };
  }
  const database = ensureDb();
  const cutoff = now - retentionDays * 86_400_000;
  const result = database.prepare(`
    DELETE FROM context_event_archive
    WHERE archived_at < ?
      AND id NOT IN (SELECT event_id FROM context_projection_sources)
  `).run(cutoff) as { changes?: number };
  internalSetContextMeta(database, 'last_archive_sweep_at', String(now), now);
  return { deleted: result.changes ?? 0 };
}

/**
 * Completed materialization jobs are historical bookkeeping, not an archive
 * of user context.  Keep them under the same retention window as the event
 * archive so a busy installation cannot grow this table without bound.  The
 * status/type/updated index makes the daily sweep proportional to rows that
 * are eligible for deletion rather than the whole job table.
 */
export function pruneCompletedMaterializationJobs(retentionDays: number, now = Date.now()): { deleted: number } {
  if (retentionDays === -1) return { deleted: 0 };
  if (!Number.isFinite(retentionDays) || retentionDays < 1) return { deleted: 0 };
  const database = ensureDb();
  const cutoff = now - retentionDays * 86_400_000;
  const result = database.prepare(`
    DELETE FROM context_jobs
    WHERE status = 'completed'
      AND job_type IN ('materialize_session', 'materialize_project')
      AND updated_at < ?
  `).run(cutoff) as { changes?: number };
  return { deleted: result.changes ?? 0 };
}

export function pruneArchiveIfDue(retentionDays: number, now = Date.now()): { deleted: number; skipped: boolean } {
  if (retentionDays === -1) return { deleted: 0, skipped: true };
  if (!Number.isFinite(retentionDays) || retentionDays < 1) {
    incrementCounter('mem.config.invalid_value', { field: 'archiveRetentionDays' });
    warnOncePerHour('memory_config_invalid_retention', {
      retentionDays,
      action: 'skipped due-check',
    });
    return { deleted: 0, skipped: true };
  }
  const database = ensureDb();
  const lastRaw = internalGetContextMeta(database, 'last_archive_sweep_at');
  const last = lastRaw ? Number(lastRaw) : Number.NaN;
  if (Number.isFinite(last) && now - last < 86_400_000) return { deleted: 0, skipped: true };
  const archive = pruneArchive(retentionDays, now);
  pruneCompletedMaterializationJobs(retentionDays, now);
  return { ...archive, skipped: false };
}

// ── Compression-run telemetry ────────────────────────────────────────────────
//
// Persisted log of every compressWithSdk() call so operators can later run
// queries like:
//
//   -- which sessions burn the most input tokens
//   SELECT session_name, sum(input_tokens) AS total
//   FROM context_compression_runs WHERE created_at > ? GROUP BY session_name
//   ORDER BY total DESC LIMIT 10;
//
//   -- compression ratio per backend
//   SELECT backend, model, count(*), avg(output_tokens*1.0/input_tokens)
//   FROM context_compression_runs WHERE input_tokens > 0 GROUP BY backend, model;
//
//   -- failover frequency
//   SELECT backend, used_backup, outcome, count(*)
//   FROM context_compression_runs GROUP BY backend, used_backup, outcome;
//
// Inserts are best-effort: a recording failure MUST NOT break the
// compression caller. Retention follows the same `archiveRetentionDays`
// knob as `context_event_archive` (sentinel `last_compression_run_sweep_at`).

export type CompressionRunOutcome = 'success' | 'fallback' | 'admission_closed' | 'error' | 'noop';

export interface CompressionRunRecord {
  /** Unix ms when the row is inserted (defaults to now). */
  createdAt?: number;
  backend: string;
  model: string;
  usedBackup: boolean;
  fromSdk: boolean;
  /** Optional context — null when the call is a master summary spanning many. */
  namespaceKey?: string | null;
  targetKind?: string | null;
  sessionName?: string | null;
  trigger?: string | null;
  /** Compression mode the caller passed to compressWithSdk. */
  mode?: 'auto' | 'manual' | null;
  eventCount: number;
  inputTokens: number;
  outputTokens: number;
  targetTokens: number;
  durationMs: number;
  outcome: CompressionRunOutcome;
  /** Classified compression error code when outcome ≠ 'success'. */
  errorCode?: string | null;
  /** Truncated last error message (max 500 chars at insert time). */
  errorMessage?: string | null;
  /** Linked projection id when the run produced a durable projection. */
  projectionId?: string | null;
}

export function recordCompressionRun(input: CompressionRunRecord): void {
  // Hard-bound the error message so a runaway provider error never bloats
  // the table. Slice on the insert side as defense-in-depth — the caller
  // is supposed to slice too, but we don't trust that.
  const errMsg = input.errorMessage ? input.errorMessage.slice(0, 500) : null;
  try {
    const database = ensureDb();
    database.prepare(`
      INSERT INTO context_compression_runs (
        created_at, backend, model, used_backup, from_sdk,
        namespace_key, target_kind, session_name, trigger, mode,
        event_count, input_tokens, output_tokens, target_tokens, duration_ms,
        outcome, error_code, error_message, projection_id
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?
      )
    `).run(
      input.createdAt ?? Date.now(),
      input.backend,
      input.model,
      input.usedBackup ? 1 : 0,
      input.fromSdk ? 1 : 0,
      input.namespaceKey ?? null,
      input.targetKind ?? null,
      input.sessionName ?? null,
      input.trigger ?? null,
      input.mode ?? null,
      input.eventCount,
      input.inputTokens,
      input.outputTokens,
      input.targetTokens,
      input.durationMs,
      input.outcome,
      input.errorCode ?? null,
      errMsg,
      input.projectionId ?? null,
    );
  } catch (err) {
    // Never break compression because of telemetry — log + counter only.
    incrementCounter('mem.compression_run.record_failed', {});
    warnOncePerHour('mem.compression_run.record_failed', {
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

export interface CompressionRunSummary {
  /** Number of rows scanned (within the optional time window). */
  total: number;
  /** Aggregate input/output token sums per backend+model. */
  byBackendModel: Array<{
    backend: string;
    model: string;
    runs: number;
    inputTokens: number;
    outputTokens: number;
    totalDurationMs: number;
    successes: number;
    fallbacks: number;
    errors: number;
  }>;
}

export function summarizeCompressionRuns(input: { since?: number; until?: number } = {}): CompressionRunSummary {
  const database = ensureDb();
  const since = input.since ?? 0;
  const until = input.until ?? Date.now();
  const totalRow = database.prepare(`
    SELECT count(*) AS n FROM context_compression_runs
    WHERE created_at >= ? AND created_at <= ?
  `).get(since, until) as { n: number };
  const rows = database.prepare(`
    SELECT
      backend,
      model,
      count(*)                                                AS runs,
      coalesce(sum(input_tokens), 0)                          AS input_tokens,
      coalesce(sum(output_tokens), 0)                         AS output_tokens,
      coalesce(sum(duration_ms), 0)                           AS total_duration_ms,
      coalesce(sum(CASE WHEN outcome = 'success'  THEN 1 ELSE 0 END), 0) AS successes,
      coalesce(sum(CASE WHEN outcome = 'fallback' THEN 1 ELSE 0 END), 0) AS fallbacks,
      coalesce(sum(CASE WHEN outcome = 'error'    THEN 1 ELSE 0 END), 0) AS errors
    FROM context_compression_runs
    WHERE created_at >= ? AND created_at <= ?
    GROUP BY backend, model
    ORDER BY input_tokens DESC
  `).all(since, until) as Array<{
    backend: string; model: string; runs: number;
    input_tokens: number; output_tokens: number; total_duration_ms: number;
    successes: number; fallbacks: number; errors: number;
  }>;
  return {
    total: totalRow?.n ?? 0,
    byBackendModel: rows.map((r) => ({
      backend: r.backend,
      model: r.model,
      runs: r.runs,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      totalDurationMs: r.total_duration_ms,
      successes: r.successes,
      fallbacks: r.fallbacks,
      errors: r.errors,
    })),
  };
}

export function pruneCompressionRuns(retentionDays: number, now = Date.now()): { deleted: number } {
  if (retentionDays === -1) return { deleted: 0 };
  if (!Number.isFinite(retentionDays) || retentionDays < 1) {
    incrementCounter('mem.config.invalid_value', { field: 'archiveRetentionDays' });
    return { deleted: 0 };
  }
  const database = ensureDb();
  const cutoff = now - retentionDays * 86_400_000;
  const result = database.prepare(
    'DELETE FROM context_compression_runs WHERE created_at < ?',
  ).run(cutoff) as { changes?: number };
  internalSetContextMeta(database, 'last_compression_run_sweep_at', String(now), now);
  return { deleted: result.changes ?? 0 };
}

// ── Per-turn SDK token usage telemetry ───────────────────────────────────────
//
// Mirrors `context_compression_runs` but for the user-facing SDK turns
// (claude-code-sdk, codex-sdk, qwen, gemini-sdk, copilot-sdk, cursor-headless).
// Hooked from the timeline emitter so every `usage.update` event with token
// fields lands here too — operators get JSONL history (existing) + structured
// SQLite analytics (new) without each provider needing its own recording call.

export interface TurnUsageRecord {
  /** Unix ms when the row is inserted (defaults to now). */
  createdAt?: number;
  /** Session name the turn belongs to. */
  sessionName: string;
  /** Transport agent type, e.g. 'claude-code-sdk' / 'codex-sdk'. Optional
   *  because some emitters (e.g. usage.update from `command-handler.ts`
   *  on model switch) only know `model`. */
  agentType?: string | null;
  provider?: string | null;
  model?: string | null;
  sessionKind?: UsageSessionKind;
  parentSessionName?: string | null;
  metadataCompleteness?: UsageMetadataCompleteness;
  inputTokens?: number;
  cacheTokens?: number;
  outputTokens?: number;
  contextWindow?: number | null;
  costUsd?: number | null;
  /** Idempotency key. Pass the timeline event's `eventId` to make this row
   *  unique per `(session_name, event_id)`. Without it, daemon restart +
   *  JSONL history replay (gemini-watcher's deterministic stableId, the
   *  jsonl-watcher final-usage emit) inflate SUM(input_tokens) by N× per
   *  restart. The UNIQUE partial index `uq_turn_usage_event` swallows the
   *  duplicates via INSERT OR IGNORE; legacy rows with NULL event_id are
   *  unaffected. */
  eventId?: string | null;
}

export interface TurnUsageSyncRecord {
  turnUsageRowid: number;
  usageAuthorityId: string;
  usageFactId: string;
  payloadHash: string;
  syncStatus: UsageSyncStatus;
  retryCount: number;
  nextAttemptAtMs: number | null;
  lastAttemptAtMs: number | null;
  syncedAtMs: number | null;
  lastErrorReason: string | null;
  terminalReason: string | null;
  metadataCompleteness: UsageMetadataCompleteness;
  createdAtMs: number;
  updatedAtMs: number;
  fact: UsageFact;
}

export interface TurnUsageSyncResultInput {
  usageFactId: string;
  status: UsageFactStatus;
  reason?: string | null;
}

export interface TurnUsageSyncRequestFailureInput {
  usageFactIds: string[];
  retryable: boolean;
  reason: string;
  nextAttemptAtMs?: number | null;
  now?: number;
}

const USAGE_AUTHORITY_META_KEY = 'usage_authority_id';
const TERMINAL_USAGE_SYNC_STATUSES = new Set<UsageSyncStatus>([
  'accepted',
  'duplicate',
  'conflict_terminal',
  'invalid_terminal',
  'too_old_terminal',
  'clock_skew_terminal',
  'local_pruned_unsynced',
]);
const PROTECTED_USAGE_SYNC_STATUSES = new Set<UsageSyncStatus>([
  'pending',
  'retryable_failed',
  'in_flight',
]);
export const DEFAULT_USAGE_SYNC_IN_FLIGHT_LEASE_MS = 5 * 60 * 1000;

export function getOrCreateUsageAuthorityId(): string {
  const database = ensureDb();
  const existing = internalGetContextMeta(database, USAGE_AUTHORITY_META_KEY);
  if (existing) return existing;
  const id = `usage-authority-${randomUUID()}`;
  internalSetContextMeta(database, USAGE_AUTHORITY_META_KEY, id);
  return id;
}

function getOrCreateUsageAuthorityIdForDb(database: DatabaseSyncInstance, now = Date.now()): string {
  const existing = internalGetContextMeta(database, USAGE_AUTHORITY_META_KEY);
  if (existing) return existing;
  const id = `usage-authority-${randomUUID()}`;
  internalSetContextMeta(database, USAGE_AUTHORITY_META_KEY, id, now);
  return id;
}

function buildUsageFactFromRow(row: {
  id: number;
  created_at: number;
  session_name: string;
  session_kind: string | null;
  parent_session_name: string | null;
  metadata_completeness: string | null;
  provider: string | null;
  agent_type: string | null;
  model: string | null;
  input_tokens: number;
  cache_tokens: number;
  output_tokens: number;
  context_window: number | null;
  cost_usd_micros: number | null;
  event_id: string | null;
}, usageAuthorityId: string): UsageFact {
  const inputTokens = Math.max(0, Math.trunc(row.input_tokens ?? 0));
  const cacheTokens = Math.max(0, Math.trunc(row.cache_tokens ?? 0));
  const outputTokens = Math.max(0, Math.trunc(row.output_tokens ?? 0));
  const sessionKind: UsageSessionKind = row.session_kind === 'sub' ? 'sub' : 'main';
  const metadataCompleteness: UsageMetadataCompleteness = row.metadata_completeness === 'complete' ? 'complete' : 'partial';
  return {
    usageFactId: `usage:${usageAuthorityId}:${row.id}`,
    createdAtMs: row.created_at,
    sessionName: row.session_name,
    sessionKind,
    parentSessionName: row.parent_session_name ?? null,
    metadataCompleteness,
    provider: row.provider ?? null,
    agentType: row.agent_type ?? null,
    model: row.model ?? null,
    inputTokens,
    cacheTokens,
    outputTokens,
    totalTokens: computeTotalTokens(inputTokens, cacheTokens, outputTokens),
    contextWindow: row.context_window ?? null,
    costUsdMicros: row.cost_usd_micros ?? null,
    sourceEventId: row.event_id ?? null,
  };
}

function readTurnUsageRow(database: DatabaseSyncInstance, rowid: number): Parameters<typeof buildUsageFactFromRow>[0] | null {
  return database.prepare(`
    SELECT
      id,
      created_at,
      session_name,
      session_kind,
      parent_session_name,
      metadata_completeness,
      provider,
      agent_type,
      model,
      input_tokens,
      cache_tokens,
      output_tokens,
      context_window,
      cost_usd_micros,
      event_id
    FROM context_turn_usage
    WHERE id = ?
  `).get(rowid) as Parameters<typeof buildUsageFactFromRow>[0] | undefined ?? null;
}

function ensureTurnUsageSyncMetadataForDb(database: DatabaseSyncInstance, rowid: number, now = Date.now()): TurnUsageSyncRecord | null {
  const row = readTurnUsageRow(database, rowid);
  if (!row) return null;
  const usageAuthorityId = getOrCreateUsageAuthorityIdForDb(database, now);
  const fact = buildUsageFactFromRow(row, usageAuthorityId);
  const payloadHash = createCanonicalUsagePayloadHash(fact);
  database.prepare(`
    INSERT INTO context_turn_usage_sync (
      turn_usage_rowid,
      usage_authority_id,
      usage_fact_id,
      payload_hash,
      sync_status,
      retry_count,
      next_attempt_at_ms,
      metadata_completeness,
      created_at_ms,
      updated_at_ms
    ) VALUES (?, ?, ?, ?, 'pending', 0, NULL, ?, ?, ?)
    ON CONFLICT(turn_usage_rowid) DO UPDATE SET
      usage_authority_id = excluded.usage_authority_id,
      usage_fact_id = excluded.usage_fact_id,
      payload_hash = excluded.payload_hash,
      metadata_completeness = excluded.metadata_completeness,
      updated_at_ms = excluded.updated_at_ms,
      -- If the fact's payload changed (a turn's usage was revised), re-open it
      -- for sync so the new value uploads. Unchanged payload → keep the current
      -- status (a synced/'accepted' row stays terminal → idempotent, no re-send).
      -- usage_fact_id is stable per row, so the server updates the same fact.
      sync_status = CASE WHEN context_turn_usage_sync.payload_hash <> excluded.payload_hash
        THEN 'pending' ELSE context_turn_usage_sync.sync_status END,
      retry_count = CASE WHEN context_turn_usage_sync.payload_hash <> excluded.payload_hash
        THEN 0 ELSE context_turn_usage_sync.retry_count END,
      next_attempt_at_ms = CASE WHEN context_turn_usage_sync.payload_hash <> excluded.payload_hash
        THEN NULL ELSE context_turn_usage_sync.next_attempt_at_ms END
  `).run(
    rowid,
    usageAuthorityId,
    fact.usageFactId,
    payloadHash,
    fact.metadataCompleteness,
    fact.createdAtMs,
    now,
  );
  return readTurnUsageSyncRecordForDb(database, rowid);
}

export function ensureTurnUsageSyncMetadata(rowid: number): TurnUsageSyncRecord | null {
  return ensureTurnUsageSyncMetadataForDb(ensureDb(), rowid);
}

function readTurnUsageSyncRecordForDb(database: DatabaseSyncInstance, rowid: number): TurnUsageSyncRecord | null {
  const row = database.prepare(`
    SELECT
      s.turn_usage_rowid,
      s.usage_authority_id,
      s.usage_fact_id,
      s.payload_hash,
      s.sync_status,
      s.retry_count,
      s.next_attempt_at_ms,
      s.last_attempt_at_ms,
      s.synced_at_ms,
      s.last_error_reason,
      s.terminal_reason,
      s.metadata_completeness,
      s.created_at_ms,
      s.updated_at_ms,
      u.id,
      u.created_at,
      u.session_name,
      u.session_kind,
      u.parent_session_name,
      u.provider,
      u.agent_type,
      u.model,
      u.input_tokens,
      u.cache_tokens,
      u.output_tokens,
      u.context_window,
      u.cost_usd_micros,
      u.event_id
    FROM context_turn_usage_sync s
    JOIN context_turn_usage u ON u.id = s.turn_usage_rowid
    WHERE s.turn_usage_rowid = ?
  `).get(rowid) as {
    turn_usage_rowid: number;
    usage_authority_id: string;
    usage_fact_id: string;
    payload_hash: string;
    sync_status: UsageSyncStatus;
    retry_count: number;
    next_attempt_at_ms: number | null;
    last_attempt_at_ms: number | null;
    synced_at_ms: number | null;
    last_error_reason: string | null;
    terminal_reason: string | null;
    metadata_completeness: UsageMetadataCompleteness;
    created_at_ms: number;
    updated_at_ms: number;
    id: number;
    created_at: number;
    session_name: string;
    session_kind: string | null;
    parent_session_name: string | null;
    provider: string | null;
    agent_type: string | null;
    model: string | null;
    input_tokens: number;
    cache_tokens: number;
    output_tokens: number;
    context_window: number | null;
    cost_usd_micros: number | null;
    event_id: string | null;
  } | undefined;
  if (!row) return null;
  const fact = buildUsageFactFromRow({
    id: row.id,
    created_at: row.created_at,
    session_name: row.session_name,
    session_kind: row.session_kind,
    parent_session_name: row.parent_session_name,
    metadata_completeness: row.metadata_completeness,
    provider: row.provider,
    agent_type: row.agent_type,
    model: row.model,
    input_tokens: row.input_tokens,
    cache_tokens: row.cache_tokens,
    output_tokens: row.output_tokens,
    context_window: row.context_window,
    cost_usd_micros: row.cost_usd_micros,
    event_id: row.event_id,
  }, row.usage_authority_id);
  return {
    turnUsageRowid: row.turn_usage_rowid,
    usageAuthorityId: row.usage_authority_id,
    usageFactId: row.usage_fact_id,
    payloadHash: row.payload_hash,
    syncStatus: row.sync_status,
    retryCount: row.retry_count,
    nextAttemptAtMs: row.next_attempt_at_ms,
    lastAttemptAtMs: row.last_attempt_at_ms,
    syncedAtMs: row.synced_at_ms,
    lastErrorReason: row.last_error_reason,
    terminalReason: row.terminal_reason,
    metadataCompleteness: row.metadata_completeness,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
    fact,
  };
}

interface TurnUsageSyncBackfillState {
  complete: boolean;
  maxUsageId: number;
  dataVersion: number;
}

// Per-connection steady-state cache for usage-sync backfill. Keyed on the
// live DatabaseSync instance so closing/reopening automatically resets it, and
// fenced by `PRAGMA data_version` so external-connection writes invalidate it.
const turnUsageSyncBackfillState = new WeakMap<DatabaseSyncInstance, TurnUsageSyncBackfillState>();

function readDbDataVersion(database: DatabaseSyncInstance): number {
  return Number((database.prepare('PRAGMA data_version').get() as { data_version: number | bigint }).data_version);
}

export function backfillTurnUsageSyncMetadata(limit = 500): { backfilled: number } {
  const database = ensureDb();
  const newestUsage = database.prepare('SELECT id FROM context_turn_usage ORDER BY id DESC LIMIT 1').get() as { id: number } | undefined;
  const currentDataVersion = readDbDataVersion(database);
  if (!newestUsage) {
    turnUsageSyncBackfillState.set(database, {
      complete: true,
      maxUsageId: 0,
      dataVersion: currentDataVersion,
    });
    return { backfilled: 0 };
  }
  const cached = turnUsageSyncBackfillState.get(database);
  const existingSync = database.prepare('SELECT turn_usage_rowid FROM context_turn_usage_sync WHERE turn_usage_rowid = ?').get(newestUsage.id);
  if (existingSync && cached?.complete && cached.dataVersion === currentDataVersion) {
    if (newestUsage.id !== cached.maxUsageId) {
      turnUsageSyncBackfillState.set(database, {
        complete: true,
        maxUsageId: newestUsage.id,
        dataVersion: currentDataVersion,
      });
    }
    return { backfilled: 0 };
  }
  // Cold start, PRAGMA data_version change, or missing newest sync: clear any stale
  // complete mark and directly probe for actual missing usage rows (never rely on
  // COUNT(*) equality, which can be masked by orphan sync rows when foreign_keys=OFF).
  turnUsageSyncBackfillState.delete(database);
  const boundedLimit = Math.max(1, Math.min(5000, Math.trunc(limit)));
  const rows = database.prepare(`
    SELECT u.id
    FROM context_turn_usage u
    LEFT JOIN context_turn_usage_sync s ON s.turn_usage_rowid = u.id
    WHERE s.turn_usage_rowid IS NULL
    -- Newest-first: create sync metadata for the most RECENT unsynced turns
    -- first, so the current period reaches the server promptly and the older
    -- backlog fills in behind it (was ASC → recent data starved for hours).
    ORDER BY u.id DESC
    LIMIT ?
  `).all(boundedLimit) as Array<{ id: number }>;
  if (rows.length === 0) {
    turnUsageSyncBackfillState.set(database, {
      complete: true,
      maxUsageId: newestUsage.id,
      dataVersion: currentDataVersion,
    });
    return { backfilled: 0 };
  }
  let backfilled = 0;
  database.exec('BEGIN IMMEDIATE');
  try {
    for (const row of rows) {
      if (ensureTurnUsageSyncMetadataForDb(database, row.id)) {
        backfilled += 1;
      }
    }
    database.exec('COMMIT');
  } catch (error) {
    try {
      database.exec('ROLLBACK');
    } catch {
      // ignore rollback failure
    }
    turnUsageSyncBackfillState.delete(database);
    throw error;
  }
  return { backfilled };
}

export function recoverStaleTurnUsageSyncInFlight(input: { now?: number; leaseMs?: number } = {}): { recovered: number } {
  const database = ensureDb();
  const now = input.now ?? Date.now();
  const leaseMs = Math.max(1, Math.trunc(input.leaseMs ?? DEFAULT_USAGE_SYNC_IN_FLIGHT_LEASE_MS));
  const staleBefore = now - leaseMs;
  const result = database.prepare(`
    UPDATE context_turn_usage_sync
    SET sync_status = 'retryable_failed',
        next_attempt_at_ms = NULL,
        last_error_reason = 'in_flight_stale',
        updated_at_ms = ?
    WHERE sync_status = 'in_flight'
      AND COALESCE(last_attempt_at_ms, updated_at_ms, created_at_ms) <= ?
  `).run(now, staleBefore) as { changes?: number };
  return { recovered: result.changes ?? 0 };
}

export function selectTurnUsageSyncBatch(input: { limit?: number; now?: number; inFlightLeaseMs?: number } = {}): TurnUsageSyncRecord[] {
  const database = ensureDb();
  const limit = Math.max(1, Math.min(500, Math.trunc(input.limit ?? 100)));
  const now = input.now ?? Date.now();
  backfillTurnUsageSyncMetadata(limit);
  recoverStaleTurnUsageSyncInFlight({ now, leaseMs: input.inFlightLeaseMs });
  database.exec('BEGIN IMMEDIATE');
  try {
    const rows = database.prepare(`
      SELECT turn_usage_rowid
      FROM context_turn_usage_sync
      WHERE sync_status IN ('pending', 'retryable_failed')
        AND (next_attempt_at_ms IS NULL OR next_attempt_at_ms <= ?)
      -- Newest-first so live/recent turns upload immediately and never starve
      -- behind a large historical backlog. Idempotent: only 'pending'/
      -- 'retryable_failed' are ever selected — 'accepted' (and other terminal
      -- statuses) are excluded, so a synced row is never re-sent; the server
      -- additionally dedupes by (server_id, usage_fact_id).
      ORDER BY created_at_ms DESC, turn_usage_rowid DESC
      LIMIT ?
    `).all(now, limit) as Array<{ turn_usage_rowid: number }>;
    for (const row of rows) {
      database.prepare(`
        UPDATE context_turn_usage_sync
        SET sync_status = 'in_flight',
            last_attempt_at_ms = ?,
            updated_at_ms = ?
        WHERE turn_usage_rowid = ?
      `).run(now, now, row.turn_usage_rowid);
    }
    database.exec('COMMIT');
    return rows
      .map((row) => readTurnUsageSyncRecordForDb(database, row.turn_usage_rowid))
      .filter((row): row is TurnUsageSyncRecord => row !== null);
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

export function recordTurnUsageSyncResults(input: { results: TurnUsageSyncResultInput[]; now?: number }): { updated: number } {
  const database = ensureDb();
  const now = input.now ?? Date.now();
  let updated = 0;
  database.exec('BEGIN IMMEDIATE');
  try {
    for (const result of input.results) {
      const mapped = mapUsageFactStatusToSyncStatus(result.status);
      const runResult = database.prepare(`
        UPDATE context_turn_usage_sync
        SET sync_status = ?,
            synced_at_ms = CASE WHEN ? IN ('accepted', 'duplicate') THEN ? ELSE synced_at_ms END,
            terminal_reason = CASE WHEN ? NOT IN ('accepted', 'duplicate') THEN ? ELSE terminal_reason END,
            last_error_reason = ?,
            updated_at_ms = ?
        WHERE usage_fact_id = ?
      `).run(
        mapped,
        mapped,
        now,
        mapped,
        result.reason ?? result.status,
        result.reason ?? null,
        now,
        result.usageFactId,
      ) as { changes?: number };
      updated += runResult.changes ?? 0;
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  return { updated };
}

export function recordTurnUsageSyncRequestFailure(input: TurnUsageSyncRequestFailureInput): { updated: number } {
  const database = ensureDb();
  const now = input.now ?? Date.now();
  const status: UsageSyncStatus = input.retryable ? 'retryable_failed' : 'invalid_terminal';
  let updated = 0;
  database.exec('BEGIN IMMEDIATE');
  try {
    for (const usageFactId of input.usageFactIds) {
      const result = database.prepare(`
        UPDATE context_turn_usage_sync
        SET sync_status = ?,
            retry_count = CASE WHEN ? = 'retryable_failed' THEN retry_count + 1 ELSE retry_count END,
            next_attempt_at_ms = ?,
            last_error_reason = ?,
            terminal_reason = CASE WHEN ? = 'retryable_failed' THEN terminal_reason ELSE ? END,
            updated_at_ms = ?
        WHERE usage_fact_id = ?
      `).run(
        status,
        status,
        input.retryable ? input.nextAttemptAtMs ?? now + 60_000 : null,
        input.reason,
        status,
        input.reason,
        now,
        usageFactId,
      ) as { changes?: number };
      updated += result.changes ?? 0;
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  return { updated };
}

export function getTurnUsageSyncDiagnostics(now = Date.now()): UsagePrivacySafeDiagnostics {
  const database = ensureDb();
  const counts = database.prepare(`
    SELECT sync_status, count(*) AS count
    FROM context_turn_usage_sync
    GROUP BY sync_status
  `).all() as Array<{ sync_status: UsageSyncStatus; count: number }>;
  const byStatus = new Map(counts.map((row) => [row.sync_status, row.count]));
  const lagRow = database.prepare(`
    SELECT min(created_at_ms) AS oldest
    FROM context_turn_usage_sync
    WHERE sync_status IN ('pending', 'retryable_failed', 'in_flight')
  `).get() as { oldest: number | null } | undefined;
  const lastSuccessRow = database.prepare(`
    SELECT max(synced_at_ms) AS last_success
    FROM context_turn_usage_sync
    WHERE sync_status IN ('accepted', 'duplicate')
  `).get() as { last_success: number | null } | undefined;
  const lastErrorRow = database.prepare(`
    SELECT last_error_reason
    FROM context_turn_usage_sync
    WHERE last_error_reason IS NOT NULL
    ORDER BY updated_at_ms DESC
    LIMIT 1
  `).get() as { last_error_reason: string | null } | undefined;
  return {
    pendingCount: (byStatus.get('pending') ?? 0) + (byStatus.get('in_flight') ?? 0),
    retryCount: byStatus.get('retryable_failed') ?? 0,
    syncLagMs: typeof lagRow?.oldest === 'number' ? Math.max(0, now - lagRow.oldest) : 0,
    lastSuccessAtMs: lastSuccessRow?.last_success ?? undefined,
    acceptedCount: byStatus.get('accepted') ?? 0,
    duplicateCount: byStatus.get('duplicate') ?? 0,
    conflictCount: byStatus.get('conflict_terminal') ?? 0,
    invalidCount: (byStatus.get('invalid_terminal') ?? 0) + (byStatus.get('local_pruned_unsynced') ?? 0),
    tooOldCount: byStatus.get('too_old_terminal') ?? 0,
    clockSkewCount: byStatus.get('clock_skew_terminal') ?? 0,
    lastErrorReason: lastErrorRow?.last_error_reason ?? undefined,
  };
}

function mapUsageFactStatusToSyncStatus(status: UsageFactStatus): UsageSyncStatus {
  switch (status) {
    case 'accepted':
      return 'accepted';
    case 'duplicate':
      return 'duplicate';
    case 'conflict':
      return 'conflict_terminal';
    case 'invalid':
      return 'invalid_terminal';
    case 'too_old':
      return 'too_old_terminal';
    case 'clock_skew_too_far':
      return 'clock_skew_terminal';
  }
}

export function recordTurnUsage(input: TurnUsageRecord): void {
  // Skip rows that carry no token information at all — pure model-switch
  // events fire `usage.update` with only `{ model, contextWindow }` and would
  // pollute the analytics table without being useful for cost stats.
  const inputTokens = input.inputTokens ?? 0;
  const cacheTokens = input.cacheTokens ?? 0;
  const outputTokens = input.outputTokens ?? 0;
  if (inputTokens === 0 && cacheTokens === 0 && outputTokens === 0 && input.costUsd == null) {
    return;
  }
  let database: DatabaseSyncInstance | null = null;
  let inTransaction = false;
  try {
    database = ensureDb();
    const createdAt = input.createdAt ?? Date.now();
    const costUsdMicros = normalizeCostUsdMicros(input.costUsd ?? null);
    const sessionKind = input.sessionKind ?? 'main';
    const parentSessionName = input.parentSessionName ?? null;
    const metadataCompleteness = input.metadataCompleteness ?? (sessionKind === 'sub' && !parentSessionName ? 'partial' : 'complete');
    // Upsert on (session_name, event_id): a turn's FINAL usage can be re-emitted
    // with corrected/grown numbers (same eventId). Overwriting the mutable
    // fields — but NOT created_at — keeps the row current so the change re-syncs
    // (see ensureTurnUsageSyncMetadataForDb, which re-opens sync on a hash
    // change). A pure replay (identical values on restart) yields the same
    // payload hash and is therefore a no-op / idempotent. Rows without an
    // event_id don't match the partial unique index, so they always insert.
    database.exec('BEGIN IMMEDIATE');
    inTransaction = true;
    database.prepare(`
      INSERT INTO context_turn_usage (
        created_at, session_name, agent_type, model,
        input_tokens, cache_tokens, output_tokens, context_window, cost_usd, event_id,
        provider, session_kind, parent_session_name, metadata_completeness, cost_usd_micros
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_name, event_id) WHERE event_id IS NOT NULL DO UPDATE SET
        agent_type = excluded.agent_type,
        model = excluded.model,
        input_tokens = excluded.input_tokens,
        cache_tokens = excluded.cache_tokens,
        output_tokens = excluded.output_tokens,
        context_window = excluded.context_window,
        cost_usd = excluded.cost_usd,
        provider = excluded.provider,
        session_kind = excluded.session_kind,
        parent_session_name = excluded.parent_session_name,
        metadata_completeness = excluded.metadata_completeness,
        cost_usd_micros = excluded.cost_usd_micros
    `).run(
      createdAt,
      input.sessionName,
      input.agentType ?? null,
      input.model ?? null,
      inputTokens,
      cacheTokens,
      outputTokens,
      input.contextWindow ?? null,
      input.costUsd ?? null,
      input.eventId ?? null,
      input.provider ?? null,
      sessionKind,
      parentSessionName,
      metadataCompleteness,
      costUsdMicros,
    );
    let rowid: number | null = null;
    if (input.eventId) {
      const existing = database.prepare(
        'SELECT id FROM context_turn_usage WHERE session_name = ? AND event_id = ?',
      ).get(input.sessionName, input.eventId) as { id: number } | undefined;
      rowid = existing?.id ?? null;
    } else {
      const latest = database.prepare(
        'SELECT id FROM context_turn_usage WHERE session_name = ? ORDER BY id DESC LIMIT 1',
      ).get(input.sessionName) as { id: number } | undefined;
      rowid = latest?.id ?? null;
    }
    if (rowid == null || !ensureTurnUsageSyncMetadataForDb(database, rowid)) {
      throw new Error('Failed to persist turn usage sync metadata atomically');
    }
    database.exec('COMMIT');
    inTransaction = false;
  } catch (err) {
    if (database && inTransaction) {
      try {
        database.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
    }
    if (database) {
      turnUsageSyncBackfillState.delete(database);
    }
    // Never break the timeline emitter — log + counter only.
    incrementCounter('mem.turn_usage.record_failed', {});
    warnOncePerHour('mem.turn_usage.record_failed', {
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

type CodexCreditSnapshotRow = {
  captured_at: number;
  account_id: string | null;
  plan_type: string | null;
  balance: string;
  has_credits: number;
  unlimited: number;
  five_hour_left_percent: number | null;
  weekly_left_percent: number | null;
};

function codexCreditSnapshotFromRow(row: CodexCreditSnapshotRow): CodexCreditSnapshot {
  return {
    capturedAt: row.captured_at,
    ...(row.account_id ? { accountId: row.account_id } : {}),
    ...(row.plan_type ? { planType: row.plan_type } : {}),
    balance: row.balance,
    hasCredits: !!row.has_credits,
    unlimited: !!row.unlimited,
    ...(row.five_hour_left_percent != null ? { fiveHourLeftPercent: row.five_hour_left_percent } : {}),
    ...(row.weekly_left_percent != null ? { weeklyLeftPercent: row.weekly_left_percent } : {}),
  };
}

/**
 * Record one Codex pay-as-you-go credit-balance snapshot. Best-effort, like
 * `recordTurnUsage`: a recording failure MUST NOT throw into the caller's
 * quota-refresh hot path.
 *
 * Deduplicates against the single latest row — an unchanged
 * balance/hasCredits/unlimited triple (the common case: quota refreshes fire
 * far more often than the balance actually changes) is skipped so idle
 * periods don't spam identical rows on every refresh.
 */
export function recordCodexCreditSnapshot(
  input: Omit<CodexCreditSnapshot, 'capturedAt'> & { capturedAt?: number },
): void {
  try {
    const database = ensureDb();
    const capturedAt = input.capturedAt ?? Date.now();
    const latest = database.prepare(
      'SELECT balance, has_credits, unlimited FROM codex_credit_snapshots ORDER BY id DESC LIMIT 1',
    ).get() as { balance: string; has_credits: number; unlimited: number } | undefined;
    const unchanged = !!latest
      && latest.balance === input.balance
      && !!latest.has_credits === input.hasCredits
      && !!latest.unlimited === input.unlimited;
    if (unchanged) return;
    database.prepare(`
      INSERT INTO codex_credit_snapshots (
        captured_at, account_id, plan_type, balance, has_credits, unlimited,
        five_hour_left_percent, weekly_left_percent
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      capturedAt,
      input.accountId ?? null,
      input.planType ?? null,
      input.balance,
      input.hasCredits ? 1 : 0,
      input.unlimited ? 1 : 0,
      input.fiveHourLeftPercent ?? null,
      input.weeklyLeftPercent ?? null,
    );
  } catch (err) {
    incrementCounter('mem.codex_credit_snapshot.record_failed', {});
    warnOncePerHour('mem.codex_credit_snapshot.record_failed', {
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Most recent Codex credit-balance snapshots, newest first. */
export function listCodexCreditSnapshots(input: { limit?: number; sinceMs?: number } = {}): CodexCreditSnapshot[] {
  try {
    const database = ensureDb();
    const limit = Math.max(1, Math.min(
      CODEX_CREDIT_HISTORY_MAX_LIMIT,
      Math.trunc(input.limit ?? CODEX_CREDIT_HISTORY_DEFAULT_LIMIT),
    ));
    const rows = (input.sinceMs != null
      ? database.prepare(
        'SELECT * FROM codex_credit_snapshots WHERE captured_at >= ? ORDER BY captured_at DESC, id DESC LIMIT ?',
      ).all(input.sinceMs, limit)
      : database.prepare(
        'SELECT * FROM codex_credit_snapshots ORDER BY captured_at DESC, id DESC LIMIT ?',
      ).all(limit)) as CodexCreditSnapshotRow[];
    return rows.map(codexCreditSnapshotFromRow);
  } catch (err) {
    warnOncePerHour('mem.codex_credit_snapshot.list_failed', {
      err: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

export interface TurnUsageSummary {
  total: number;
  byAgentModel: Array<{
    agentType: string | null;
    model: string | null;
    turns: number;
    inputTokens: number;
    cacheTokens: number;
    outputTokens: number;
    costUsd: number | null;
  }>;
}

export function summarizeTurnUsage(input: { since?: number; until?: number; sessionName?: string } = {}): TurnUsageSummary {
  const database = ensureDb();
  const since = input.since ?? 0;
  const until = input.until ?? Date.now();
  const sessionFilter = input.sessionName ? ' AND session_name = ?' : '';
  const args: (string | number)[] = [since, until];
  if (input.sessionName) args.push(input.sessionName);

  const totalRow = database.prepare(
    `SELECT count(*) AS n FROM context_turn_usage
     WHERE created_at >= ? AND created_at <= ?${sessionFilter}`,
  ).get(...args) as { n: number } | undefined;

  const rows = database.prepare(
    `SELECT
        agent_type,
        model,
        count(*)                          AS turns,
        coalesce(sum(input_tokens), 0)    AS input_tokens,
        coalesce(sum(cache_tokens), 0)    AS cache_tokens,
        coalesce(sum(output_tokens), 0)   AS output_tokens,
        sum(cost_usd)                     AS cost_usd
      FROM context_turn_usage
      WHERE created_at >= ? AND created_at <= ?${sessionFilter}
      GROUP BY agent_type, model
      ORDER BY input_tokens + output_tokens DESC`,
  ).all(...args) as Array<{
    agent_type: string | null; model: string | null; turns: number;
    input_tokens: number; cache_tokens: number; output_tokens: number;
    cost_usd: number | null;
  }>;

  return {
    total: totalRow?.n ?? 0,
    byAgentModel: rows.map((r) => ({
      agentType: r.agent_type,
      model: r.model,
      turns: r.turns,
      inputTokens: r.input_tokens,
      cacheTokens: r.cache_tokens,
      outputTokens: r.output_tokens,
      costUsd: r.cost_usd,
    })),
  };
}

export function pruneTurnUsage(retentionDays: number, now = Date.now()): { deleted: number } {
  if (retentionDays === -1) return { deleted: 0 };
  if (!Number.isFinite(retentionDays) || retentionDays < 1) {
    incrementCounter('mem.config.invalid_value', { field: 'archiveRetentionDays' });
    return { deleted: 0 };
  }
  const database = ensureDb();
  const cutoff = now - retentionDays * 86_400_000;
  const result = database.prepare(
    `DELETE FROM context_turn_usage
     WHERE created_at < ?
       AND (
         id NOT IN (SELECT turn_usage_rowid FROM context_turn_usage_sync)
         OR id IN (
           SELECT turn_usage_rowid
           FROM context_turn_usage_sync
           WHERE sync_status IN (
             'accepted',
             'duplicate',
             'conflict_terminal',
             'invalid_terminal',
             'too_old_terminal',
             'clock_skew_terminal',
             'local_pruned_unsynced'
           )
         )
       )`,
  ).run(cutoff) as { changes?: number };
  internalSetContextMeta(database, 'last_turn_usage_sweep_at', String(now), now);
  return { deleted: result.changes ?? 0 };
}

export interface PinnedNote {
  id: string;
  namespaceKey: string;
  content: string;
  origin: MemoryOrigin;
  createdAt: number;
  updatedAt: number;
}

export interface ContextNamespaceRow {
  id: string;
  tenantId?: string;
  localTenant: string;
  scope: MemoryScope;
  userId?: string;
  rootSessionId?: string;
  sessionTreeId?: string;
  sessionId?: string;
  workspaceId?: string;
  projectId?: string;
  orgId?: string;
  key: string;
  visibility: 'private' | 'shared';
  createdAt: number;
  updatedAt: number;
}

export interface ContextObservationRow {
  id: string;
  namespaceId: string;
  scope: MemoryScope;
  class: ObservationClass;
  origin: MemoryOrigin;
  fingerprint: string;
  content: Record<string, unknown>;
  textHash: string;
  sourceEventIds: string[];
  projectionId?: string;
  state: ObservationState;
  confidence?: number;
  createdAt: number;
  updatedAt: number;
  promotedAt?: number;
}

export interface ObservationPromotionAuditRow {
  id: string;
  observationId: string;
  actorId: string;
  action: string;
  fromScope: MemoryScope;
  toScope: MemoryScope;
  reason?: string;
  createdAt: number;
}

const OBSERVATION_PROMOTION_ACTIONS = new Set(['web_ui_promote', 'cli_mem_promote', 'admin_api_promote']);

function namespaceRowFromDb(row: Record<string, unknown>): ContextNamespaceRow {
  const scope = String(row.scope);
  if (!isMemoryScope(scope)) throw new Error(`invalid stored namespace scope: ${scope}`);
  return {
    id: String(row.id),
    tenantId: typeof row.tenant_id === 'string' ? row.tenant_id : undefined,
    localTenant: String(row.local_tenant),
    scope,
    userId: typeof row.user_id === 'string' ? row.user_id : undefined,
    rootSessionId: typeof row.root_session_id === 'string' ? row.root_session_id : undefined,
    sessionTreeId: typeof row.session_tree_id === 'string' ? row.session_tree_id : undefined,
    sessionId: typeof row.session_id === 'string' ? row.session_id : undefined,
    workspaceId: typeof row.workspace_id === 'string' ? row.workspace_id : undefined,
    projectId: typeof row.project_id === 'string' ? row.project_id : undefined,
    orgId: typeof row.org_id === 'string' ? row.org_id : undefined,
    key: String(row.key),
    visibility: row.visibility === 'shared' ? 'shared' : 'private',
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function observationRowFromDb(row: Record<string, unknown>): ContextObservationRow {
  const scope = String(row.scope);
  if (!isMemoryScope(scope)) throw new Error(`invalid stored observation scope: ${scope}`);
  const observationClass = String(row.class);
  if (!isObservationClass(observationClass)) throw new Error(`invalid stored observation class: ${observationClass}`);
  const origin = String(row.origin);
  if (!isMemoryOrigin(origin)) throw new Error(`invalid stored observation origin: ${origin}`);
  const state = String(row.state);
  if (!isObservationState(state)) throw new Error(`invalid stored observation state: ${state}`);
  return {
    id: String(row.id),
    namespaceId: String(row.namespace_id),
    scope,
    class: observationClass,
    origin,
    fingerprint: String(row.fingerprint),
    content: parseJson<Record<string, unknown>>(row.content_json, {}),
    textHash: String(row.text_hash),
    sourceEventIds: parseJson<string[]>(row.source_event_ids_json, []),
    projectionId: typeof row.projection_id === 'string' ? row.projection_id : undefined,
    state,
    confidence: typeof row.confidence === 'number' ? row.confidence : undefined,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    promotedAt: typeof row.promoted_at === 'number' ? row.promoted_at : undefined,
  };
}

function auditRowFromDb(row: Record<string, unknown>): ObservationPromotionAuditRow {
  const fromScope = String(row.from_scope);
  const toScope = String(row.to_scope);
  if (!isMemoryScope(fromScope) || !isMemoryScope(toScope)) throw new Error('invalid stored promotion audit scope');
  return {
    id: String(row.id),
    observationId: String(row.observation_id),
    actorId: String(row.actor_id),
    action: String(row.action),
    fromScope,
    toScope,
    reason: typeof row.reason === 'string' ? row.reason : undefined,
    createdAt: Number(row.created_at),
  };
}

export function addPinnedNote(input: { namespaceKey: string; content: string; origin: MemoryOrigin; id?: string; now?: number }): PinnedNote {
  const database = ensureDb();
  const now = input.now ?? Date.now();
  const origin = requireExplicitMemoryOrigin(input.origin, 'pinned note');
  const note: PinnedNote = {
    id: input.id ?? randomUUID(),
    namespaceKey: input.namespaceKey,
    content: input.content,
    origin,
    createdAt: now,
    updatedAt: now,
  };
  database.prepare(`
    INSERT INTO context_pinned_notes (id, namespace_key, content, origin, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(note.id, note.namespaceKey, note.content, note.origin ?? null, note.createdAt, note.updatedAt);
  return note;
}

export function upsertPinnedNote(input: { namespaceKey: string; content: string; origin: MemoryOrigin; id?: string; now?: number }): PinnedNote {
  const database = ensureDb();
  const now = input.now ?? Date.now();
  const origin = requireExplicitMemoryOrigin(input.origin, 'pinned note');
  const id = input.id ?? randomUUID();
  const content = input.content.trim();
  if (!content) throw new Error('pinned note content is required');
  database.prepare(`
    INSERT INTO context_pinned_notes (id, namespace_key, content, origin, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      namespace_key = excluded.namespace_key,
      content = excluded.content,
      origin = excluded.origin,
      updated_at = excluded.updated_at
  `).run(id, input.namespaceKey, content, origin, now, now);
  const row = database.prepare('SELECT * FROM context_pinned_notes WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!row) throw new Error('failed to upsert pinned note');
  return {
    id: String(row.id),
    namespaceKey: String(row.namespace_key),
    content: String(row.content),
    origin: isMemoryOrigin(row.origin) ? row.origin : origin,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function removePinnedNote(id: string): boolean {
  const database = ensureDb();
  const result = database.prepare('DELETE FROM context_pinned_notes WHERE id = ?').run(id) as { changes?: number };
  return (result.changes ?? 0) > 0;
}

export function listPinnedNotes(namespaceKey: string): PinnedNote[] {
  const database = ensureDb();
  const rows = database.prepare('SELECT * FROM context_pinned_notes WHERE namespace_key = ? ORDER BY created_at ASC').all(namespaceKey) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    id: String(row.id),
    namespaceKey: String(row.namespace_key),
    content: String(row.content),
    origin: isMemoryOrigin(row.origin) ? row.origin : 'manual_pin',
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }));
}

export interface MemoryShortRefRow {
  ref: string;
  kind: string;
  id: string;
  namespaceKey: string;
  namespaceJson: string | null;
  lastSeenAt: number;
}

/** Persist memory handles. Batched into one transaction: the in-memory index
 *  registers a whole injected block at once. */
export function upsertMemoryShortRefs(rows: readonly MemoryShortRefRow[]): number {
  if (rows.length === 0) return 0;
  const database = ensureDb();
  const statement = database.prepare(`
    INSERT INTO memory_short_refs (ref, kind, id, namespace_key, namespace_json, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(ref, kind, id, namespace_key) DO UPDATE SET
      namespace_json = excluded.namespace_json,
      last_seen_at = excluded.last_seen_at
  `);
  // IMMEDIATE, like every other write transaction here: the worker and the
  // startup cold-fallback path can both hold a write connection, and a deferred
  // transaction upgrading to a write under WAL fails with SQLITE_BUSY instead of
  // waiting for the lock.
  database.exec('BEGIN IMMEDIATE');
  try {
    for (const row of rows) {
      statement.run(row.ref, row.kind, row.id, row.namespaceKey, row.namespaceJson, row.lastSeenAt);
    }
    database.exec('COMMIT');
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch { /* a failing rollback must not mask the original error */ }
    throw error;
  }
  return rows.length;
}

/** Newest-first so a bounded warm-load keeps the most recently used handles. */
export function listMemoryShortRefs(limit?: number): MemoryShortRefRow[] {
  const database = ensureDb();
  const sql = 'SELECT * FROM memory_short_refs ORDER BY last_seen_at DESC'
    + (typeof limit === 'number' && limit > 0 ? ' LIMIT ?' : '');
  const statement = database.prepare(sql);
  const rows = (typeof limit === 'number' && limit > 0 ? statement.all(limit) : statement.all()) as Array<Record<string, unknown>>;
  return mapMemoryShortRefRows(rows);
}

/**
 * Exact lookup used when another process persisted a handle after this
 * process's in-memory short-ref index was populated. The primary key starts
 * with `ref`, so this is an indexed point lookup rather than another warm-load.
 */
export function listMemoryShortRefsByRef(ref: string): MemoryShortRefRow[] {
  const database = ensureDb();
  const rows = database.prepare(`
    SELECT * FROM memory_short_refs
    WHERE ref = ?
    ORDER BY last_seen_at DESC
  `).all(ref) as Array<Record<string, unknown>>;
  return mapMemoryShortRefRows(rows);
}

function mapMemoryShortRefRows(rows: Array<Record<string, unknown>>): MemoryShortRefRow[] {
  return rows.map((row) => ({
    ref: String(row.ref),
    kind: String(row.kind),
    id: String(row.id),
    namespaceKey: String(row.namespace_key ?? ''),
    namespaceJson: row.namespace_json == null ? null : String(row.namespace_json),
    lastSeenAt: Number(row.last_seen_at),
  }));
}

export function getStagedEvent(id: string): LocalContextEvent | undefined {
  const database = ensureDb();
  const row = database.prepare('SELECT * FROM context_staged_events WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  return {
    id: String(row.id),
    target: parseTargetKey(String(row.target_key)),
    eventType: String(row.event_type),
    content: typeof row.content === 'string' ? row.content : undefined,
    metadata: parseJson<Record<string, unknown> | null>(row.metadata_json, null) ?? undefined,
    createdAt: Number(row.created_at),
  };
}

function processedProjectionFromRow(row: Record<string, unknown>, namespace?: ContextNamespace): ProcessedContextProjection {
  const resolvedNamespace = namespace ?? parseNamespaceKey(String(row.namespace_key));
  return {
    id: String(row.id),
    namespace: resolvedNamespace,
    class: String(row.class) as ProcessedContextClass,
    origin: isMemoryOrigin(row.origin) ? row.origin : undefined,
    sourceEventIds: parseJson<string[]>(row.source_event_ids_json, []),
    summary: String(row.summary),
    content: parseJson<Record<string, unknown>>(row.content_json, {}),
    contentHash: typeof row.content_hash === 'string' && row.content_hash ? row.content_hash : undefined,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    hitCount: typeof row.hit_count === 'number' ? row.hit_count : 0,
    lastUsedAt: typeof row.last_used_at === 'number' ? row.last_used_at : undefined,
    status: typeof row.status === 'string' ? row.status as ProcessedContextProjectionStatus : 'active',
  };
}

export function getProcessedProjectionById(projectionId: string): ProcessedContextProjection | undefined {
  const database = ensureDb();
  const row = database.prepare('SELECT * FROM context_processed_local WHERE id = ?').get(projectionId) as Record<string, unknown> | undefined;
  return row ? processedProjectionFromRow(row) : undefined;
}

export interface ProjectionSourceRow {
  eventId: string;
  event?: LocalContextEvent;
  status: 'archived' | 'staged' | 'missing';
}

export function listProjectionSources(projectionId: string): ProjectionSourceRow[] {
  const database = ensureDb();
  const rows = database.prepare(`
    SELECT cps.event_id, a.id AS archive_id, a.target_key, a.event_type, a.content, a.metadata_json, a.created_at
    FROM context_projection_sources cps
    LEFT JOIN context_event_archive a ON a.id = cps.event_id
    WHERE cps.projection_id = ?
    ORDER BY cps.rowid ASC
  `).all(projectionId) as Array<Record<string, unknown>>;
  const eventIds = rows.length > 0
    ? rows.map((row) => String(row.event_id))
    : (() => {
        const projection = database.prepare('SELECT source_event_ids_json FROM context_processed_local WHERE id = ?').get(projectionId) as { source_event_ids_json: string } | undefined;
        return parseJson<string[]>(projection?.source_event_ids_json, []);
      })();
  if (rows.length === 0) return eventIds.map((eventId) => {
    const archived = getArchivedEvent(eventId);
    const staged = archived ? undefined : getStagedEvent(eventId);
    return { eventId, event: archived ?? staged, status: archived ? 'archived' : staged ? 'staged' : 'missing' };
  });
  return rows.map((row) => {
    const eventId = String(row.event_id);
    if (typeof row.archive_id === 'string') {
      return {
        eventId,
        status: 'archived' as const,
        event: {
          id: eventId,
          target: parseTargetKey(String(row.target_key)),
          eventType: String(row.event_type),
          content: String(row.content),
          metadata: parseJson<Record<string, unknown> | null>(row.metadata_json, null) ?? undefined,
          createdAt: Number(row.created_at),
        },
      };
    }
    const staged = getStagedEvent(eventId);
    return { eventId, event: staged, status: staged ? 'staged' as const : 'missing' as const };
  });
}

export interface ArchiveSearchResult {
  id: string;
  eventType: string;
  content: string;
  createdAt: number;
  target: ContextTargetRef;
}

export interface ArchiveSearchFilters {
  namespace?: ContextNamespace;
  userId?: string;
}

function archiveSearchRowToResult(row: Record<string, unknown>): ArchiveSearchResult {
  return {
    id: String(row.id),
    target: parseTargetKey(String(row.target_key)),
    eventType: String(row.event_type),
    content: String(row.content),
    createdAt: Number(row.created_at),
  };
}

function rowsToArchiveSearchResults(rows: Array<Record<string, unknown>>, filters: ArchiveSearchFilters, limit: number): ArchiveSearchResult[] {
  const results: ArchiveSearchResult[] = [];
  for (const row of rows) {
    const result = archiveSearchRowToResult(row);
    if (filters.userId && result.target.namespace.userId !== filters.userId) continue;
    results.push(result);
    if (results.length >= limit) break;
  }
  return results;
}

export function searchArchiveFts(query: string, limit = 20, filters: ArchiveSearchFilters = {}): ArchiveSearchResult[] {
  const database = ensureDb();
  const trimmed = query.trim();
  if (!trimmed) return [];
  const requestedLimit = Math.floor(limit);
  const safeLimit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(100, requestedLimit)) : 20;
  const namespaceKey = filters.namespace ? serializeContextNamespace(filters.namespace) : undefined;
  const namespacePredicate = namespaceKey ? 'AND a.namespace_key = ?' : '';
  const fetchLimit = filters.userId && !namespaceKey ? Math.min(1000, safeLimit * 10) : safeLimit;
  let rows: Array<Record<string, unknown>> = [];
  // Fast path: skip the FTS attempt entirely when setupArchiveFts recorded
  // FTS5 as unavailable on this host. Falling straight through to literal substring search
  // avoids spamming `mem.archive_fts.match_failure` on every search call.
  const ftsTokenizer = internalGetContextMeta(database, 'fts_tokenizer');
  const ftsAvailable = ftsTokenizer !== 'unavailable';
  if (ftsAvailable) {
    try {
      rows = database.prepare(`
        SELECT a.id, a.target_key, a.event_type, a.content, a.created_at
        FROM context_event_archive_fts f
        JOIN context_event_archive a ON a.rowid = f.rowid
        WHERE context_event_archive_fts MATCH ?
          ${namespacePredicate}
        ORDER BY rank
        LIMIT ?
      `).all(...(namespaceKey ? [trimmed, namespaceKey, fetchLimit] : [trimmed, fetchLimit])) as Array<Record<string, unknown>>;
    } catch (error) {
      incrementCounter('mem.archive_fts.match_failure', { source: 'searchArchiveFts' });
      warnOncePerHour('mem.archive_fts.match_failure', { error: error instanceof Error ? error.message : String(error) });
      rows = [];
    }
  }
  let results = rowsToArchiveSearchResults(rows, filters, safeLimit);
  // FTS5 trigram does not match short two-codepoint CJK queries reliably.
  // Keep FTS as the primary index path, then fall back to bounded literal substring search so
  // read-side tools still return honest CJK hits on all SQLite builds. This
  // path also safely contains malformed FTS5 syntax (for example unmatched quotes).
  if (results.length === 0) {
    const likeNamespacePredicate = namespaceKey ? 'AND namespace_key = ?' : '';
    rows = database.prepare(`
      SELECT id, target_key, event_type, content, created_at
      FROM context_event_archive
      WHERE instr(content, ?) > 0
        ${likeNamespacePredicate}
      ORDER BY created_at DESC
      LIMIT ?
    `).all(...(namespaceKey ? [trimmed, namespaceKey, fetchLimit] : [trimmed, fetchLimit])) as Array<Record<string, unknown>>;
    results = rowsToArchiveSearchResults(rows, filters, safeLimit);
  }
  return results;
}

export function countStagedTokens(target: ContextTargetRef): number {
  return listContextEvents(target).reduce((sum, event) => sum + countTokensFallback(event.content ?? ''), 0);
}

export function estimateStagedTokenUpperBound(target: ContextTargetRef): number {
  const database = ensureDb();
  const targetKey = serializeContextTarget(target);
  const row = database.prepare(`
    SELECT coalesce(sum(length(coalesce(content, ''))), 0) AS chars
      FROM context_staged_events
     WHERE target_key = ?
  `).get(targetKey) as { chars?: number } | undefined;
  const chars = Number(row?.chars ?? 0);
  return Number.isFinite(chars) && chars > 0 ? Math.ceil(chars) : 0;
}

export function recordContextEvent(input: Omit<LocalContextEvent, 'id' | 'createdAt'> & Partial<Pick<LocalContextEvent, 'id' | 'createdAt'>>): LocalContextEvent {
  clearPanelReadCache();
  const database = ensureDb();
  const event: LocalContextEvent = {
    id: input.id ?? randomUUID(),
    target: input.target,
    eventType: input.eventType,
    content: input.content,
    metadata: input.metadata,
    createdAt: input.createdAt ?? Date.now(),
  };
  if (!isMemoryDaemonEnabled()) return event;
  const namespaceKey = serializeContextNamespace(event.target.namespace);
  const targetKey = serializeContextTarget(event.target);
  const namespaceColumns = namespaceFilterColumnValues(event.target.namespace);
  database.exec('BEGIN IMMEDIATE');
  try {
    const insertResult = database.prepare(`
      INSERT INTO context_staged_events (
        id, namespace_key, scope, enterprise_id, workspace_id, user_id, project_id,
        target_key, target_kind, session_name, event_type, content, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO NOTHING
    `).run(
      event.id,
      namespaceKey,
      ...namespaceColumns,
      targetKey,
      event.target.kind,
      event.target.sessionName ?? null,
      event.eventType,
      event.content ?? null,
      JSON.stringify(event.metadata ?? null),
      event.createdAt,
    );
    if (insertResult.changes === 0) {
      // Duplicate stable id = idempotent replay. The insert was a no-op and dirty/staged
      // counts must NOT double-increment (the ON CONFLICT DO NOTHING idempotency stands).
      // For observability only, detect a stable-id collision whose payload disagrees with
      // the already-staged row — this would mean an upstream provider reused one eventId for
      // two genuinely different logical events, silently dropping the second. Count a metric
      // and emit a low-frequency warn so the contract violation is visible, WITHOUT logging
      // any chat content.
      const existingRow = database.prepare(
        'SELECT event_type, content FROM context_staged_events WHERE id = ?',
      ).get(event.id) as { event_type?: string; content?: string | null } | undefined;
      if (existingRow) {
        const existingEventType = existingRow.event_type ?? null;
        const existingContent = existingRow.content ?? null;
        const incomingContent = event.content ?? null;
        if (existingEventType !== event.eventType || existingContent !== incomingContent) {
          incrementCounter('mem.ingest.duplicate_id_mismatch', { source: 'recordContextEvent' });
          warnOncePerHour('mem.ingest.duplicate_id_mismatch.recordContextEvent', {
            id: event.id,
            existingEventType,
            incomingEventType: event.eventType,
          });
        }
      }
      database.exec('COMMIT');
      return event;
    }
    database.prepare(`
      INSERT INTO context_dirty_targets (
        target_key, namespace_key, scope, enterprise_id, workspace_id, user_id, project_id,
        target_kind, session_name, event_count, oldest_event_at, newest_event_at, last_trigger, pending_job_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL, NULL)
      ON CONFLICT(target_key) DO UPDATE SET
        event_count = context_dirty_targets.event_count + 1,
        oldest_event_at = MIN(context_dirty_targets.oldest_event_at, excluded.oldest_event_at),
        newest_event_at = MAX(context_dirty_targets.newest_event_at, excluded.newest_event_at),
        namespace_key = excluded.namespace_key,
        scope = excluded.scope,
        enterprise_id = excluded.enterprise_id,
        workspace_id = excluded.workspace_id,
        user_id = excluded.user_id,
        project_id = excluded.project_id,
        target_kind = excluded.target_kind,
        session_name = excluded.session_name
    `).run(
      targetKey,
      namespaceKey,
      ...namespaceColumns,
      event.target.kind,
      event.target.sessionName ?? null,
      event.createdAt,
      event.createdAt,
    );
    database.exec('COMMIT');
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
  return event;
}

export interface IngestContextEventResult {
  event: LocalContextEvent;
  dirtyTarget?: ContextDirtyTarget;
  stagedTokenUpperBound: number;
  latestSummaryUpdatedAt?: number;
}

/** Aggregate ingest RPC: record the event and, when `computeTriggerData` is set
 *  (memory-eligible events), read everything the coordinator needs to decide a
 *  materialization trigger — the dirty target, the staged-token upper bound, and
 *  the latest recent-summary timestamp — in ONE round trip, so per-event
 *  ingestion makes a single worker call instead of 2–3. The trigger DECISION
 *  stays on the caller (it needs in-memory rate-limit/threshold state). */
export function ingestContextEvent(
  input: Omit<LocalContextEvent, 'id' | 'createdAt'> & Partial<Pick<LocalContextEvent, 'id' | 'createdAt'>>,
  computeTriggerData: boolean,
): IngestContextEventResult {
  const event = recordContextEvent(input);
  if (!isMemoryDaemonEnabled()) return { event, stagedTokenUpperBound: 0 };
  if (!computeTriggerData) return { event, stagedTokenUpperBound: 0 };
  const dirtyTarget = listDirtyTargets(input.target.namespace).find(
    (entry) => entry.target.kind === input.target.kind && entry.target.sessionName === input.target.sessionName,
  );
  if (!dirtyTarget) return { event, stagedTokenUpperBound: 0 };
  return {
    event,
    dirtyTarget,
    stagedTokenUpperBound: estimateStagedTokenUpperBound(input.target),
    latestSummaryUpdatedAt: getLatestRecentSummaryUpdatedAtForTarget(input.target),
  };
}

export function countDirtyTargets(namespace?: ContextNamespace): number {
  const database = ensureDb();
  const row = namespace
    ? database.prepare('SELECT COUNT(*) AS n FROM context_dirty_targets WHERE namespace_key = ?').get(serializeContextNamespace(namespace)) as { n?: number } | undefined
    : database.prepare('SELECT COUNT(*) AS n FROM context_dirty_targets').get() as { n?: number } | undefined;
  return Number(row?.n ?? 0) || 0;
}

export function listDirtyTargets(namespace?: ContextNamespace): ContextDirtyTarget[] {
  const database = ensureDb();
  const rows = namespace
    ? database.prepare('SELECT * FROM context_dirty_targets WHERE namespace_key = ? ORDER BY newest_event_at DESC').all(serializeContextNamespace(namespace))
    : database.prepare('SELECT * FROM context_dirty_targets ORDER BY newest_event_at DESC').all();
  return (rows as Array<Record<string, unknown>>).map((row) => {
    const namespaceKey = String(row.namespace_key);
    const resolvedNamespace = namespace ?? parseNamespaceKey(namespaceKey);
    return {
      target: decodeTarget(row as Record<string, unknown>, resolvedNamespace),
      eventCount: Number(row.event_count),
      oldestEventAt: Number(row.oldest_event_at),
      newestEventAt: Number(row.newest_event_at),
      lastTrigger: typeof row.last_trigger === 'string' ? row.last_trigger as ContextJobTrigger : undefined,
      pendingJobId: typeof row.pending_job_id === 'string' ? row.pending_job_id : undefined,
    };
  });
}

export function listContextEvents(target: ContextTargetRef): LocalContextEvent[] {
  const database = ensureDb();
  const targetKey = serializeContextTarget(target);
  const rows = database.prepare('SELECT * FROM context_staged_events WHERE target_key = ? ORDER BY created_at ASC').all(targetKey);
  return (rows as Array<Record<string, unknown>>).map((row) => ({
    id: String(row.id),
    target,
    eventType: String(row.event_type),
    content: typeof row.content === 'string' ? row.content : undefined,
    metadata: parseJson<Record<string, unknown> | null>(row.metadata_json, null) ?? undefined,
    createdAt: Number(row.created_at),
  }));
}

/**
 * Transaction-free body of {@link deleteStagedEventsByIds}: deletes staged
 * events by id directly on `database` with NO ensureDb. This function does not
 * itself open a transaction (the public wrapper did not either).
 */
export function deleteStagedEventsByIdsForDb(database: DatabaseSyncInstance, eventIds: string[]): void {
  if (eventIds.length === 0) return;
  const placeholders = eventIds.map(() => '?').join(', ');
  database.prepare(`DELETE FROM context_staged_events WHERE id IN (${placeholders})`).run(...eventIds);
}

export function deleteStagedEventsByIds(eventIds: string[]): void {
  if (eventIds.length === 0) return;
  const database = ensureDb();
  deleteStagedEventsByIdsForDb(database, eventIds);
}

export function queryPendingContextEvents(filters: {
  scope?: ContextScope | MemoryScope;
  enterpriseId?: string;
  workspaceId?: string;
  userId?: string;
  projectId?: string;
  includeLegacyPersonalOwner?: boolean;
  query?: string;
  limit?: number;
} = {}): ContextPendingEventView[] {
  const database = ensureDb();
  const conditions: string[] = [];
  const params: (string | number)[] = [];
  appendNamespaceFilterSql(conditions, params, filters);
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const normalizedQuery = filters.query?.trim().toLowerCase() ?? '';
  const limit = typeof filters.limit === 'number' && filters.limit > 0 ? Math.min(100, Math.floor(filters.limit)) : 50;
  const candidateLimit = normalizedQuery ? Math.min(1000, Math.max(limit * 4, 100)) : limit;
  const rows = database.prepare(`
    SELECT id, namespace_key, session_name, event_type, content, created_at
    FROM context_staged_events
    ${where}
    ORDER BY created_at DESC
    LIMIT ?
  `).all(...params, candidateLimit) as Array<Record<string, unknown>>;
  return rows
    .map((row) => {
      const namespace = parseNamespaceKey(String(row.namespace_key));
      return {
        id: String(row.id),
        namespace,
        projectId: namespace.projectId ?? '',
        sessionName: typeof row.session_name === 'string' ? row.session_name : undefined,
        eventType: String(row.event_type),
        content: typeof row.content === 'string' ? row.content : undefined,
        createdAt: Number(row.created_at),
      };
    })
    .filter((row) => {
      return namespaceMatchesFilters(row.namespace, filters);
    })
    .filter((row) => {
      if (!normalizedQuery) return true;
      const haystack = `${row.eventType}\n${row.content ?? ''}`.toLowerCase();
      return haystack.includes(normalizedQuery);
    })
    .slice(0, limit)
    .map(({ namespace: _namespace, ...row }) => row);
}

export function enqueueContextJob(target: ContextTargetRef, jobType: ContextJobType, trigger: ContextJobTrigger, now = Date.now()): ContextJobRecord {
  assertMemoryDaemonEnabled();
  clearPanelReadCache();
  const database = ensureDb();
  const targetKey = serializeContextTarget(target);
  const namespaceColumns = namespaceFilterColumnValues(target.namespace);
  const existingPending = database.prepare(`
    SELECT * FROM context_jobs
    WHERE target_key = ? AND job_type = ? AND status IN ('pending', 'running')
    ORDER BY created_at ASC
    LIMIT 1
  `).get(targetKey, jobType) as Record<string, unknown> | undefined;
  if (existingPending) {
    database.prepare(`
      UPDATE context_dirty_targets SET last_trigger = ?, pending_job_id = ? WHERE target_key = ?
    `).run(trigger, String(existingPending.id), targetKey);
    return mapJobRecord(existingPending, target.namespace);
  }
  const job: ContextJobRecord = {
    id: randomUUID(),
    target,
    jobType,
    trigger,
    status: 'pending',
    createdAt: now,
    updatedAt: now,
    attemptCount: 0,
  };
  database.prepare(`
    INSERT INTO context_jobs (
      id, namespace_key, scope, enterprise_id, workspace_id, user_id, project_id,
      target_key, target_kind, session_name, job_type, trigger, status, created_at, updated_at, attempt_count, error
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
  `).run(
    job.id,
    serializeContextNamespace(target.namespace),
    ...namespaceColumns,
    targetKey,
    target.kind,
    target.sessionName ?? null,
    jobType,
    trigger,
    job.status,
    now,
    now,
    job.attemptCount,
  );
  database.prepare(`
    UPDATE context_dirty_targets SET last_trigger = ?, pending_job_id = ? WHERE target_key = ?
  `).run(trigger, job.id, targetKey);
  return job;
}

/**
 * Atomically claim a pending materialization job for execution.
 *
 * `enqueueContextJob` intentionally coalesces pending/running rows for the same
 * target. Overlapping poll passes can therefore receive the same job. Only the
 * caller that wins this pending -> running transition may read staged events
 * and invoke the compressor; every later caller observes `false` and stops.
 */
export function claimContextJob(jobId: string, now = Date.now(), claimOwner?: string): boolean {
  clearPanelReadCache();
  const database = ensureDb();
  const normalizedOwner = typeof claimOwner === 'string' && claimOwner.trim().length > 0
    ? claimOwner.trim()
    : null;
  const result = database.prepare(`
    UPDATE context_jobs
    SET status = 'running',
        updated_at = ?,
        error = NULL,
        attempt_count = attempt_count + 1,
        claim_owner = ?
    WHERE id = ? AND status = 'pending'
  `).run(now, normalizedOwner, jobId) as { changes?: number };
  return (result.changes ?? 0) === 1;
}

/**
 * Atomically return a running job claimed by this coordinator back to `pending`
 * (for example, when memory was disabled mid-materialization or a shutdown
 * budget timed out). When `expectedClaimOwner` is supplied, only releases if
 * that exact claim still owns the row. Never touches completed/failed rows.
 */
export function releaseClaimedContextJob(jobId: string, now = Date.now(), expectedClaimOwner?: string): boolean {
  clearPanelReadCache();
  const database = ensureDb();
  const result = expectedClaimOwner !== undefined
    ? database.prepare(`
        UPDATE context_jobs
        SET status = 'pending',
            updated_at = ?,
            error = NULL,
            claim_owner = NULL
        WHERE id = ? AND status = 'running' AND claim_owner = ?
      `).run(now, jobId, expectedClaimOwner) as { changes?: number }
    : database.prepare(`
        UPDATE context_jobs
        SET status = 'pending',
            updated_at = ?,
            error = NULL,
            claim_owner = NULL
        WHERE id = ? AND status = 'running'
      `).run(now, jobId) as { changes?: number };
  return (result.changes ?? 0) === 1;
}

function normalizeActiveClaimPrefixes(prefixes?: readonly string[]): string[] {
  if (!prefixes || prefixes.length === 0) return [];
  return Array.from(new Set(prefixes.map((p) => p.trim()).filter((p) => p.length > 0)));
}

function releaseOrphanedRunningContextJobsForDb(
  database: DatabaseSyncInstance,
  activeInstancePrefixes?: readonly string[],
  now = Date.now(),
  activeClaimOwner?: string,
): number {
  const activePrefixes = normalizeActiveClaimPrefixes(activeInstancePrefixes);
  const conditions: string[] = [
    "status = 'running'",
    "job_type IN ('materialize_session', 'materialize_project')",
    'claim_owner IS NOT NULL',
  ];
  const params: Array<string | number> = [now];
  if (activeClaimOwner) {
    conditions.push('claim_owner <> ?');
    params.push(activeClaimOwner);
  }
  for (const prefix of activePrefixes) {
    const stem = `${prefix}:`;
    conditions.push('substr(claim_owner, 1, length(?)) <> ?');
    params.push(stem, stem);
  }
  const result = database.prepare(`
    UPDATE context_jobs
    SET status = 'pending',
        updated_at = ?,
        error = NULL,
        claim_owner = NULL
    WHERE ${conditions.join('\n      AND ')}
  `).run(...params) as { changes?: number };
  return result.changes ?? 0;
}

/**
 * Release owner-stamped `running` materialization jobs belonging to DEAD daemon
 * instances back to `pending` so a fast restart recovers immediately without
 * stealing active claims owned by the current daemon instance (including across
 * worker respawns). Call strictly at daemon startup or from explicit recovery.
 */
export function releaseOrphanedRunningContextJobs(
  activeInstancePrefixes?: readonly string[],
  now = Date.now(),
): number {
  clearPanelReadCache();
  const database = ensureDb();
  return releaseOrphanedRunningContextJobsForDb(database, activeInstancePrefixes, now);
}

/**
 * Transaction-free body of {@link updateContextJob}: updates a context job row
 * directly on `database` with NO ensureDb. This function does not itself open a
 * transaction (the public wrapper did not either).
 */
export function updateContextJobForDb(
  database: DatabaseSyncInstance,
  jobId: string,
  status: ContextJobStatus,
  updates?: { error?: string; attemptIncrement?: boolean; now?: number; expectedClaimOwner?: string },
): void {
  const now = updates?.now ?? Date.now();
  const clearOwner = status !== 'running';
  if (updates?.expectedClaimOwner !== undefined) {
    database.prepare(`
      UPDATE context_jobs
      SET status = ?, updated_at = ?, error = ?, attempt_count = attempt_count + ?${clearOwner ? ', claim_owner = NULL' : ''}
      WHERE id = ? AND claim_owner = ?
    `).run(status, now, updates?.error ?? null, updates?.attemptIncrement ? 1 : 0, jobId, updates.expectedClaimOwner);
    return;
  }
  database.prepare(`
    UPDATE context_jobs
    SET status = ?, updated_at = ?, error = ?, attempt_count = attempt_count + ?${clearOwner ? ', claim_owner = NULL' : ''}
    WHERE id = ?
  `).run(status, now, updates?.error ?? null, updates?.attemptIncrement ? 1 : 0, jobId);
}

export function updateContextJob(
  jobId: string,
  status: ContextJobStatus,
  updates?: { error?: string; attemptIncrement?: boolean; now?: number; expectedClaimOwner?: string },
): void {
  clearPanelReadCache();
  const database = ensureDb();
  updateContextJobForDb(database, jobId, status, updates);
}

/**
 * Count consecutive materialization_failed jobs for a target since the last
 * completed job. Used to decide when to give up retrying SDK compression.
 */
export function countConsecutiveFailedJobs(target: ContextTargetRef): number {
  const database = ensureDb();
  const targetKey = serializeContextTarget(target);
  // Get all jobs for this target in descending order; count failed ones until
  // we hit a completed/non-failed job or the end.
  const rows = database.prepare(`
    SELECT status FROM context_jobs
    WHERE target_key = ? AND job_type IN ('materialize_session', 'materialize_project')
    ORDER BY created_at DESC
    LIMIT 20
  `).all(targetKey) as Array<{ status: string }>;
  let count = 0;
  for (const row of rows) {
    if (row.status === 'materialization_failed') count++;
    else if (row.status === 'completed') break;
    // 'pending' / 'running' states are skipped (shouldn't count as failure yet)
  }
  return count;
}

/**
 * Delete tentative (retry-pending) projections for a namespace+class.
 * Called before committing a successful SDK compression to remove the
 * placeholder local-fallback summary from prior failed attempts.
 */
function deleteTentativeProjectionsForDb(
  database: DatabaseSyncInstance,
  namespace: ContextNamespace,
  projectionClass: ProcessedContextClass,
): number {
  const namespaceKey = serializeContextNamespace(namespace);
  // Scan matching rows and delete those with content.tentative === true
  const rows = database.prepare(
    'SELECT id, content_json FROM context_processed_local WHERE namespace_key = ? AND class = ?',
  ).all(namespaceKey, projectionClass) as Array<{ id: string; content_json: string }>;
  let deleted = 0;
  for (const row of rows) {
    const content = parseJson<Record<string, unknown>>(row.content_json, {});
    if (content.tentative === true) {
      database.prepare('DELETE FROM context_processed_local WHERE id = ?').run(row.id);
      deleted++;
    }
  }
  return deleted;
}

export function deleteTentativeProjections(namespace: ContextNamespace, projectionClass: ProcessedContextClass): number {
  return deleteTentativeProjectionsForDb(ensureDb(), namespace, projectionClass);
}

/**
 * Transaction-free body of {@link writeProcessedProjection}. Performs the
 * prior-read + INSERT…ON CONFLICT + source/observation sync (branching on
 * `input.id`) directly on `database` with NO BEGIN/COMMIT/ROLLBACK, retry, or
 * `ensureDb`. The caller MUST run this inside a `BEGIN IMMEDIATE` transaction.
 */
export function writeProcessedProjectionForDb(
  database: DatabaseSyncInstance,
  input: WriteProcessedProjectionInput,
): ProcessedContextProjection {
  clearPanelReadCache();
  const now = Date.now();
  const canonicalNamespace = canonicalizeContextNamespace(input.namespace);
  const namespaceKey = serializeContextNamespace(canonicalNamespace);
  const namespaceColumns = namespaceFilterColumnValues(canonicalNamespace);
  // Store is not a project-aware redaction boundary. Callers that have
  // namespace/project context must redact before write; replication/import
  // callers pass already-redacted payloads from the producing daemon/server.
  // This avoids a second pass using process.cwd()-derived rules from the wrong
  // project and preserves explicit pinned-note byte identity.
  const summaryForDb = input.summary;
  const contentForDb = input.content;
  const contentJsonForDb = JSON.stringify(contentForDb);
  const contentHashForDb = projectionContentHash(summaryForDb, contentForDb);
  const originForDb = projectionOriginForInput(input);

  // Explicit ids are used by replication/import paths and stable singleton
  // projections (for example per-session master summaries). They must remain
  // distinct from fingerprint-based local rows, so keep summary_fingerprint
  // NULL, but still upsert by id and merge provenance on repeated writes.
  if (input.id) {
    const prior = database.prepare('SELECT source_event_ids_json, created_at FROM context_processed_local WHERE id = ?')
      .get(input.id) as { source_event_ids_json: string; created_at: number } | undefined;
    const candidateFingerprint = input.preserveSummaryFingerprint ? projectionFingerprint(summaryForDb) : null;
    const fingerprintConflict = candidateFingerprint
      ? Boolean(
          database.prepare(
            'SELECT 1 FROM context_processed_local WHERE namespace_key = ? AND class = ? AND summary_fingerprint = ? AND id <> ? LIMIT 1',
          ).get(namespaceKey, input.class, candidateFingerprint, input.id),
        )
      : false;
    const summaryFingerprintForDb = candidateFingerprint && !fingerprintConflict ? candidateFingerprint : null;
    const sourceEventIds = mergeSourceIds(parseJson<string[]>(prior?.source_event_ids_json, []), input.sourceEventIds);
    const projection: ProcessedContextProjection = {
      id: input.id,
      namespace: canonicalNamespace,
      class: input.class,
      sourceEventIds,
      summary: summaryForDb,
      content: parseJson<Record<string, unknown>>(contentJsonForDb, contentForDb),
      contentHash: contentHashForDb,
      origin: originForDb,
      createdAt: prior?.created_at ?? input.createdAt ?? now,
      updatedAt: input.updatedAt ?? now,
    };
    database.prepare(`
      INSERT INTO context_processed_local (
        id, namespace_key, scope, enterprise_id, workspace_id, user_id, project_id,
        class, source_event_ids_json, summary, content_json, content_hash, origin, created_at, updated_at, summary_fingerprint, is_noise
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        namespace_key = excluded.namespace_key,
        scope = excluded.scope,
        enterprise_id = excluded.enterprise_id,
        workspace_id = excluded.workspace_id,
        user_id = excluded.user_id,
        project_id = excluded.project_id,
        class = excluded.class,
        source_event_ids_json = excluded.source_event_ids_json,
        summary = excluded.summary,
        content_json = excluded.content_json,
        content_hash = excluded.content_hash,
        origin = excluded.origin,
        updated_at = excluded.updated_at,
        is_noise = excluded.is_noise,
        summary_fingerprint = excluded.summary_fingerprint
    `).run(
      projection.id,
      namespaceKey,
      ...namespaceColumns,
      projection.class,
      JSON.stringify(projection.sourceEventIds),
      projection.summary,
      contentJsonForDb,
      contentHashForDb,
      originForDb,
      projection.createdAt,
      projection.updatedAt,
      summaryFingerprintForDb,
      isMemoryNoiseSummary(projection.summary) ? 1 : 0,
    );
    syncProjectionSourcesForDb(database, projection.id, projection.sourceEventIds);
    upsertProjectionObservationForDb(database, {
      namespace: projection.namespace,
      projectionId: projection.id,
      projectionClass: projection.class,
      sourceEventIds: projection.sourceEventIds,
      summary: projection.summary,
      content: projection.content,
      createdAt: projection.createdAt,
      updatedAt: projection.updatedAt,
      fingerprint: projectionFingerprint(projection.summary),
      origin: projection.origin ?? originForDb,
    });
    return projection;
  }

  const fingerprint = projectionFingerprint(summaryForDb);
  const prior = database.prepare(`
    SELECT id, source_event_ids_json, created_at
    FROM context_processed_local
    WHERE namespace_key = ? AND class = ? AND summary_fingerprint = ?
    LIMIT 1
  `).get(namespaceKey, input.class, fingerprint) as { id: string; source_event_ids_json: string; created_at: number } | undefined;
  const mergedIds = mergeSourceIds(parseJson<string[]>(prior?.source_event_ids_json, []), input.sourceEventIds);
  const projectionId = prior?.id ?? randomUUID();
  const createdAt = prior?.created_at ?? input.createdAt ?? now;
  const updatedAt = input.updatedAt ?? now;
  const row = database.prepare(`
    INSERT INTO context_processed_local (
      id, namespace_key, scope, enterprise_id, workspace_id, user_id, project_id,
      class, source_event_ids_json, summary, content_json, content_hash, origin, created_at, updated_at, summary_fingerprint, is_noise
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(namespace_key, class, summary_fingerprint) WHERE summary_fingerprint IS NOT NULL DO UPDATE SET
      scope = excluded.scope,
      enterprise_id = excluded.enterprise_id,
      workspace_id = excluded.workspace_id,
      user_id = excluded.user_id,
      project_id = excluded.project_id,
      source_event_ids_json = excluded.source_event_ids_json,
      summary = excluded.summary,
      content_json = excluded.content_json,
      content_hash = excluded.content_hash,
      origin = excluded.origin,
      updated_at = excluded.updated_at,
      is_noise = excluded.is_noise
    RETURNING id, source_event_ids_json, summary, content_json, content_hash, origin, created_at, updated_at
  `).get(
    projectionId,
    namespaceKey,
    ...namespaceColumns,
    input.class,
    JSON.stringify(mergedIds),
    summaryForDb,
    contentJsonForDb,
    contentHashForDb,
    originForDb,
    createdAt,
    updatedAt,
    fingerprint,
    isMemoryNoiseSummary(summaryForDb) ? 1 : 0,
  ) as { id: string; source_event_ids_json: string; summary: string; content_json: string; content_hash: string | null; origin: string | null; created_at: number; updated_at: number };
  const returnedIds = parseJson<string[]>(row.source_event_ids_json, mergedIds);
  const returnedOrigin = isMemoryOrigin(row.origin) ? row.origin : originForDb;
  syncProjectionSourcesForDb(database, row.id, returnedIds);
  upsertProjectionObservationForDb(database, {
    namespace: canonicalNamespace,
    projectionId: row.id,
    projectionClass: input.class,
    sourceEventIds: returnedIds,
    summary: row.summary,
    content: parseJson<Record<string, unknown>>(row.content_json, contentForDb),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    fingerprint,
    origin: returnedOrigin,
  });
  return {
    id: row.id,
    namespace: canonicalNamespace,
    class: input.class,
    origin: returnedOrigin,
    sourceEventIds: returnedIds,
    summary: row.summary,
    content: parseJson<Record<string, unknown>>(row.content_json, contentForDb),
    contentHash: typeof row.content_hash === 'string' && row.content_hash ? row.content_hash : contentHashForDb,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function writeProcessedProjection(input: WriteProcessedProjectionInput): ProcessedContextProjection {
  assertMemoryDaemonEnabled();
  const database = ensureDb();

  // The explicit-id and fingerprint-upsert paths keep separate busy-retry
  // counters/warnings so their telemetry sources stay distinct, but both run
  // the same transaction-free body via writeProcessedProjectionForDb.
  if (input.id) {
    let lastExplicitBusyError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        database.exec('BEGIN IMMEDIATE');
        const projection = writeProcessedProjectionForDb(database, input);
        database.exec('COMMIT');
        return projection;
      } catch (error) {
        try { database.exec('ROLLBACK'); } catch { /* ignore */ }
        if (!isSqliteBusy(error)) throw error;
        lastExplicitBusyError = error;
        if (attempt === 2) break;
        sleepSync(25 * (attempt + 1));
      }
    }
    incrementCounter('mem.write.retry_exhausted', { source: 'writeProcessedProjection.explicit_id' });
    warnOncePerHour('writeProcessedProjection.explicit_id.sqlite_busy', { error: lastExplicitBusyError instanceof Error ? lastExplicitBusyError.message : String(lastExplicitBusyError) });
    throw lastExplicitBusyError instanceof Error ? lastExplicitBusyError : new Error(String(lastExplicitBusyError));
  }

  let lastBusyError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      database.exec('BEGIN IMMEDIATE');
      const projection = writeProcessedProjectionForDb(database, input);
      database.exec('COMMIT');
      return projection;
    } catch (error) {
      try { database.exec('ROLLBACK'); } catch { /* ignore */ }
      if (!isSqliteBusy(error)) throw error;
      lastBusyError = error;
      if (attempt === 2) break;
      sleepSync(25 * (attempt + 1));
    }
  }
  incrementCounter('mem.write.retry_exhausted', { source: 'writeProcessedProjection' });
  warnOncePerHour('writeProcessedProjection.sqlite_busy', { error: lastBusyError instanceof Error ? lastBusyError.message : String(lastBusyError) });
  throw lastBusyError instanceof Error ? lastBusyError : new Error(String(lastBusyError));
}

export type WriteProcessedProjectionInput = Omit<ProcessedContextProjection, 'id' | 'createdAt' | 'updatedAt'>
  & Partial<Pick<ProcessedContextProjection, 'id' | 'createdAt' | 'updatedAt'>>
  & { preserveSummaryFingerprint?: boolean };

export interface SummaryBucketKey {
  sourceServerId: string;
  targetKey: string;
  bucketIndex: number;
}

export interface SummaryBucketRow {
  sourceServerId: string;
  targetKey: string;
  bucketIndex: number;
  generation: number;
  projectionId: string;
  updatedAt: number;
}

export interface MaterializationCommitInput {
  archiveEvents: LocalContextEvent[];
  archivedAt: number;
  summaryProjection: WriteProcessedProjectionInput;
  /** Optional rolling-window bucket key for `recent_summary` updates. When
   *  supplied, `commitMaterialization` resolves/persists a source-scoped UUID
   *  and guarantees strictly monotonic `updatedAt` within the bucket. */
  summaryBucket?: SummaryBucketKey;
  durableProjection?: WriteProcessedProjectionInput;
  /** The freshly-written summary (and durable) projection ids are APPENDED to
   *  `priorPendingProjectionIds` inside the transaction (their ids are generated
   *  during the write, so the caller cannot know them up front). */
  replication: {
    namespace: ContextNamespace;
    priorPendingProjectionIds: string[];
    lastReplicatedAt?: number;
    lastError?: string;
  };
  deleteStagedEventIds: string[];
  completeJobId: string;
  completedAt: number;
  clearDirty: ContextTargetRef;
  /** Optional claim owner token that must still own `completeJobId` (`running`) when committing. */
  expectedClaimOwner?: string;
}

export interface MaterializationCommitResult {
  summaryProjection: ProcessedContextProjection;
  durableProjection?: ProcessedContextProjection;
}

export interface MaterializationAbandonInput {
  deleteTentativeNamespace?: ContextNamespace;
  archiveEvents: LocalContextEvent[];
  archivedAt: number;
  deleteStagedEventIds: string[];
  completeJobId: string;
  completedAt: number;
  completionError?: string;
  clearDirty: ContextTargetRef;
  /** Optional claim owner token that must still own `completeJobId` (`running`) when abandoning. */
  expectedClaimOwner?: string;
}

export interface MaterializationAbandonResult {
  abandoned: boolean;
  paused?: boolean;
  claimLost?: boolean;
}

function runImmediateWithBusyRetry<T>(
  database: DatabaseSyncInstance,
  source: string,
  fn: () => T,
): T {
  let lastBusyError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      database.exec('BEGIN IMMEDIATE');
      const result = fn();
      database.exec('COMMIT');
      return result;
    } catch (error) {
      try { database.exec('ROLLBACK'); } catch { /* ignore */ }
      if (!isSqliteBusy(error)) throw error;
      lastBusyError = error;
      if (attempt === 2) break;
      sleepSync(25 * (attempt + 1));
    }
  }
  incrementCounter('mem.write.retry_exhausted', { source });
  warnOncePerHour(`${source}.sqlite_busy`, { error: lastBusyError instanceof Error ? lastBusyError.message : String(lastBusyError) });
  throw lastBusyError instanceof Error ? lastBusyError : new Error(String(lastBusyError));
}

/** Run the post-SDK materialization commit bundle as ONE atomic transaction:
 *  archive events + write summary projection (+ optional durable) + set
 *  replication state + delete staged events + complete job + clear dirty. A
 *  crash mid-bundle leaves NO half-committed state (no duplicate projection,
 *  no lost/orphaned staged events). `compressWithSdk` runs BEFORE this, outside
 *  any transaction. */
function rotateSummaryBucketsForProjectionIdsForDb(
  database: DatabaseSyncInstance,
  projectionIds: readonly string[],
  now = Date.now(),
): number {
  const uniqueIds = Array.from(new Set(projectionIds.map((id) => id.trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return 0;
  const placeholders = uniqueIds.map(() => '?').join(', ');
  const bucketRows = database
    .prepare(`
      SELECT source_server_id, target_key, bucket_index
      FROM context_summary_buckets
      WHERE projection_id IN (${placeholders})
    `)
    .all(...uniqueIds) as Array<{ source_server_id: string; target_key: string; bucket_index: number }>;
  if (bucketRows.length === 0) return 0;
  const rotateStmt = database.prepare(`
    UPDATE context_summary_buckets
    SET generation = generation + 1,
        projection_id = ?,
        updated_at = ?
    WHERE source_server_id = ? AND target_key = ? AND bucket_index = ?
  `);
  for (const bucket of bucketRows) {
    rotateStmt.run(randomUUID(), now, bucket.source_server_id, bucket.target_key, Number(bucket.bucket_index));
  }
  return bucketRows.length;
}

function resolveBucketProjectionInputForDb(
  database: DatabaseSyncInstance,
  summaryInput: WriteProcessedProjectionInput,
  bucket: SummaryBucketKey | undefined,
): { input: WriteProcessedProjectionInput; bucketRow?: SummaryBucketRow } {
  if (!bucket || summaryInput.class !== 'recent_summary' || summaryInput.id) {
    return { input: summaryInput };
  }
  const sourceServerId = bucket.sourceServerId.trim() || 'local';
  const targetKey = bucket.targetKey;
  const bucketIndex = Math.floor(bucket.bucketIndex);
  const existing = database.prepare(`
    SELECT generation, projection_id, updated_at
    FROM context_summary_buckets
    WHERE source_server_id = ? AND target_key = ? AND bucket_index = ?
  `).get(sourceServerId, targetKey, bucketIndex) as {
    generation: number;
    projection_id: string;
    updated_at: number;
  } | undefined;
  let projectionId = existing?.projection_id || randomUUID();
  let generation = existing ? Number(existing.generation) : 0;
  const priorRow = database.prepare(
    'SELECT status, content_json, updated_at FROM context_processed_local WHERE id = ?',
  ).get(projectionId) as { status: string | null; content_json: string; updated_at: number } | undefined;
  // Never reuse a retired/archived bucket row or overwrite a user-edited
  // summary; rotate to a fresh UUID and increment generation instead.
  let rotated = false;
  if (priorRow) {
    const priorContent = parseJson<Record<string, unknown>>(priorRow.content_json, {});
    const isInactive = (priorRow.status ?? 'active') !== 'active';
    const isManuallyEdited = priorContent.manuallyEdited === true;
    if (isInactive || isManuallyEdited) {
      projectionId = randomUUID();
      generation += 1;
      rotated = true;
    }
  }
  const baseUpdatedAt = summaryInput.updatedAt ?? Date.now();
  const priorUpdatedAt = Math.max(
    existing ? Number(existing.updated_at) : -Infinity,
    !rotated && priorRow ? Number(priorRow.updated_at) : -Infinity,
  );
  const monotonicUpdatedAt = Number.isFinite(priorUpdatedAt)
    ? Math.max(baseUpdatedAt, priorUpdatedAt + 1)
    : baseUpdatedAt;
  return {
    input: {
      ...summaryInput,
      id: projectionId,
      updatedAt: monotonicUpdatedAt,
    },
    bucketRow: {
      sourceServerId,
      targetKey,
      bucketIndex,
      generation,
      projectionId,
      updatedAt: monotonicUpdatedAt,
    },
  };
}

export function getSummaryBucket(
  sourceServerId: string,
  targetKey: string,
  bucketIndex: number,
): SummaryBucketRow | undefined {
  const database = ensureDb();
  const row = database.prepare(`
    SELECT source_server_id, target_key, bucket_index, generation, projection_id, updated_at
    FROM context_summary_buckets
    WHERE source_server_id = ? AND target_key = ? AND bucket_index = ?
  `).get(sourceServerId.trim() || 'local', targetKey, Math.floor(bucketIndex)) as {
    source_server_id: string;
    target_key: string;
    bucket_index: number;
    generation: number;
    projection_id: string;
    updated_at: number;
  } | undefined;
  if (!row) return undefined;
  return {
    sourceServerId: row.source_server_id,
    targetKey: row.target_key,
    bucketIndex: Number(row.bucket_index),
    generation: Number(row.generation),
    projectionId: row.projection_id,
    updatedAt: Number(row.updated_at),
  };
}

function removePendingForceFlushTargetForDb(database: DatabaseSyncInstance, targetKey: string): string[] {
  const trimmed = targetKey.trim();
  const raw = internalGetContextMeta(database, PENDING_FORCE_FLUSH_TARGETS_META_KEY);
  const current = parseJson<string[]>(raw, []).filter((k): k is string => typeof k === 'string' && k.length > 0);
  const next = current.filter((k) => k !== trimmed);
  if (next.length !== current.length) {
    internalSetContextMeta(database, PENDING_FORCE_FLUSH_TARGETS_META_KEY, JSON.stringify(next));
  }
  return next;
}

function assertJobClaimOwnerForDb(
  database: DatabaseSyncInstance,
  jobId: string,
  expectedClaimOwner: string | undefined,
): boolean {
  if (expectedClaimOwner === undefined) return true;
  const row = database.prepare(
    'SELECT status, claim_owner FROM context_jobs WHERE id = ?',
  ).get(jobId) as { status?: string; claim_owner?: string | null } | undefined;
  return row?.status === 'running' && row.claim_owner === expectedClaimOwner;
}

function reconcileDirtyTargetAfterDeleteForDb(database: DatabaseSyncInstance, target: ContextTargetRef): void {
  const targetKey = serializeContextTarget(target);
  const stats = database.prepare(`
    SELECT COUNT(*) AS cnt, MIN(created_at) AS oldest, MAX(created_at) AS newest
    FROM context_staged_events
    WHERE target_key = ?
  `).get(targetKey) as { cnt?: number; oldest?: number | null; newest?: number | null } | undefined;
  const count = Number(stats?.cnt ?? 0);
  if (count <= 0) {
    database.prepare('DELETE FROM context_dirty_targets WHERE target_key = ?').run(targetKey);
    removePendingForceFlushTargetForDb(database, targetKey);
    return;
  }
  const namespaceKey = serializeContextNamespace(target.namespace);
  const namespaceColumns = namespaceFilterColumnValues(target.namespace);
  const oldest = Number(stats?.oldest ?? 0);
  const newest = Number(stats?.newest ?? oldest);
  database.prepare(`
    INSERT INTO context_dirty_targets (
      target_key, namespace_key, scope, enterprise_id, workspace_id, user_id, project_id,
      target_kind, session_name, event_count, oldest_event_at, newest_event_at, last_trigger, pending_job_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
    ON CONFLICT(target_key) DO UPDATE SET
      namespace_key = excluded.namespace_key,
      scope = excluded.scope,
      enterprise_id = excluded.enterprise_id,
      workspace_id = excluded.workspace_id,
      user_id = excluded.user_id,
      project_id = excluded.project_id,
      target_kind = excluded.target_kind,
      session_name = excluded.session_name,
      event_count = excluded.event_count,
      oldest_event_at = excluded.oldest_event_at,
      newest_event_at = excluded.newest_event_at,
      pending_job_id = NULL
  `).run(
    targetKey,
    namespaceKey,
    ...namespaceColumns,
    target.kind,
    target.sessionName ?? null,
    count,
    oldest,
    newest,
  );
}

export function commitMaterialization(input: MaterializationCommitInput): MaterializationCommitResult {
  assertMemoryDaemonEnabled();
  const database = ensureDb();
  return runImmediateWithBusyRetry(database, 'commitMaterialization', () => {
    if (!assertJobClaimOwnerForDb(database, input.completeJobId, input.expectedClaimOwner)) {
      throw new Error('materialization_job_claim_lost');
    }
    archiveEventsForMaterializationForDb(database, input.archiveEvents, input.archivedAt);
    const resolvedSummary = resolveBucketProjectionInputForDb(database, input.summaryProjection, input.summaryBucket);
    const summary = writeProcessedProjectionForDb(database, resolvedSummary.input);
    if (resolvedSummary.bucketRow) {
      const b = resolvedSummary.bucketRow;
      database.prepare(`
        INSERT INTO context_summary_buckets (
          source_server_id, target_key, bucket_index, generation, projection_id, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(source_server_id, target_key, bucket_index) DO UPDATE SET
          generation = excluded.generation,
          projection_id = excluded.projection_id,
          updated_at = excluded.updated_at
      `).run(b.sourceServerId, b.targetKey, b.bucketIndex, b.generation, b.projectionId, b.updatedAt);
    }
    const durable = input.durableProjection ? writeProcessedProjectionForDb(database, input.durableProjection) : undefined;
    // Read LIVE replication state inside the transaction so concurrent ACK,
    // requeue, or sibling commits are never overwritten by a stale pre-SDK
    // snapshot.
    const nsKey = serializeContextNamespace(input.replication.namespace);
    const liveRepl = database.prepare(
      'SELECT pending_projection_ids_json, last_replicated_at, last_error FROM context_replication_state WHERE namespace_key = ?',
    ).get(nsKey) as {
      pending_projection_ids_json: string;
      last_replicated_at: number | null;
      last_error: string | null;
    } | undefined;
    const livePending = liveRepl
      ? parseJson<string[]>(liveRepl.pending_projection_ids_json, [])
      : input.replication.priorPendingProjectionIds;
    const pendingProjectionIds = Array.from(new Set([
      ...livePending,
      summary.id,
      ...(durable ? [durable.id] : []),
    ]));
    setReplicationStateForDb(database, input.replication.namespace, {
      pendingProjectionIds,
      lastReplicatedAt: liveRepl && typeof liveRepl.last_replicated_at === 'number'
        ? liveRepl.last_replicated_at
        : input.replication.lastReplicatedAt,
      lastError: liveRepl
        ? (typeof liveRepl.last_error === 'string' ? liveRepl.last_error : undefined)
        : input.replication.lastError,
    });
    deleteStagedEventsByIdsForDb(database, input.deleteStagedEventIds);
    updateContextJobForDb(database, input.completeJobId, 'completed', { now: input.completedAt });
    reconcileDirtyTargetAfterDeleteForDb(database, input.clearDirty);
    return { summaryProjection: summary, durableProjection: durable };
  });
}

/**
 * Atomically abandon a filtered/exhausted materialization batch in ONE
 * transaction. When daemon memory is disabled before execution, returns
 * `{ abandoned: false, paused: true }` without deleting staged events or
 * mutating job/dirty state so the batch can resume cleanly once re-enabled.
 */
export function abandonMaterializationBatch(input: MaterializationAbandonInput): MaterializationAbandonResult {
  if (!isMemoryDaemonEnabled()) return { abandoned: false, paused: true };
  const database = ensureDb();
  return runImmediateWithBusyRetry(database, 'abandonMaterializationBatch', () => {
    if (!isMemoryDaemonEnabled()) return { abandoned: false, paused: true };
    if (!assertJobClaimOwnerForDb(database, input.completeJobId, input.expectedClaimOwner)) {
      return { abandoned: false, claimLost: true };
    }
    if (input.deleteTentativeNamespace) {
      deleteTentativeProjectionsForDb(database, input.deleteTentativeNamespace, 'recent_summary');
    }
    archiveEventsForMaterializationForDb(database, input.archiveEvents, input.archivedAt);
    deleteStagedEventsByIdsForDb(database, input.deleteStagedEventIds);
    updateContextJobForDb(database, input.completeJobId, 'completed', {
      now: input.completedAt,
      ...(input.completionError ? { error: input.completionError } : {}),
    });
    reconcileDirtyTargetAfterDeleteForDb(database, input.clearDirty);
    return { abandoned: true };
  });
}

export function ensureContextNamespace(input: CanonicalNamespaceInput | ContextNamespace, now = Date.now()): ContextNamespaceRow {
  assertMemoryDaemonEnabled();
  const database = ensureDb();
  return ensureContextNamespaceForDb(database, input, now);
}

export function listContextNamespaces(filters: {
  scope?: MemoryScope;
  userId?: string;
  projectId?: string;
  rootSessionId?: string;
  sessionTreeId?: string;
} = {}): ContextNamespaceRow[] {
  const database = ensureDb();
  const conditions: string[] = [];
  const params: string[] = [];
  if (filters.scope) { conditions.push('scope = ?'); params.push(filters.scope); }
  if (filters.userId) { conditions.push('user_id = ?'); params.push(filters.userId); }
  if (filters.projectId) { conditions.push('project_id = ?'); params.push(filters.projectId); }
  if (filters.rootSessionId) { conditions.push('root_session_id = ?'); params.push(filters.rootSessionId); }
  if (filters.sessionTreeId) { conditions.push('session_tree_id = ?'); params.push(filters.sessionTreeId); }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = database.prepare(`SELECT * FROM context_namespaces ${where} ORDER BY created_at ASC, id ASC`).all(...params) as Array<Record<string, unknown>>;
  return rows.map(namespaceRowFromDb);
}

export function getContextNamespaceById(id: string): ContextNamespaceRow | null {
  const database = ensureDb();
  const row = database.prepare('SELECT * FROM context_namespaces WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? namespaceRowFromDb(row) : null;
}

export function writeContextObservation(input: ContextObservationInput): ContextObservationRow {
  assertMemoryDaemonEnabled();
  const database = ensureDb();
  database.exec('BEGIN IMMEDIATE');
  try {
    const row = upsertContextObservationForDb(database, input);
    database.exec('COMMIT');
    return row;
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}

export interface ContextObservationQueryFilters {
  namespaceId?: string;
  namespaceIds?: readonly string[];
  scope?: MemoryScope;
  class?: ObservationClass;
  state?: ObservationState | readonly ObservationState[];
  projectionId?: string;
  withoutProjection?: boolean;
  after?: number;
  before?: number;
  query?: string;
  limit?: number;
  offset?: number;
}

function buildObservationQueryWhere(
  database: DatabaseSyncInstance,
  filters: ContextObservationQueryFilters,
): { empty: true } | { empty: false; where: string; params: Array<string | number>; jsTextFilter?: string } {
  const namespaceIds = filters.namespaceIds === undefined
    ? undefined
    : [...new Set(filters.namespaceIds.filter((id) => typeof id === 'string' && id.length > 0))];
  const states = filters.state === undefined
    ? undefined
    : typeof filters.state === 'string'
      ? [filters.state]
      : [...new Set(filters.state)];
  if (
    namespaceIds?.length === 0
    || states?.length === 0
    || (filters.withoutProjection && filters.projectionId)
  ) {
    return { empty: true };
  }

  const conditions: string[] = [];
  const params: Array<string | number> = [];
  if (filters.namespaceId) {
    conditions.push('namespace_id = ?');
    params.push(filters.namespaceId);
  }
  if (namespaceIds) {
    conditions.push(`namespace_id IN (${namespaceIds.map(() => '?').join(',')})`);
    params.push(...namespaceIds);
  }
  if (filters.scope) {
    conditions.push('scope = ?');
    params.push(filters.scope);
  }
  if (filters.class) {
    conditions.push('class = ?');
    params.push(filters.class);
  }
  if (states) {
    conditions.push(`state IN (${states.map(() => '?').join(',')})`);
    params.push(...states);
  }
  if (filters.projectionId) {
    conditions.push('projection_id = ?');
    params.push(filters.projectionId);
  } else if (filters.withoutProjection) {
    conditions.push("COALESCE(projection_id, '') = ''");
  }
  if (typeof filters.after === 'number' && Number.isFinite(filters.after)) {
    conditions.push('created_at >= ?');
    params.push(filters.after);
  }
  if (typeof filters.before === 'number' && Number.isFinite(filters.before)) {
    conditions.push('created_at <= ?');
    params.push(filters.before);
  }
  const trimmedQuery = filters.query?.trim();
  let jsTextFilter: string | undefined;
  if (trimmedQuery) {
    if (typeof database.function === 'function') {
      conditions.push('imcodes_obs_matches_query(class, content_json, source_event_ids_json, ?) = 1');
      params.push(trimmedQuery);
    } else {
      jsTextFilter = trimmedQuery;
    }
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  return { empty: false, where, params, jsTextFilter };
}

function observationMatchesJsTextFilter(row: ContextObservationRow, query: string): boolean {
  const haystack = observationSearchHaystack({
    observationClass: row.class,
    content: row.content,
    sourceEventIds: row.sourceEventIds,
  });
  return memoryTextMatchesQuery(haystack, query);
}

export function listContextObservations(filters: ContextObservationQueryFilters = {}): ContextObservationRow[] {
  const limit = filters.limit === undefined
    ? undefined
    : Number.isFinite(filters.limit)
      ? Math.max(0, Math.floor(filters.limit))
      : 0;
  if (limit === 0) return [];
  const offset = filters.offset !== undefined && Number.isFinite(filters.offset)
    ? Math.max(0, Math.floor(filters.offset))
    : 0;

  const database = ensureDb();
  const built = buildObservationQueryWhere(database, filters);
  if (built.empty) return [];

  if (!built.jsTextFilter) {
    const uniqueNsIds = filters.namespaceIds === undefined
      ? undefined
      : [...new Set(filters.namespaceIds.filter((id) => typeof id === 'string' && id.length > 0))];
    if (uniqueNsIds && uniqueNsIds.length > 1 && uniqueNsIds.length <= 32 && !filters.namespaceId && limit !== undefined) {
      // Query each namespace individually so SQLite walks
      // idx_context_observations_ns_proj_updated (namespace_id=?, ...) in
      // (updated_at DESC, id ASC) order with zero TEMP B-TREE sort.
      const perNsLimit = offset + limit;
      const merged: ContextObservationRow[] = [];
      for (const nsId of uniqueNsIds) {
        const sub = buildObservationQueryWhere(database, { ...filters, namespaceIds: undefined, namespaceId: nsId });
        if (sub.empty) continue;
        const rows = database.prepare(`
          SELECT *
            FROM context_observations
            ${sub.where}
           ORDER BY updated_at DESC, id ASC
           LIMIT ?
        `).all(...sub.params, perNsLimit) as Array<Record<string, unknown>>;
        for (const raw of rows) merged.push(observationRowFromDb(raw));
      }
      merged.sort((a, b) => (b.updatedAt - a.updatedAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return merged.slice(offset, offset + limit);
    }
    const queryParams = [...built.params];
    let paginationSql = '';
    if (limit !== undefined) {
      paginationSql = offset > 0 ? 'LIMIT ? OFFSET ?' : 'LIMIT ?';
      queryParams.push(limit);
      if (offset > 0) queryParams.push(offset);
    } else if (offset > 0) {
      paginationSql = 'LIMIT -1 OFFSET ?';
      queryParams.push(offset);
    }
    const rows = database.prepare(`
      SELECT *
        FROM context_observations
        ${built.where}
       ORDER BY updated_at DESC, id ASC
       ${paginationSql}
    `).all(...queryParams) as Array<Record<string, unknown>>;
    return rows.map(observationRowFromDb);
  }

  // Fallback for runtimes without DatabaseSync.prototype.function(): scan in keyset batches.
  const matched: ContextObservationRow[] = [];
  let cursorUpdatedAt: number | undefined;
  let cursorId: string | undefined;
  let skipped = 0;
  const batchSize = 256;
  for (;;) {
    const batchConditions = built.where ? [built.where.slice('WHERE '.length)] : [];
    const batchParams = [...built.params];
    if (cursorUpdatedAt !== undefined && cursorId !== undefined) {
      batchConditions.push('(updated_at < ? OR (updated_at = ? AND id > ?))');
      batchParams.push(cursorUpdatedAt, cursorUpdatedAt, cursorId);
    }
    const batchWhere = batchConditions.length > 0 ? `WHERE ${batchConditions.join(' AND ')}` : '';
    const batch = database.prepare(`
      SELECT *
        FROM context_observations
        ${batchWhere}
       ORDER BY updated_at DESC, id ASC
       LIMIT ?
    `).all(...batchParams, batchSize) as Array<Record<string, unknown>>;
    if (batch.length === 0) break;
    for (const raw of batch) {
      const obs = observationRowFromDb(raw);
      if (observationMatchesJsTextFilter(obs, built.jsTextFilter)) {
        if (skipped < offset) {
          skipped++;
        } else {
          matched.push(obs);
          if (limit !== undefined && matched.length >= limit) return matched;
        }
      }
    }
    const last = batch[batch.length - 1]!;
    cursorUpdatedAt = Number(last.updated_at);
    cursorId = String(last.id);
    if (batch.length < batchSize) break;
  }
  return matched;
}

export function countContextObservationsByNamespace(
  filters: Omit<ContextObservationQueryFilters, 'limit' | 'offset'> = {},
): { total: number; countsByNamespace: Map<string, number> } {
  const countsByNamespace = new Map<string, number>();
  const database = ensureDb();
  const built = buildObservationQueryWhere(database, filters);
  if (built.empty) return { total: 0, countsByNamespace };

  if (!built.jsTextFilter) {
    const rows = database.prepare(`
      SELECT namespace_id, COUNT(*) AS count
        FROM context_observations
        ${built.where}
       GROUP BY namespace_id
    `).all(...built.params) as Array<{ namespace_id: string; count: number }>;
    let total = 0;
    for (const row of rows) {
      const count = Number(row.count) || 0;
      if (count <= 0) continue;
      countsByNamespace.set(String(row.namespace_id), count);
      total += count;
    }
    return { total, countsByNamespace };
  }

  let total = 0;
  let cursorUpdatedAt: number | undefined;
  let cursorId: string | undefined;
  const batchSize = 256;
  for (;;) {
    const batchConditions = built.where ? [built.where.slice('WHERE '.length)] : [];
    const batchParams = [...built.params];
    if (cursorUpdatedAt !== undefined && cursorId !== undefined) {
      batchConditions.push('(updated_at < ? OR (updated_at = ? AND id > ?))');
      batchParams.push(cursorUpdatedAt, cursorUpdatedAt, cursorId);
    }
    const batchWhere = batchConditions.length > 0 ? `WHERE ${batchConditions.join(' AND ')}` : '';
    const batch = database.prepare(`
      SELECT *
        FROM context_observations
        ${batchWhere}
       ORDER BY updated_at DESC, id ASC
       LIMIT ?
    `).all(...batchParams, batchSize) as Array<Record<string, unknown>>;
    if (batch.length === 0) break;
    for (const raw of batch) {
      const obs = observationRowFromDb(raw);
      if (observationMatchesJsTextFilter(obs, built.jsTextFilter)) {
        countsByNamespace.set(obs.namespaceId, (countsByNamespace.get(obs.namespaceId) ?? 0) + 1);
        total++;
      }
    }
    const last = batch[batch.length - 1]!;
    cursorUpdatedAt = Number(last.updated_at);
    cursorId = String(last.id);
    if (batch.length < batchSize) break;
  }
  return { total, countsByNamespace };
}

export function listStartupContextObservations(namespaceIds: readonly string[], limit: number): ContextObservationRow[] {
  const ids = [...new Set(namespaceIds.filter((id) => typeof id === 'string' && id.length > 0))];
  const safeLimit = Math.max(0, Math.min(100, Math.floor(limit)));
  if (ids.length === 0 || safeLimit === 0) return [];
  const database = ensureDb();
  const rows: ContextObservationRow[] = [];
  const chunkSize = 500;
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => '?').join(',');
    const chunkRows = database.prepare(`
      SELECT *
        FROM context_observations
       WHERE namespace_id IN (${placeholders})
         AND state IN ('active', 'promoted')
         AND projection_id IS NULL
         AND class <> 'skill_candidate'
       ORDER BY updated_at DESC, id ASC
       LIMIT ?
    `).all(...chunk, safeLimit) as Array<Record<string, unknown>>;
    rows.push(...chunkRows.map(observationRowFromDb));
  }
  return rows
    .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
    .slice(0, safeLimit);
}

export function getContextObservationById(id: string): ContextObservationRow | null {
  const database = ensureDb();
  const row = database.prepare('SELECT * FROM context_observations WHERE id = ?')
    .get(id) as Record<string, unknown> | undefined;
  return row ? observationRowFromDb(row) : null;
}

export function updateContextObservationText(input: {
  observationId: string;
  text: string;
  fingerprint?: string;
  observationClass?: ObservationClass;
  ownerUserId?: string;
  createdByUserId?: string;
  updatedByUserId?: string;
  now?: number;
}): ContextObservationRow | null {
  assertMemoryDaemonEnabled();
  const database = ensureDb();
  const now = input.now ?? Date.now();
  const text = input.text.trim();
  if (!text) throw new Error('observation text is required');
  database.exec('BEGIN IMMEDIATE');
  try {
    const existingRow = database.prepare('SELECT * FROM context_observations WHERE id = ?')
      .get(input.observationId) as Record<string, unknown> | undefined;
    if (!existingRow) {
      database.exec('COMMIT');
      return null;
    }
    const existing = observationRowFromDb(existingRow);
    const observationClass = input.observationClass ?? existing.class;
    const content = {
      ...existing.content,
      text,
      ...(input.ownerUserId && typeof existing.content.ownerUserId !== 'string' ? { ownerUserId: input.ownerUserId } : {}),
      ...(input.createdByUserId && typeof existing.content.createdByUserId !== 'string' ? { createdByUserId: input.createdByUserId } : {}),
      ...(input.updatedByUserId ? { updatedByUserId: input.updatedByUserId } : {}),
    };
    const fingerprint = input.fingerprint ?? existing.fingerprint;
    const textHash = computeObservationTextHash(text);
    assertValidObservationInput({
      namespaceId: existing.namespaceId,
      scope: existing.scope,
      class: observationClass,
      origin: existing.origin,
      fingerprint,
      content,
      text,
      textHash,
      sourceEventIds: existing.sourceEventIds,
      projectionId: existing.projectionId,
      state: existing.state,
      confidence: existing.confidence,
    });
    const conflict = database.prepare(`
      SELECT id FROM context_observations
      WHERE namespace_id = ? AND class = ? AND fingerprint = ? AND text_hash = ? AND id <> ?
      LIMIT 1
    `).get(existing.namespaceId, observationClass, fingerprint, textHash, input.observationId) as { id: string } | undefined;
    if (conflict) throw new Error(`observation update conflicts with existing observation ${conflict.id}`);
    database.prepare(`
      UPDATE context_observations
      SET class = ?, fingerprint = ?, content_json = ?, text_hash = ?, updated_at = ?
      WHERE id = ?
    `).run(observationClass, fingerprint, JSON.stringify(content), textHash, now, input.observationId);
    if (existing.projectionId) {
      const projection = database.prepare(`
        SELECT id, namespace_key, class, content_json, summary_fingerprint
        FROM context_processed_local
        WHERE id = ?
      `).get(existing.projectionId) as {
        id: string;
        namespace_key: string;
        class: string;
        content_json: string;
        summary_fingerprint: string | null;
      } | undefined;
      if (projection) {
        const projectionContent = parseJson<Record<string, unknown>>(projection.content_json, {});
        const nextProjectionContent = {
          ...projectionContent,
          text,
          summary: text,
          ...(input.ownerUserId && typeof projectionContent.ownerUserId !== 'string' ? { ownerUserId: input.ownerUserId } : {}),
          ...(input.createdByUserId && typeof projectionContent.createdByUserId !== 'string' ? { createdByUserId: input.createdByUserId } : {}),
          ...(input.updatedByUserId ? { updatedByUserId: input.updatedByUserId } : {}),
        };
        const nextSummaryFingerprint = projection.summary_fingerprint ? projectionFingerprint(text) : null;
        if (nextSummaryFingerprint) {
          const projectionConflict = database.prepare(`
            SELECT id FROM context_processed_local
            WHERE namespace_key = ? AND class = ? AND summary_fingerprint = ? AND id <> ?
            LIMIT 1
          `).get(projection.namespace_key, projection.class, nextSummaryFingerprint, projection.id) as { id: string } | undefined;
          if (projectionConflict) throw new Error(`projection update conflicts with existing projection ${projectionConflict.id}`);
        }
        database.prepare(`
          UPDATE context_processed_local
          SET summary = ?,
              content_json = ?,
              content_hash = ?,
              updated_at = ?,
              summary_fingerprint = ?,
              embedding = NULL,
              embedding_source = NULL
          WHERE id = ?
        `).run(
          text,
          JSON.stringify(nextProjectionContent),
          projectionContentHash(text, nextProjectionContent),
          now,
          nextSummaryFingerprint,
          projection.id,
        );
      }
    }
    const updatedRow = database.prepare('SELECT * FROM context_observations WHERE id = ?')
      .get(input.observationId) as Record<string, unknown> | undefined;
    database.exec('COMMIT');
    return updatedRow ? observationRowFromDb(updatedRow) : null;
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}

export function updateProcessedProjectionSummary(input: {
  projectionId: string;
  summary: string;
  ownerUserId?: string;
  createdByUserId?: string;
  updatedByUserId?: string;
  now?: number;
}): ProcessedContextProjection | null {
  clearPanelReadCache();
  const database = ensureDb();
  const now = input.now ?? Date.now();
  const summary = input.summary.trim();
  if (!summary) throw new Error('memory summary is required');
  database.exec('BEGIN IMMEDIATE');
  try {
    const existingRow = database.prepare('SELECT * FROM context_processed_local WHERE id = ?')
      .get(input.projectionId) as Record<string, unknown> | undefined;
    if (!existingRow) {
      database.exec('COMMIT');
      return null;
    }
    const projectionClass = String(existingRow.class) as ProcessedContextClass;
    const namespaceKey = String(existingRow.namespace_key);
    const priorContent = parseJson<Record<string, unknown>>(existingRow.content_json, {});
    const nextContent = {
      ...priorContent,
      summary,
      text: summary,
      manuallyEdited: true,
      ...(input.ownerUserId && typeof priorContent.ownerUserId !== 'string' ? { ownerUserId: input.ownerUserId } : {}),
      ...(input.createdByUserId && typeof priorContent.createdByUserId !== 'string' ? { createdByUserId: input.createdByUserId } : {}),
      ...(input.updatedByUserId ? { updatedByUserId: input.updatedByUserId } : {}),
    };
    const nextSummaryFingerprint = typeof existingRow.summary_fingerprint === 'string' && existingRow.summary_fingerprint
      ? projectionFingerprint(summary)
      : null;
    if (nextSummaryFingerprint) {
      const conflict = database.prepare(`
        SELECT id FROM context_processed_local
        WHERE namespace_key = ? AND class = ? AND summary_fingerprint = ? AND id <> ?
        LIMIT 1
      `).get(namespaceKey, projectionClass, nextSummaryFingerprint, input.projectionId) as { id: string } | undefined;
      if (conflict) throw new Error(`projection update conflicts with existing projection ${conflict.id}`);
    }
    const nextContentJson = JSON.stringify(nextContent);
    database.prepare(`
      UPDATE context_processed_local
      SET summary = ?,
          content_json = ?,
          content_hash = ?,
          updated_at = ?,
          summary_fingerprint = ?,
          is_noise = ?,
          embedding = NULL,
          embedding_source = NULL
      WHERE id = ?
    `).run(
      summary,
      nextContentJson,
      projectionContentHash(summary, nextContent),
      now,
      nextSummaryFingerprint,
      isMemoryNoiseSummary(summary) ? 1 : 0,
      input.projectionId,
    );

    const observationRows = database.prepare('SELECT * FROM context_observations WHERE projection_id = ?')
      .all(input.projectionId) as Array<Record<string, unknown>>;
    for (const observationRow of observationRows) {
      const observation = observationRowFromDb(observationRow);
      const nextObservationContent = {
        ...observation.content,
        summary,
        text: summary,
        projectionClass,
        ...(input.ownerUserId && typeof observation.content.ownerUserId !== 'string' ? { ownerUserId: input.ownerUserId } : {}),
        ...(input.createdByUserId && typeof observation.content.createdByUserId !== 'string' ? { createdByUserId: input.createdByUserId } : {}),
        ...(input.updatedByUserId ? { updatedByUserId: input.updatedByUserId } : {}),
      };
      const observationFingerprint = projectionFingerprint(summary);
      const textHash = computeObservationTextHash(summary);
      const conflict = database.prepare(`
        SELECT id FROM context_observations
        WHERE namespace_id = ? AND class = ? AND fingerprint = ? AND text_hash = ? AND id <> ?
        LIMIT 1
      `).get(observation.namespaceId, observation.class, observationFingerprint, textHash, observation.id) as { id: string } | undefined;
      if (conflict) throw new Error(`observation update conflicts with existing observation ${conflict.id}`);
      database.prepare(`
        UPDATE context_observations
        SET fingerprint = ?, content_json = ?, text_hash = ?, updated_at = ?
        WHERE id = ?
      `).run(observationFingerprint, JSON.stringify(nextObservationContent), textHash, now, observation.id);
    }

    const updatedRow = database.prepare('SELECT * FROM context_processed_local WHERE id = ?')
      .get(input.projectionId) as Record<string, unknown> | undefined;
    database.exec('COMMIT');
    return updatedRow ? processedProjectionFromRow(updatedRow) : null;
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}

const PURGEABLE_SHARED_SCOPES_SQL = "('project_shared', 'workspace_shared', 'org_shared')";

function deleteObservationsByIdsForDb(database: DatabaseSyncInstance, observationIds: readonly string[]): number {
  const uniqueIds = Array.from(new Set(observationIds.map((id) => id.trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return 0;
  const placeholders = uniqueIds.map(() => '?').join(', ');
  database.prepare(`DELETE FROM observation_promotion_audit WHERE observation_id IN (${placeholders})`).run(...uniqueIds);
  const deleted = database.prepare(`DELETE FROM context_observations WHERE id IN (${placeholders})`).run(...uniqueIds) as { changes?: number };
  return deleted.changes ?? 0;
}

export function retireProcessedProjectionsByIds(projectionIds: readonly string[]): number {
  const uniqueIds = Array.from(new Set(projectionIds.map((id) => id.trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return 0;
  clearPanelReadCache();
  const database = ensureDb();
  return runImmediateWithBusyRetry(database, 'retireProcessedProjectionsByIds', () => {
    const now = Date.now();
    const placeholders = uniqueIds.map(() => '?').join(', ');
    const obsRows = database
      .prepare(`SELECT id FROM context_observations WHERE projection_id IN (${placeholders})`)
      .all(...uniqueIds) as Array<{ id: string }>;
    deleteObservationsByIdsForDb(database, obsRows.map((row) => row.id));
    // Rotate any active rolling-window bucket pointing at a retired projection
    // ID so the next turn mints a fresh UUID instead of looping against a
    // server tombstone.
    rotateSummaryBucketsForProjectionIdsForDb(database, uniqueIds, now);
    const deleted = database.prepare(`DELETE FROM context_processed_local WHERE id IN (${placeholders})`).run(...uniqueIds) as { changes?: number };
    removeProjectionIdsFromReplicationState(database, uniqueIds);
    return deleted.changes ?? 0;
  });
}

export interface PurgeSharedMemoryByScopeInput {
  scope?: string | null;
  enterpriseId?: string | null;
  workspaceId?: string | null;
  projectId?: string | null;
  actorUserId?: string | null;
}

export interface PurgeSharedMemoryByScopeResult {
  deletedProjections: number;
  deletedObservations: number;
}

function normalizePurgeFilterValue(value?: string | null): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Purge cached shared processed projections and shared observations matching a
 * scope/container/actor ACL invalidation filter. Never deletes owner-private
 * (`personal` or `user_private`) rows or non-matching workspaces/projects/users.
 */
export function purgeSharedMemoryByScope(input: PurgeSharedMemoryByScopeInput): PurgeSharedMemoryByScopeResult {
  const scope = normalizePurgeFilterValue(input.scope);
  const enterpriseId = normalizePurgeFilterValue(input.enterpriseId);
  const hasWorkspaceId = Object.prototype.hasOwnProperty.call(input, 'workspaceId') && input.workspaceId !== undefined;
  const workspaceId = hasWorkspaceId ? normalizePurgeFilterValue(input.workspaceId) : undefined;
  const projectId = normalizePurgeFilterValue(input.projectId);
  const actorUserId = normalizePurgeFilterValue(input.actorUserId);

  // Fail closed against wiping personal/user_private or empty wildcard calls.
  if (scope && scope !== 'project_shared' && scope !== 'workspace_shared' && scope !== 'org_shared') {
    return { deletedProjections: 0, deletedObservations: 0 };
  }
  if (!scope && !enterpriseId && !hasWorkspaceId && !projectId && !actorUserId) {
    return { deletedProjections: 0, deletedObservations: 0 };
  }

  clearPanelReadCache();
  const database = ensureDb();
  return runImmediateWithBusyRetry(database, 'purgeSharedMemoryByScope', () => {
    const projClauses = [`scope IN ${PURGEABLE_SHARED_SCOPES_SQL}`];
    const projParams: string[] = [];
    if (scope) { projClauses.push('scope = ?'); projParams.push(scope); }
    if (enterpriseId) { projClauses.push('enterprise_id = ?'); projParams.push(enterpriseId); }
    if (hasWorkspaceId) {
      if (workspaceId === null) {
        projClauses.push('workspace_id IS NULL');
      } else if (workspaceId) {
        projClauses.push('workspace_id = ?');
        projParams.push(workspaceId);
      }
    }
    if (projectId) { projClauses.push('project_id = ?'); projParams.push(projectId); }
    if (actorUserId) { projClauses.push('user_id = ?'); projParams.push(actorUserId); }

    const projRows = database
      .prepare(`SELECT id FROM context_processed_local WHERE ${projClauses.join(' AND ')}`)
      .all(...projParams) as Array<{ id: string }>;
    const projIds = projRows.map((row) => row.id);

    const obsClauses = [
      `o.scope IN ${PURGEABLE_SHARED_SCOPES_SQL}`,
      `ns.scope IN ${PURGEABLE_SHARED_SCOPES_SQL}`,
    ];
    const obsParams: string[] = [];
    if (scope) { obsClauses.push('o.scope = ?'); obsParams.push(scope); }
    if (enterpriseId) { obsClauses.push('ns.org_id = ?'); obsParams.push(enterpriseId); }
    if (hasWorkspaceId) {
      if (workspaceId === null) {
        obsClauses.push('ns.workspace_id IS NULL');
      } else if (workspaceId) {
        obsClauses.push('ns.workspace_id = ?');
        obsParams.push(workspaceId);
      }
    }
    if (projectId) { obsClauses.push('ns.project_id = ?'); obsParams.push(projectId); }
    if (actorUserId) { obsClauses.push('ns.user_id = ?'); obsParams.push(actorUserId); }

    const matchedObsRows = database
      .prepare(`
        SELECT o.id
        FROM context_observations o
        JOIN context_namespaces ns ON ns.id = o.namespace_id
        WHERE ${obsClauses.join(' AND ')}
      `)
      .all(...obsParams) as Array<{ id: string }>;
    const linkedObsRows = projIds.length > 0
      ? (database
          .prepare(`SELECT id FROM context_observations WHERE scope IN ${PURGEABLE_SHARED_SCOPES_SQL} AND projection_id IN (${projIds.map(() => '?').join(', ')})`)
          .all(...projIds) as Array<{ id: string }>)
      : [];

    const deletedObservations = deleteObservationsByIdsForDb(database, [
      ...matchedObsRows.map((row) => row.id),
      ...linkedObsRows.map((row) => row.id),
    ]);

    let deletedProjections = 0;
    if (projIds.length > 0) {
      const placeholders = projIds.map(() => '?').join(', ');
      const deleted = database
        .prepare(`DELETE FROM context_processed_local WHERE id IN (${placeholders})`)
        .run(...projIds) as { changes?: number };
      deletedProjections = deleted.changes ?? 0;
      removeProjectionIdsFromReplicationState(database, projIds);
    }

    return { deletedProjections, deletedObservations };
  });
}

export function promoteContextObservation(input: {
  observationId: string;
  actorId: string;
  action: 'web_ui_promote' | 'cli_mem_promote' | 'admin_api_promote';
  toScope: MemoryScope;
  reason?: string;
  actorRole?: 'user' | 'workspace_admin' | 'org_admin';
  expectedFromScope?: MemoryScope;
  now?: number;
}): ObservationPromotionAuditRow {
  assertMemoryDaemonEnabled();
  const database = ensureDb();
  const now = input.now ?? Date.now();
  if (!OBSERVATION_PROMOTION_ACTIONS.has(input.action)) {
    throw new Error(`unauthorized observation promotion action: ${String(input.action)}`);
  }
  database.exec('BEGIN IMMEDIATE');
  try {
    const observation = database.prepare('SELECT * FROM context_observations WHERE id = ?').get(input.observationId) as Record<string, unknown> | undefined;
    if (!observation) throw new Error('observation not found');
    const fromScope = String(observation.scope);
    if (!isMemoryScope(fromScope)) throw new Error(`invalid observation scope: ${fromScope}`);
    if (input.expectedFromScope && fromScope !== input.expectedFromScope) {
      throw new Error(`observation scope changed from expected ${input.expectedFromScope} to ${fromScope}`);
    }
    if (isOwnerPrivateMemoryScope(fromScope) && isSharedProjectionScope(input.toScope) && input.actorRole !== 'workspace_admin' && input.actorRole !== 'org_admin') {
      incrementCounter('mem.observation.cross_scope_promotion_blocked', { source: input.action });
      throw new Error(`promotion from ${fromScope} to ${input.toScope} requires administrator authorization`);
    }
    if (!canPromoteScope(fromScope, input.toScope, true)) {
      throw new Error(`promotion from ${fromScope} to ${input.toScope} is not allowed`);
    }
    const auditId = randomUUID();
    database.prepare(`
      INSERT INTO observation_promotion_audit (id, observation_id, actor_id, action, from_scope, to_scope, reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(auditId, input.observationId, input.actorId, input.action, fromScope, input.toScope, input.reason ?? null, now);
    database.prepare('UPDATE context_observations SET state = ?, promoted_at = ?, updated_at = ? WHERE id = ?')
      .run('promoted', now, now, input.observationId);
    database.exec('COMMIT');
    return {
      id: auditId,
      observationId: input.observationId,
      actorId: input.actorId,
      action: input.action,
      fromScope,
      toScope: input.toScope,
      reason: input.reason,
      createdAt: now,
    };
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}

export function rejectAutomaticObservationPromotion(fromScope: MemoryScope, toScope: MemoryScope): void {
  if (!canPromoteScope(fromScope, toScope, false)) {
    throw new Error(`automatic promotion from ${fromScope} to ${toScope} is forbidden`);
  }
}

export function listObservationPromotionAudits(observationId?: string): ObservationPromotionAuditRow[] {
  const database = ensureDb();
  const rows = observationId
    ? database.prepare('SELECT * FROM observation_promotion_audit WHERE observation_id = ? ORDER BY created_at ASC').all(observationId)
    : database.prepare('SELECT * FROM observation_promotion_audit ORDER BY created_at ASC').all();
  return (rows as Array<Record<string, unknown>>).map(auditRowFromDb);
}
export function deleteContextObservation(observationId: string): boolean {
  const database = ensureDb();
  const result = database.prepare('DELETE FROM context_observations WHERE id = ?').run(observationId);
  return ((result as { changes: number }).changes ?? 0) > 0;
}

export function activateContextObservation(observationId: string, now = Date.now()): boolean {
  const database = ensureDb();
  const result = database.prepare('UPDATE context_observations SET state = ?, updated_at = ? WHERE id = ?')
    .run('active', now, observationId);
  return ((result as { changes?: number }).changes ?? 0) > 0;
}


export interface ObservationRepairStats {
  namespacesBackfilled: number;
  observationsBackfilled: number;
  orphanProjectionSourcesRepaired: number;
}

function backfillNamespacesAndObservationsForDb(
  database: DatabaseSyncInstance,
  options: { limit?: number; now?: number } = {},
): ObservationRepairStats {
  const now = options.now ?? Date.now();
  const safeLimit = Math.max(1, Math.min(10_000, Math.floor(options.limit ?? 64)));
  const projectionRows = database.prepare(`
    SELECT id, namespace_key, class, source_event_ids_json, summary, content_json, origin, created_at, updated_at, summary_fingerprint
    FROM context_processed_local
    ORDER BY updated_at DESC, id DESC
    LIMIT ?
  `).all(safeLimit) as Array<Record<string, unknown>>;
  let namespacesBackfilled = 0;
  let observationsBackfilled = 0;
  for (const row of projectionRows) {
    const beforeNamespaceCount = (database.prepare('SELECT COUNT(*) AS count FROM context_namespaces').get() as { count: number }).count;
    const namespace = parseNamespaceKey(String(row.namespace_key));
    const namespaceRow = ensureContextNamespaceForDb(database, namespace, now);
    const afterNamespaceCount = (database.prepare('SELECT COUNT(*) AS count FROM context_namespaces').get() as { count: number }).count;
    if (afterNamespaceCount > beforeNamespaceCount) namespacesBackfilled += 1;
    const content = parseJson<Record<string, unknown>>(row.content_json, {});
    const origin = isMemoryOrigin(row.origin) ? row.origin : inferObservationOrigin(content, 'chat_compacted');
    const beforeObservationCount = (database.prepare('SELECT COUNT(*) AS count FROM context_observations').get() as { count: number }).count;
    upsertProjectionObservationForDb(database, {
      namespace,
      projectionId: String(row.id),
      projectionClass: String(row.class) as ProcessedContextClass,
      sourceEventIds: parseJson<string[]>(row.source_event_ids_json, []),
      summary: String(row.summary),
      content,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      fingerprint: typeof row.summary_fingerprint === 'string' && row.summary_fingerprint
        ? row.summary_fingerprint
        : projectionFingerprint(String(row.summary)),
      origin,
    });
    const afterObservationCount = (database.prepare('SELECT COUNT(*) AS count FROM context_observations').get() as { count: number }).count;
    if (afterObservationCount > beforeObservationCount) observationsBackfilled += 1;
    // namespaceRow is intentionally touched so backfill validates the legacy
    // row's policy binding; old personal rows remain personal/project-bound.
    void namespaceRow;
  }
  if (projectionRows.length < safeLimit) {
    internalSetContextMeta(database, 'migration_namespace_observation_backfilled', '1', now);
  }
  return { namespacesBackfilled, observationsBackfilled, orphanProjectionSourcesRepaired: 0 };
}

function repairObservationStoreForDb(
  database: DatabaseSyncInstance,
  options: { limit?: number; now?: number } = {},
): ObservationRepairStats {
  const stats = backfillNamespacesAndObservationsForDb(database, options);
  const now = options.now ?? Date.now();
  const sourceRows = database.prepare(`
    SELECT id, source_event_ids_json FROM context_processed_local
    WHERE id NOT IN (SELECT DISTINCT projection_id FROM context_projection_sources WHERE projection_id IS NOT NULL)
    LIMIT ?
  `).all(Math.max(1, Math.min(10_000, Math.floor(options.limit ?? 64)))) as Array<{ id: string; source_event_ids_json: string }>;
  let orphanProjectionSourcesRepaired = 0;
  for (const row of sourceRows) {
    const sourceIds = parseJson<string[]>(row.source_event_ids_json, []);
    if (sourceIds.length === 0) continue;
    syncProjectionSourcesForDb(database, row.id, sourceIds);
    orphanProjectionSourcesRepaired += 1;
  }
  internalSetContextMeta(database, 'last_observation_repair_at', String(now), now);
  return {
    ...stats,
    orphanProjectionSourcesRepaired,
  };
}

export function backfillNamespacesAndObservations(options: { limit?: number; now?: number } = {}): ObservationRepairStats {
  const database = ensureDb();
  database.exec('BEGIN IMMEDIATE');
  try {
    const stats = backfillNamespacesAndObservationsForDb(database, options);
    database.exec('COMMIT');
    return stats;
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}

export function repairObservationStore(options: { limit?: number; now?: number } = {}): ObservationRepairStats {
  const database = ensureDb();
  database.exec('BEGIN IMMEDIATE');
  try {
    const stats = repairObservationStoreForDb(database, options);
    database.exec('COMMIT');
    return stats;
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}

// ── Persistent per-projection embeddings ──────────────────────────────────────
//
// The daemon-side recall path used to recompute a Float32Array for every
// candidate's summary on every query (~7 ms × 40 candidates = ~300 ms of pure
// model inference per recall). The server side already stores embeddings
// in pgvector; the daemon needs the same treatment against local SQLite.
//
// These helpers take opaque BLOBs — the embedding.ts module owns encoding
// via encodeEmbedding / decodeEmbedding so the store layer does not depend
// on the model implementation.

export interface ProjectionEmbeddingRow {
  id: string;
  summary: string;
  embedding: Buffer | null;
  /** Summary text used when `embedding` was computed, for staleness checks. */
  embeddingSource: string | null;
}

/** Read the stored embedding BLOB and its source text for a single projection.
 *  Returns `undefined` when the row does not exist. */
export function getProjectionEmbedding(projectionId: string): ProjectionEmbeddingRow | undefined {
  const database = ensureDb();
  const row = database.prepare(
    'SELECT id, summary, embedding, embedding_source FROM context_processed_local WHERE id = ?',
  ).get(projectionId) as
    | { id: string; summary: string; embedding: Buffer | Uint8Array | null; embedding_source: string | null }
    | undefined;
  if (!row) return undefined;
  const embedding = row.embedding == null
    ? null
    : Buffer.isBuffer(row.embedding)
      ? row.embedding
      : Buffer.from(row.embedding);
  return { id: row.id, summary: row.summary, embedding, embeddingSource: row.embedding_source };
}

/** Persist a freshly-computed embedding for an existing projection row.
 *  `source` is the exact text that was embedded — a later write that changes
 *  the summary text invalidates this row on read via the staleness check. */
export function saveProjectionEmbedding(
  projectionId: string,
  embedding: Buffer,
  source: string,
): void {
  if (!isMemoryDaemonEnabled()) return;
  const database = ensureDb();
  database.prepare(
    'UPDATE context_processed_local SET embedding = ?, embedding_source = ? WHERE id = ?',
  ).run(embedding, source, projectionId);
}

/** Read stored embeddings for many projections in one query.
 *  Returns a map keyed by projection id; rows with no stored embedding have
 *  `embedding: null` so the caller can lazy-fill them. */
export function getProjectionEmbeddings(projectionIds: string[]): Map<string, ProjectionEmbeddingRow> {
  if (projectionIds.length === 0) return new Map();
  const database = ensureDb();
  const uniqueIds = Array.from(new Set(projectionIds));
  const out = new Map<string, ProjectionEmbeddingRow>();
  const chunkSize = 500;
  for (let i = 0; i < uniqueIds.length; i += chunkSize) {
    const chunk = uniqueIds.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = database.prepare(
      `SELECT id, summary, embedding, embedding_source
         FROM context_processed_local
        WHERE id IN (${placeholders})`,
    ).all(...chunk) as Array<{
      id: string;
      summary: string;
      embedding: Buffer | Uint8Array | null;
      embedding_source: string | null;
    }>;
    for (const row of rows) {
      const embedding = row.embedding == null
        ? null
        : Buffer.isBuffer(row.embedding)
          ? row.embedding
          : Buffer.from(row.embedding);
      out.set(row.id, { id: row.id, summary: row.summary, embedding, embeddingSource: row.embedding_source });
    }
  }
  return out;
}

/** A projection row that still needs an embedding computed, with just the
 *  fields the backfill needs to derive the embed-source text. */
export interface ProjectionMissingEmbeddingRow {
  id: string;
  namespace: ContextNamespace;
  summary: string;
  content: Record<string, unknown>;
}

/** List projections that have no persisted embedding yet, newest first.
 *  Drives the one-time startup backfill so the recall hot path can rely on
 *  pre-computed candidate vectors instead of recomputing during recall. */
export function listProjectionsMissingEmbedding(limit: number): ProjectionMissingEmbeddingRow[] {
  const database = ensureDb();
  const rows = database.prepare(
    `SELECT id, namespace_key, summary, content_json
       FROM context_processed_local
      WHERE embedding IS NULL
      ORDER BY updated_at DESC
      LIMIT ?`,
  ).all(limit) as Array<{ id: string; namespace_key: string; summary: string; content_json: string | null }>;
  return rows.map((row) => ({
    id: row.id,
    namespace: parseNamespaceKey(String(row.namespace_key)),
    summary: row.summary,
    content: parseJson<Record<string, unknown>>(row.content_json, {}),
  }));
}

/** Count projections with no persisted embedding. Cheap aggregate (no row
 *  materialization) — used by the backfill to report accurate `remaining`. */
export function countProjectionsMissingEmbedding(): number {
  const database = ensureDb();
  const row = database.prepare(
    'SELECT COUNT(*) AS n FROM context_processed_local WHERE embedding IS NULL',
  ).get() as { n: number } | undefined;
  return row?.n ?? 0;
}

/** Narrowing options for {@link listProcessedProjections}. Every field is
 * pushed into SQL so a large namespace is never materialised just to be
 * filtered in JS (a 27k-row namespace cost ~600 ms + a huge structured clone
 * per call). Omit the options object for the legacy "everything" behaviour. */
export interface ListProcessedProjectionsOptions {
  /** Only projections whose content.sessionName equals this. */
  sessionName?: string;
  /** Only projections updated strictly after this unix-ms. */
  updatedAfter?: number;
  /** Stop after this many (post noise-filter) projections. */
  limit?: number;
  /** Skip archived / archived_dedup rows. */
  excludeArchived?: boolean;
}

export function listProcessedProjections(
  namespace: ContextNamespace,
  projectionClass?: ProcessedContextClass,
  options?: ListProcessedProjectionsOptions,
): ProcessedContextProjection[] {
  const database = ensureDb();
  const namespaceKey = serializeContextNamespace(namespace);
  if (options && projectionClass) {
    const clauses = ['namespace_key = ?', 'class = ?'];
    const params: Array<string | number> = [namespaceKey, projectionClass];
    if (typeof options.sessionName === 'string') {
      clauses.push(`${SESSION_NAME_EXPR} = ?`);
      params.push(options.sessionName);
    }
    if (typeof options.updatedAfter === 'number' && Number.isFinite(options.updatedAfter)) {
      clauses.push('updated_at > ?');
      params.push(options.updatedAfter);
    }
    if (options.excludeArchived) clauses.push(NOT_ARCHIVED_SQL);
    const limit = typeof options.limit === 'number' && options.limit > 0 ? Math.floor(options.limit) : Infinity;
    const out: ProcessedContextProjection[] = [];
    for (const row of iterateProcessedNonNoiseOrdered<Record<string, unknown> & { updated_at: unknown }>(
      database,
      '*',
      clauses,
      params,
    )) {
      const projection = processedProjectionFromRow(row, namespace);
      if (isMemoryNoiseSummary(projection.summary)) continue;
      out.push(projection);
      if (out.length >= limit) break;
    }
    return out;
  }
  const rows = projectionClass
    ? database.prepare('SELECT * FROM context_processed_local WHERE namespace_key = ? AND class = ? ORDER BY updated_at DESC').all(namespaceKey, projectionClass)
    : database.prepare('SELECT * FROM context_processed_local WHERE namespace_key = ? ORDER BY updated_at DESC').all(namespaceKey);
  return (rows as Array<Record<string, unknown>>).map((row) => ({
    id: String(row.id),
    namespace,
    class: String(row.class) as ProcessedContextClass,
    origin: isMemoryOrigin(row.origin) ? row.origin : undefined,
    sourceEventIds: parseJson<string[]>(row.source_event_ids_json, []),
    summary: String(row.summary),
    content: parseJson<Record<string, unknown>>(row.content_json, {}),
    contentHash: typeof row.content_hash === 'string' && row.content_hash ? row.content_hash : undefined,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    hitCount: typeof row.hit_count === 'number' ? row.hit_count : 0,
    lastUsedAt: typeof row.last_used_at === 'number' ? row.last_used_at : undefined,
    status: typeof row.status === 'string' ? row.status as ProcessedContextProjectionStatus : 'active',
  })).filter((projection) => !isMemoryNoiseSummary(projection.summary));
}

export function hasProcessedProjectionsInNamespace(namespace: ContextNamespace): boolean {
  const database = ensureDb();
  const namespaceKey = serializeContextNamespace(namespace);
  // Early exit on the first non-noise row instead of loading every summary.
  for (const row of database.prepare(`
    SELECT summary
      FROM context_processed_local
     WHERE namespace_key = ?
  `).iterate(namespaceKey) as Iterable<{ summary?: string }>) {
    if (!isMemoryNoiseSummary(row.summary)) return true;
  }
  return false;
}

export function listProcessedProjectionsByIds(namespace: ContextNamespace, projectionIds: readonly string[]): ProcessedContextProjection[] {
  if (projectionIds.length === 0) return [];
  const database = ensureDb();
  const namespaceKey = serializeContextNamespace(namespace);
  const orderedIds = [...new Set(projectionIds.filter((id) => typeof id === 'string' && id.length > 0))];
  const byId = new Map<string, ProcessedContextProjection>();
  const chunkSize = 500;
  for (let i = 0; i < orderedIds.length; i += chunkSize) {
    const chunk = orderedIds.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = database.prepare(
      `SELECT * FROM context_processed_local WHERE namespace_key = ? AND id IN (${placeholders})`,
    ).all(namespaceKey, ...chunk) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const projection = processedProjectionFromRow(row, namespace);
      if (!isMemoryNoiseSummary(projection.summary)) byId.set(projection.id, projection);
    }
  }
  return orderedIds.flatMap((id) => {
    const projection = byId.get(id);
    return projection ? [projection] : [];
  });
}

/** Newest non-noise, non-archived summary timestamp of one class for a
 * (namespace, target-column expression) pair. Walks the index in
 * `updated_at DESC` order and stops at the first usable row, so the cost is
 * O(rows skipped), never O(namespace). */
function latestNonNoiseUpdatedAt(
  namespaceKey: string,
  projectionClass: 'recent_summary' | 'master_summary',
  extraClauses: readonly string[],
  extraParams: readonly string[],
): number | undefined {
  const database = ensureDb();
  // Filter confirmed noise (is_noise = 1) in SQL while still running
  // isMemoryNoiseSummary in JS so un-backfilled legacy noise rows (0 or NULL)
  // are never surfaced and normal NULL rows are not missed before backfill completes.
  const clauses = ['namespace_key = ?', 'class = ?', NOT_ARCHIVED_SQL, ...extraClauses];
  for (const row of iterateProcessedNonNoiseOrdered<{ updated_at: unknown; summary: unknown }>(
    database,
    'updated_at, summary',
    clauses,
    [namespaceKey, projectionClass, ...extraParams],
  )) {
    if (isMemoryNoiseSummary(typeof row.summary === 'string' ? row.summary : undefined)) continue;
    const updatedAt = Number(row.updated_at);
    if (Number.isFinite(updatedAt)) return updatedAt;
  }
  return undefined;
}

export function getLatestRecentSummaryUpdatedAtForTarget(target: ContextTargetRef): number | undefined {
  const namespaceKey = serializeContextNamespace(target.namespace);
  if (target.kind === 'project') {
    return latestNonNoiseUpdatedAt(namespaceKey, 'recent_summary', [`${TARGET_KIND_EXPR} = 'project'`], []);
  }
  const sessionName = target.sessionName;
  if (!sessionName) return undefined;
  return latestNonNoiseUpdatedAt(
    namespaceKey,
    'recent_summary',
    [`COALESCE(${TARGET_KIND_EXPR}, '') = 'session'`, `${SESSION_NAME_EXPR} = ?`],
    [sessionName],
  );
}

export interface LatestRecentSummarySession {
  sessionName: string;
  namespace: ContextNamespace;
  updatedAt: number;
}

export function listLatestRecentSummarySessions(limit = 1000): LatestRecentSummarySession[] {
  const safeLimit = Math.max(0, Math.min(5000, Math.floor(limit)));
  if (safeLimit === 0) return [];
  const database = ensureDb();
  // Until the maintenance step has built the covering index (first run after an
  // upgrade) this GROUP BY degrades to a full-table json scan - 5.7 s cold on a
  // 1 GB store, longer than the RPC budget. The sweep is periodic housekeeping,
  // so report "nothing yet" and let a later poll run it on the index.
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(PROCESSED_SESSION_SUMMARY_INDEX)) return [];
  // One covering-index GROUP BY yields the newest row per (namespace, session);
  // the noise check then touches only that one candidate row per session, with
  // a per-session early-exit fallback when the newest row is noise. This
  // replaces a full-class scan + json parse of every summary every 15 s.
  const groupStmt = database.prepare(`
    SELECT namespace_key,
           ${SESSION_NAME_EXPR} AS session_name,
           MAX(updated_at) AS newest
      FROM context_processed_local
     WHERE class = 'recent_summary'
       AND ${NOT_ARCHIVED_SQL}
       AND ${SESSION_NAME_EXPR} IS NOT NULL
     GROUP BY namespace_key, session_name
     ORDER BY newest DESC
     LIMIT ? OFFSET ?
  `);
  const newestRowsStmt = database.prepare(`
    SELECT summary
      FROM context_processed_local
     WHERE namespace_key = ?
       AND class = 'recent_summary'
       AND ${SESSION_NAME_EXPR} = ?
       AND updated_at = ?
       AND ${NOT_ARCHIVED_SQL}
  `);
  let result: LatestRecentSummarySession[] = [];
  const pageSize = Math.min(safeLimit, 500);
  paging: for (let offset = 0; ; offset += pageSize) {
    const candidates = groupStmt.all(pageSize, offset) as Array<Record<string, unknown>>;
    for (const row of candidates) {
      if (typeof row.session_name !== 'string') continue;
      const namespaceKey = String(row.namespace_key);
      const newest = Number(row.newest);
      if (!Number.isFinite(newest)) continue;
      // Candidates arrive newest-first by RAW timestamp, and a noise fallback
      // can only LOWER a session's timestamp - so once the result is full and
      // the next candidate's raw newest is already below the current cut-off,
      // no remaining candidate can enter the top `safeLimit`.
      if (result.length >= safeLimit && newest < result[safeLimit - 1]!.updatedAt) break paging;
      let updatedAt: number | undefined = newest;
      const newestRows = newestRowsStmt.all(namespaceKey, row.session_name, newest) as Array<{ summary?: unknown }>;
      if (newestRows.every((r) => isMemoryNoiseSummary(typeof r.summary === 'string' ? r.summary : undefined))) {
        updatedAt = latestNonNoiseUpdatedAt(namespaceKey, 'recent_summary', [`${SESSION_NAME_EXPR} = ?`], [row.session_name]);
      }
      if (updatedAt === undefined) continue;
      result.push({ sessionName: row.session_name, namespace: parseNamespaceKey(namespaceKey), updatedAt });
      if (result.length > safeLimit) {
        result.sort((x, y) => y.updatedAt - x.updatedAt);
        result = result.slice(0, safeLimit);
      } else if (result.length === safeLimit) {
        result.sort((x, y) => y.updatedAt - x.updatedAt);
      }
    }
    if (candidates.length < pageSize) break;
  }
  return result.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function findLatestSessionSummaryNamespace(sessionName: string): ContextNamespace | undefined {
  const trimmed = sessionName.trim();
  if (!trimmed) return undefined;
  const database = ensureDb();
  for (const row of database.prepare(`
    SELECT namespace_key, summary
      FROM context_processed_local
     WHERE class IN ('recent_summary', 'master_summary')
       AND ${NOT_ARCHIVED_SQL}
       AND ${SESSION_NAME_EXPR} = ?
     ORDER BY updated_at DESC
  `).iterate(trimmed) as Iterable<{ namespace_key?: unknown; summary?: unknown }>) {
    if (typeof row.namespace_key !== 'string') continue;
    if (isMemoryNoiseSummary(typeof row.summary === 'string' ? row.summary : undefined)) continue;
    return parseNamespaceKey(row.namespace_key);
  }
  return undefined;
}

export function getLatestMasterSummaryUpdatedAt(sessionName: string, namespace: ContextNamespace): number | undefined {
  return latestNonNoiseUpdatedAt(
    serializeContextNamespace(namespace),
    'master_summary',
    [`${SESSION_NAME_EXPR} = ?`],
    [sessionName],
  );
}

/** Returns a map of namespace_key → projection IDs for all local projections. */
export function listAllProcessedProjectionsByNamespace(): Map<string, string[]> {
  const database = ensureDb();
  const rows = database.prepare('SELECT namespace_key, id FROM context_processed_local').all() as Array<{ namespace_key: string; id: string }>;
  const result = new Map<string, string[]>();
  for (const row of rows) {
    const ids = result.get(row.namespace_key) ?? [];
    ids.push(row.id);
    result.set(row.namespace_key, ids);
  }
  return result;
}

export interface ProcessedProjectionQuery {
  scope?: ContextScope | MemoryScope;
  enterpriseId?: string;
  workspaceId?: string;
  userId?: string;
  projectId?: string;
  /**
   * Explicit management/read compatibility for legacy local personal rows that
   * were written before durable owner ids were available. This widens only
   * `personal` owner matching to include missing/daemon-local owners; different
   * real users remain excluded.
   */
  includeLegacyPersonalOwner?: boolean;
  projectionClass?: ProcessedContextClass;
  query?: string;
  limit?: number;
  includeArchived?: boolean;
}

export interface ProcessedProjectionStats {
  totalRecords: number;
  matchedRecords: number;
  recentSummaryCount: number;
  durableCandidateCount: number;
  projectCount: number;
  stagedEventCount: number;
  dirtyTargetCount: number;
  pendingJobCount: number;
}

function projectionFromPanelRow(row: Record<string, unknown>): ProcessedContextProjection {
  return {
    id: String(row.id),
    namespace: parseNamespaceKey(String(row.namespace_key)),
    class: String(row.class) as ProcessedContextClass,
    origin: isMemoryOrigin(row.origin) ? row.origin : undefined,
    sourceEventIds: parseJson<string[]>(row.source_event_ids_json, []),
    summary: String(row.summary),
    content: parseJson<Record<string, unknown>>(row.content_json, {}),
    contentHash: typeof row.content_hash === 'string' && row.content_hash ? row.content_hash : undefined,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    hitCount: typeof row.hit_count === 'number' ? row.hit_count : 0,
    lastUsedAt: typeof row.last_used_at === 'number' ? row.last_used_at : undefined,
    status: typeof row.status === 'string' ? row.status as ProcessedContextProjectionStatus : 'active',
  };
}

export interface ProcessedProjectionNamespaceFilter {
  scope?: ContextScope | MemoryScope;
  enterpriseId?: string;
  workspaceId?: string;
  userId?: string;
  projectId?: string;
  includeLegacyPersonalOwner?: boolean;
  exactEmptyFields?: boolean;
}

export interface ProcessedProjectionSearchFilters {
  namespaceFilters: readonly ProcessedProjectionNamespaceFilter[];
  rowUserId?: string;
  rowIncludeLegacyPersonalOwner?: boolean;
  projectionClass?: ProcessedContextClass;
  includeArchived?: boolean;
  after?: number;
  before?: number;
  query?: string;
  limit?: number;
  offset?: number;
}

function appendExactEmptyFieldFilterSql(
  conditions: string[],
  params: (string | number)[],
  column: string,
  value: string | undefined,
): void {
  if (hasFilterValue(value)) {
    conditions.push(`${column} = ?`);
    params.push(value);
  } else {
    conditions.push(`(${column} IS NULL OR TRIM(${column}) = '')`);
  }
}

function appendProcessedNamespaceGroupSql(
  conditions: string[],
  params: (string | number)[],
  namespaceFilters: readonly ProcessedProjectionNamespaceFilter[],
): boolean {
  if (namespaceFilters.length === 0) return false;
  const branches: string[] = [];
  for (const filter of namespaceFilters) {
    const branchConds: string[] = [];
    if (filter.exactEmptyFields) {
      if (filter.projectId === undefined) {
        branchConds.push('1 = 0');
      } else {
        if (hasFilterValue(filter.scope)) {
          branchConds.push('scope = ?');
          params.push(filter.scope);
        }
        appendExactEmptyFieldFilterSql(branchConds, params, 'enterprise_id', filter.enterpriseId);
        appendExactEmptyFieldFilterSql(branchConds, params, 'workspace_id', filter.workspaceId);
        appendExactEmptyFieldFilterSql(branchConds, params, 'project_id', filter.projectId);
        if (hasFilterValue(filter.userId)) {
          if (filter.includeLegacyPersonalOwner && filter.scope === 'personal') {
            branchConds.push("(user_id = ? OR user_id IS NULL OR TRIM(user_id) = '' OR user_id = ?)");
            params.push(filter.userId, LEGACY_DAEMON_LOCAL_USER_ID);
          } else {
            branchConds.push('user_id = ?');
            params.push(filter.userId);
          }
        } else if (filter.includeLegacyPersonalOwner && filter.scope === 'personal') {
          branchConds.push("(user_id IS NULL OR TRIM(user_id) = '' OR user_id = ?)");
          params.push(LEGACY_DAEMON_LOCAL_USER_ID);
        } else {
          branchConds.push("(user_id IS NULL OR TRIM(user_id) = '')");
        }
      }
    } else {
      appendNamespaceFilterSql(branchConds, params, filter);
    }
    branches.push(branchConds.length > 0 ? `(${branchConds.join(' AND ')})` : '1 = 1');
  }
  conditions.push(`(${branches.join(' OR ')})`);
  return true;
}

function buildProcessedSearchWhere(
  database: DatabaseSyncInstance,
  filters: ProcessedProjectionSearchFilters,
): { empty: true } | { empty: false; where: string; params: Array<string | number>; jsTextFilter?: string } {
  const conditions: string[] = [];
  const params: Array<string | number> = [];
  if (!filters.includeArchived) {
    conditions.push("status = 'active'");
  }
  if (!appendProcessedNamespaceGroupSql(conditions, params, filters.namespaceFilters)) {
    return { empty: true };
  }
  if (filters.rowUserId) {
    if (filters.rowIncludeLegacyPersonalOwner) {
      conditions.push("(user_id = ? OR (scope = 'personal' AND (user_id IS NULL OR TRIM(user_id) = '' OR user_id = ?)))");
      params.push(filters.rowUserId, LEGACY_DAEMON_LOCAL_USER_ID);
    } else {
      conditions.push('user_id = ?');
      params.push(filters.rowUserId);
    }
  }
  if (filters.projectionClass) {
    conditions.push('class = ?');
    params.push(filters.projectionClass);
  }
  appendProcessedNoiseVisibilitySql(database, conditions, params);
  if (typeof filters.after === 'number' && Number.isFinite(filters.after)) {
    conditions.push('created_at >= ?');
    params.push(filters.after);
  }
  if (typeof filters.before === 'number' && Number.isFinite(filters.before)) {
    conditions.push('created_at <= ?');
    params.push(filters.before);
  }
  const trimmedQuery = filters.query?.trim();
  let jsTextFilter: string | undefined;
  if (trimmedQuery) {
    if (typeof database.function === 'function') {
      conditions.push('imcodes_proj_matches_query(summary, content_json, class, source_event_ids_json, ?) = 1');
      params.push(trimmedQuery);
    } else {
      jsTextFilter = trimmedQuery;
    }
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  return { empty: false, where, params, jsTextFilter };
}

function projectionMatchesJsTextFilter(projection: ProcessedContextProjection, query: string): boolean {
  const content = projectionSemanticContent(projection.content);
  const contentRecord = content && typeof content === 'object' && !Array.isArray(content)
    ? content as Record<string, unknown>
    : undefined;
  const haystack = [
    projection.summary,
    contentRecord ? JSON.stringify(contentRecord) : undefined,
    projection.class,
    ...projection.sourceEventIds,
  ].filter((value): value is string => typeof value === 'string' && value.length > 0).join(' ').toLowerCase();
  return memoryTextMatchesQuery(haystack, query);
}

export function countProcessedProjectionsForSearch(
  filters: Omit<ProcessedProjectionSearchFilters, 'limit' | 'offset'>,
): {
  total: number;
  recentSummaryCount: number;
  durableCandidateCount: number;
  projectIds: Set<string>;
} {
  const projectIds = new Set<string>();
  const database = ensureDb();
  const built = buildProcessedSearchWhere(database, filters);
  if (built.empty) {
    return { total: 0, recentSummaryCount: 0, durableCandidateCount: 0, projectIds };
  }

  if (!built.jsTextFilter) {
    const rows = database.prepare(`
      SELECT COALESCE(project_id, '') AS project_id, class, COUNT(*) AS count
        FROM context_processed_local
        ${built.where}
       GROUP BY COALESCE(project_id, ''), class
    `).all(...built.params) as Array<{ project_id: string; class: string; count: number }>;
    let total = 0;
    let recentSummaryCount = 0;
    let durableCandidateCount = 0;
    for (const row of rows) {
      const count = Number(row.count) || 0;
      if (count <= 0) continue;
      total += count;
      if (row.class === 'recent_summary') recentSummaryCount += count;
      if (row.class === 'durable_memory_candidate') durableCandidateCount += count;
      projectIds.add(String(row.project_id ?? ''));
    }
    return { total, recentSummaryCount, durableCandidateCount, projectIds };
  }

  const rows = database.prepare(`
    SELECT id, namespace_key, class, origin, source_event_ids_json,
           summary, content_json, content_hash, created_at, updated_at, hit_count,
           last_used_at, status
      FROM context_processed_local
      ${built.where}
  `).all(...built.params) as Array<Record<string, unknown>>;
  let total = 0;
  let recentSummaryCount = 0;
  let durableCandidateCount = 0;
  for (const raw of rows) {
    const projection = projectionFromPanelRow(raw);
    if (!projectionMatchesJsTextFilter(projection, built.jsTextFilter)) continue;
    total++;
    if (projection.class === 'recent_summary') recentSummaryCount++;
    if (projection.class === 'durable_memory_candidate') durableCandidateCount++;
    projectIds.add(projection.namespace.projectId ?? '');
  }
  return { total, recentSummaryCount, durableCandidateCount, projectIds };
}

export function listProcessedProjectionsForSearch(
  filters: ProcessedProjectionSearchFilters,
): ProcessedContextProjection[] {
  const limit = filters.limit === undefined
    ? undefined
    : Number.isFinite(filters.limit)
      ? Math.max(0, Math.floor(filters.limit))
      : 0;
  if (limit === 0) return [];
  const offset = filters.offset !== undefined && Number.isFinite(filters.offset)
    ? Math.max(0, Math.floor(filters.offset))
    : 0;

  const database = ensureDb();
  const built = buildProcessedSearchWhere(database, filters);
  if (built.empty) return [];

  if (!built.jsTextFilter) {
    const queryParams = [...built.params];
    let paginationSql = '';
    if (limit !== undefined) {
      paginationSql = offset > 0 ? 'LIMIT ? OFFSET ?' : 'LIMIT ?';
      queryParams.push(limit);
      if (offset > 0) queryParams.push(offset);
    } else if (offset > 0) {
      paginationSql = 'LIMIT -1 OFFSET ?';
      queryParams.push(offset);
    }
    const rows = database.prepare(`
      SELECT id, namespace_key, class, origin, source_event_ids_json,
             summary, content_json, content_hash, created_at, updated_at, hit_count,
             last_used_at, status
        FROM context_processed_local
        ${built.where}
       ORDER BY CASE WHEN class = 'durable_memory_candidate' THEN 0 ELSE 1 END ASC, updated_at DESC
       ${paginationSql}
    `).all(...queryParams) as Array<Record<string, unknown>>;
    return rows.map(projectionFromPanelRow);
  }

  const rows = database.prepare(`
    SELECT id, namespace_key, class, origin, source_event_ids_json,
           summary, content_json, content_hash, created_at, updated_at, hit_count,
           last_used_at, status
      FROM context_processed_local
      ${built.where}
     ORDER BY CASE WHEN class = 'durable_memory_candidate' THEN 0 ELSE 1 END ASC, updated_at DESC
  `).all(...built.params) as Array<Record<string, unknown>>;
  const matched = rows
    .map(projectionFromPanelRow)
    .filter((projection) => projectionMatchesJsTextFilter(projection, built.jsTextFilter!));
  return limit === undefined ? matched.slice(offset) : matched.slice(offset, offset + limit);
}

export function queryProcessedProjections(filters: ProcessedProjectionQuery = {}): ProcessedContextProjection[] {
  const cached = panelCacheGet<ProcessedContextProjection[]>('records', filters);
  if (cached) return cached;
  const database = ensureDb();
  const normalizedQuery = filters.query?.trim().toLowerCase() ?? '';

  const limit = typeof filters.limit === 'number' && filters.limit > 0 ? filters.limit : 50;

  // Build indexed WHERE predicates. Namespace filter columns are denormalized
  // from namespace_key so owner/project management queries do not have to scan
  // every row and then parse/filter in JS.
  const conditions: string[] = [];
  const params: (string | number)[] = [];

  if (!filters.includeArchived) {
    conditions.push("status = 'active'");
  }

  appendNamespaceFilterSql(conditions, params, filters);

  if (filters.projectionClass) {
    conditions.push('class = ?');
    params.push(filters.projectionClass);
  }
  // Noise is materialized at write time; never parse summaries while opening
  // the panel.  A bounded LIKE predicate keeps management search from turning
  // into an unbounded JS scan when a text query is supplied.
  appendProcessedNoiseVisibilitySql(database, conditions, params);
  if (normalizedQuery) {
    appendTextSearchSql(conditions, params, normalizedQuery);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  // Apply pagination after all namespace/query/noise filters. The previous
  // limit-before-filter shape could hide older matching project rows behind
  // newer rows from other projects and made exact projection/source lookups
  // unreliable for privacy-safe read tools.
  const candidateLimit = normalizedQuery ? Math.min(1000, Math.max(limit * 4, 100)) : limit;
  // Never select embedding/blob columns for the management list.  The old
  // SELECT * pulled every vector through the worker even though the panel
  // only renders these scalar projection fields, making a 50-row page
  // needlessly compete with startup work.
  const sql = `SELECT id, namespace_key, class, origin, source_event_ids_json,
      summary, content_json, content_hash, created_at, updated_at, hit_count,
      last_used_at, status
    FROM context_processed_local ${where} ORDER BY updated_at DESC LIMIT ?`;
  const rows = database.prepare(sql).all(...params, candidateLimit) as Array<Record<string, unknown>>;

  const filtered = rows
    .map(projectionFromPanelRow)
    .filter((projection) => !normalizedQuery || memoryTextMatchesQuery(
      `${projection.summary}\n${JSON.stringify(projectionSemanticContent(projection.content))}`,
      normalizedQuery,
    ));

  const result = filtered.slice(0, limit);
  panelCacheSet('records', filters, result);
  return result;
}

/** Increment hit_count and update last_used_at for a list of recalled projection IDs. */
export function recordMemoryHits(ids: string[]): void {
  if (ids.length === 0 || !isMemoryDaemonEnabled()) return;
  const database = ensureDb();
  const now = Date.now();
  const stmt = database.prepare('UPDATE context_processed_local SET hit_count = hit_count + 1, last_used_at = ? WHERE id = ?');
  for (const id of ids) {
    stmt.run(now, id);
  }
}

export function getProcessedProjectionStats(filters: ProcessedProjectionQuery = {}): ProcessedProjectionStats {
  const cached = panelCacheGet<ProcessedProjectionStats>('stats', filters);
  if (cached) return cached;
  const database = ensureDb();
  const normalizedQuery = filters.query?.trim().toLowerCase() ?? '';
  const conditions: string[] = [];
  const params: (string | number)[] = [];
  if (!filters.includeArchived) {
    conditions.push("status = 'active'");
  }
  appendNamespaceFilterSql(conditions, params, filters);
  if (filters.projectionClass) {
    conditions.push('class = ?');
    params.push(filters.projectionClass);
  }
  const baseConditions = [...conditions];
  const baseParams = [...params];
  appendProcessedNoiseVisibilitySql(database, conditions, params);
  appendProcessedNoiseVisibilitySql(database, baseConditions, baseParams);
  if (normalizedQuery) {
    appendTextSearchSql(conditions, params, normalizedQuery);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const aggregate = database.prepare(`
    SELECT
      COUNT(*) AS total_records,
      SUM(CASE WHEN class = 'recent_summary' THEN 1 ELSE 0 END) AS recent_summary_count,
      SUM(CASE WHEN class = 'durable_memory_candidate' THEN 1 ELSE 0 END) AS durable_candidate_count,
      COUNT(DISTINCT project_id) AS project_count
    FROM context_processed_local WHERE ${baseConditions.join(' AND ')}
  `).get(...baseParams) as Record<string, unknown>;
  const matchedAggregate = normalizedQuery
    ? database.prepare('SELECT COUNT(*) AS matched_records FROM context_processed_local ' + where).get(...params) as Record<string, unknown>
    : aggregate;
  const matchedRecords = Number(matchedAggregate.matched_records ?? matchedAggregate.total_records ?? 0) || 0;
  const totalRecords = Number(aggregate.total_records ?? 0) || 0;
  const recentSummaryCount = Number(aggregate.recent_summary_count ?? 0) || 0;
  const durableCandidateCount = Number(aggregate.durable_candidate_count ?? 0) || 0;
  // Project count is the indexed processed projection aggregate. Pending
  // projects are represented by listMemoryProjectSummaries and must not make
  // this hot stats path perform a UNION/full-table distinct scan.
  const projectCount = Number(aggregate.project_count ?? 0) || 0;
  const pending = getPendingContextStats(filters);
  const result = {
    totalRecords,
    matchedRecords,
    recentSummaryCount,
    durableCandidateCount,
    projectCount,
    stagedEventCount: pending.stagedEventCount,
    dirtyTargetCount: pending.dirtyTargetCount,
    pendingJobCount: pending.pendingJobCount,
  };
  panelCacheSet('stats', filters, result);
  return result;
}

export function listMemoryProjectSummaries(filters: ProcessedProjectionQuery = {}): ContextMemoryProjectView[] {
  const cached = panelCacheGet<ContextMemoryProjectView[]>('projects', filters);
  if (cached) return cached;
  const database = ensureDb();
  const conditions: string[] = [];
  const params: (string | number)[] = [];
  if (!filters.includeArchived) {
    conditions.push("status = 'active'");
  }
  appendNamespaceFilterSql(conditions, params, filters);
  if (filters.projectionClass) {
    conditions.push('class = ?');
    params.push(filters.projectionClass);
  }
  appendProcessedNoiseVisibilitySql(database, conditions, params);
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = database.prepare(`
    SELECT project_id,
           COUNT(*) AS total_records,
           SUM(CASE WHEN class = 'recent_summary' THEN 1 ELSE 0 END) AS recent_summary_count,
           SUM(CASE WHEN class = 'durable_memory_candidate' THEN 1 ELSE 0 END) AS durable_candidate_count,
           MAX(updated_at) AS updated_at
    FROM context_processed_local
    ${where}
    AND project_id IS NOT NULL AND project_id <> ''
    GROUP BY project_id
    ORDER BY updated_at DESC
    LIMIT 200
  `).all(...params) as Array<Record<string, unknown>>;

  const projects = new Map<string, ContextMemoryProjectView>();
  for (const row of rows) {
    const projectId = typeof row.project_id === 'string' ? row.project_id.trim() : '';
    if (!projectId) continue;
    projects.set(projectId, {
      projectId,
      displayName: projectId,
      totalRecords: Number(row.total_records ?? 0) || 0,
      recentSummaryCount: Number(row.recent_summary_count ?? 0) || 0,
      durableCandidateCount: Number(row.durable_candidate_count ?? 0) || 0,
      pendingEventCount: 0,
      updatedAt: Number(row.updated_at) || undefined,
    });
  }

  const pendingConditions: string[] = [];
  const pendingParams: (string | number)[] = [];
  appendNamespaceFilterSql(pendingConditions, pendingParams, filters);
  pendingConditions.push("project_id IS NOT NULL AND project_id <> ''");
  const pendingWhere = pendingConditions.length > 0 ? `WHERE ${pendingConditions.join(' AND ')}` : '';
  const pendingRows = database.prepare(`
    SELECT project_id, COUNT(*) AS pending_event_count
    FROM context_staged_events
    ${pendingWhere}
    GROUP BY project_id
    ORDER BY MAX(created_at) DESC
    LIMIT 200
  `).all(...pendingParams) as Array<Record<string, unknown>>;
  for (const row of pendingRows) {
    const projectId = typeof row.project_id === 'string' ? row.project_id.trim() : '';
    if (!projectId) continue;
    const current = projects.get(projectId) ?? {
      projectId,
      displayName: projectId,
      totalRecords: 0,
      recentSummaryCount: 0,
      durableCandidateCount: 0,
      pendingEventCount: 0,
    };
    current.pendingEventCount = Number(row.pending_event_count ?? 0) || 0;
    projects.set(projectId, current);
  }

  const result = Array.from(projects.values())
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || b.totalRecords - a.totalRecords || a.projectId.localeCompare(b.projectId))
    .slice(0, 200);
  panelCacheSet('projects', filters, result);
  return result;
}

function getPendingContextStats(filters: ProcessedProjectionQuery): {
  stagedEventCount: number;
  dirtyTargetCount: number;
  pendingJobCount: number;
  projectCount: number;
} {
  const database = ensureDb();
  const dirtyConditions: string[] = [];
  const dirtyParams: (string | number)[] = [];
  appendNamespaceFilterSql(dirtyConditions, dirtyParams, filters);
  const dirtyWhere = dirtyConditions.length > 0 ? `WHERE ${dirtyConditions.join(' AND ')}` : '';
  const dirtyStats = database.prepare(`
    SELECT COALESCE(SUM(event_count), 0) AS staged_event_count,
           COUNT(*) AS dirty_target_count,
           COUNT(DISTINCT project_id) AS project_count
    FROM context_dirty_targets ${dirtyWhere}
  `).get(...dirtyParams) as Record<string, unknown>;
  const jobConditions: string[] = ["status IN ('pending', 'running')"];
  const jobParams: (string | number)[] = [];
  appendNamespaceFilterSql(jobConditions, jobParams, filters);
  const jobStats = database.prepare(`
    SELECT COUNT(*) AS pending_job_count, COUNT(DISTINCT project_id) AS project_count
    FROM context_jobs WHERE ${jobConditions.join(' AND ')}
  `).get(...jobParams) as Record<string, unknown>;
  const projectStats = database.prepare(`
    SELECT COUNT(*) AS project_count FROM (
      SELECT DISTINCT project_id FROM context_dirty_targets ${dirtyWhere}
      UNION
      SELECT DISTINCT project_id FROM context_jobs WHERE ${jobConditions.join(' AND ')}
    ) WHERE project_id IS NOT NULL AND project_id <> ''
  `).get(...dirtyParams, ...jobParams) as Record<string, unknown>;
  const stagedEventCount = Number(dirtyStats.staged_event_count ?? 0) || 0;
  const dirtyTargetCount = Number(dirtyStats.dirty_target_count ?? 0) || 0;
  const pendingJobCount = Number(jobStats.pending_job_count ?? 0) || 0;
  const projectCount = Number(projectStats.project_count ?? 0) || 0;

  return {
    stagedEventCount,
    dirtyTargetCount,
    pendingJobCount,
    projectCount,
  };
}

const STAGED_RECONCILE_BATCH_SIZE = 256;
const STAGED_RECONCILE_CURSOR_KEY = 'staged_reconcile_rowid';

/** Reconcile at most one projection batch; the cursor keeps startup bounded. */
function reconcileMaterializedStagedEventsBatchForDb(
  database: DatabaseSyncInstance,
  limit = STAGED_RECONCILE_BATCH_SIZE,
): boolean {
  if (!database.prepare('SELECT 1 FROM context_staged_events LIMIT 1').get()) return true;
  const cursorRaw = internalGetContextMeta(database, STAGED_RECONCILE_CURSOR_KEY);
  const cursor = cursorRaw && Number.isSafeInteger(Number(cursorRaw)) ? Number(cursorRaw) : 0;
  const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
  const projectionRows = database.prepare(`
    SELECT rowid, source_event_ids_json
    FROM context_processed_local
    WHERE rowid > ?
    ORDER BY rowid ASC
    LIMIT ?
  `).all(cursor, safeLimit) as Array<{ rowid: number; source_event_ids_json: string }>;
  if (projectionRows.length === 0) return true;
  // Collect only the source IDs referenced by this bounded projection batch and
  // delete by PRIMARY KEY in chunks, never scanning or loading context_staged_events.
  const candidateIds = new Set<string>();
  for (const row of projectionRows) {
    for (const sourceId of parseJson<string[]>(row.source_event_ids_json, [])) {
      if (typeof sourceId === 'string' && sourceId.length > 0) candidateIds.add(sourceId);
    }
  }
  if (candidateIds.size > 0) {
    const uniqueIds = Array.from(candidateIds);
    const chunkSize = 500;
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const chunk = uniqueIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      database.prepare(`DELETE FROM context_staged_events WHERE id IN (${placeholders})`).run(...chunk);
    }
  }
  const nextCursor = Number(projectionRows[projectionRows.length - 1]!.rowid);
  if (nextCursor !== cursor) {
    internalSetContextMeta(database, STAGED_RECONCILE_CURSOR_KEY, String(nextCursor));
  }
  return projectionRows.length < safeLimit;
}

function reconcileMaterializedStagedEvents(database: DatabaseSyncInstance): void {
  // Retained as a bounded startup pass; idle maintenance advances the cursor.
  reconcileMaterializedStagedEventsBatchForDb(database);
}

export function reconcileMaterializedStagedEventsBatch(limit = STAGED_RECONCILE_BATCH_SIZE): boolean {
  return reconcileMaterializedStagedEventsBatchForDb(ensureDb(), limit);
}

export function getLocalProcessedFreshness(namespace: ContextNamespace, now = Date.now()): ContextFreshness {
  const database = ensureDb();
  const namespaceKey = serializeContextNamespace(namespace);
  const row = database.prepare(
    'SELECT updated_at FROM context_processed_local WHERE namespace_key = ? ORDER BY updated_at DESC LIMIT 1',
  ).get(namespaceKey) as Record<string, unknown> | undefined;
  const baseFreshness = classifyTimestampFreshness(
    row ? Number(row.updated_at) : undefined,
    now,
    getLocalProcessedFreshMs(),
  );
  // If base freshness is 'fresh', also check replication state for staleness signals
  if (baseFreshness === 'fresh') {
    const replState = getReplicationState(namespace);
    if (replState) {
      // Pending projections indicate incomplete replication → stale
      if (replState.pendingProjectionIds && replState.pendingProjectionIds.length > 0) return 'stale';
      // Replication error indicates unhealthy pipeline → stale
      if (replState.lastError) return 'stale';
    }
  }
  return baseFreshness;
}

/**
 * Transaction-free body of {@link setReplicationState}: upserts replication
 * state directly on `database` with NO ensureDb. This function does not itself
 * open a transaction (the public wrapper did not either). Returns the same
 * constructed {@link ContextReplicationState} value as the public function.
 */
export function setReplicationStateForDb(database: DatabaseSyncInstance, namespace: ContextNamespace, state: Omit<ContextReplicationState, 'namespace'>): ContextReplicationState {
  const namespaceKey = serializeContextNamespace(namespace);
  // A materialization or replication poll may have captured pending ids
  // before the noise reclassification batch ran. Do not re-enqueue known
  // noise on a stale state write; genuinely missing ids still report errors.
  // Lookup by PRIMARY KEY `id` in bounded chunks (<=500 < SQLite's 999 host
  // parameter limit) and filter namespace_key/is_noise in JS so SQLite never
  // falls back to scanning idx_context_processed_local_namespace.
  const noiseIds = new Set<string>();
  if (state.pendingProjectionIds.length > 0) {
    const uniqueIds = Array.from(new Set(state.pendingProjectionIds));
    const chunkSize = 500;
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const chunk = uniqueIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = database.prepare(`
        SELECT id, namespace_key, is_noise
        FROM context_processed_local
        WHERE id IN (${placeholders})
      `).all(...chunk) as Array<{ id: string; namespace_key: string; is_noise: number }>;
      for (const row of rows) {
        if (row.namespace_key === namespaceKey && Number(row.is_noise) === 1) {
          noiseIds.add(row.id);
        }
      }
    }
  }
  const value: ContextReplicationState = {
    namespace,
    lastReplicatedAt: state.lastReplicatedAt,
    pendingProjectionIds: noiseIds.size > 0
      ? state.pendingProjectionIds.filter(id => !noiseIds.has(id))
      : state.pendingProjectionIds,
    lastError: state.lastError,
  };
  const nextPendingJson = JSON.stringify(value.pendingProjectionIds);
  const nextLastReplicatedAt = value.lastReplicatedAt ?? null;
  const nextLastError = value.lastError ?? null;
  const existing = database.prepare(
    'SELECT pending_projection_ids_json, last_replicated_at, last_error FROM context_replication_state WHERE namespace_key = ?',
  ).get(namespaceKey) as { pending_projection_ids_json: string; last_replicated_at: number | null; last_error: string | null } | undefined;
  if (
    existing
    && existing.pending_projection_ids_json === nextPendingJson
    && existing.last_replicated_at === nextLastReplicatedAt
    && existing.last_error === nextLastError
  ) {
    return value;
  }
  database.prepare(`
    INSERT INTO context_replication_state (namespace_key, pending_projection_ids_json, last_replicated_at, last_error)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(namespace_key) DO UPDATE SET
      pending_projection_ids_json = excluded.pending_projection_ids_json,
      last_replicated_at = excluded.last_replicated_at,
      last_error = excluded.last_error
  `).run(namespaceKey, nextPendingJson, nextLastReplicatedAt, nextLastError);
  return value;
}

export function setReplicationState(namespace: ContextNamespace, state: Omit<ContextReplicationState, 'namespace'>): ContextReplicationState {
  const database = ensureDb();
  return setReplicationStateForDb(database, namespace, state);
}

/**
 * Update only `last_error` for a namespace without overwriting live
 * `pending_projection_ids_json` or `last_replicated_at`.
 */
export function setReplicationError(
  namespace: ContextNamespace,
  lastError: string | undefined,
): ContextReplicationState {
  const database = ensureDb();
  const namespaceKey = serializeContextNamespace(namespace);
  return runImmediateWithBusyRetry(database, 'setReplicationError', () => {
    const existing = database.prepare(
      'SELECT pending_projection_ids_json, last_replicated_at, last_error FROM context_replication_state WHERE namespace_key = ?',
    ).get(namespaceKey) as {
      pending_projection_ids_json: string;
      last_replicated_at: number | null;
      last_error: string | null;
    } | undefined;
    const pendingProjectionIds = existing ? parseJson<string[]>(existing.pending_projection_ids_json, []) : [];
    const lastReplicatedAt = existing && typeof existing.last_replicated_at === 'number'
      ? existing.last_replicated_at
      : undefined;
    const nextError = typeof lastError === 'string' && lastError.length > 0 ? lastError : undefined;
    if (existing && (existing.last_error ?? undefined) === nextError) {
      return { namespace, pendingProjectionIds, lastReplicatedAt, lastError: nextError };
    }
    database.prepare(`
      INSERT INTO context_replication_state (namespace_key, pending_projection_ids_json, last_replicated_at, last_error)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(namespace_key) DO UPDATE SET
        last_error = excluded.last_error
    `).run(namespaceKey, JSON.stringify(pendingProjectionIds), lastReplicatedAt ?? null, nextError ?? null);
    return { namespace, pendingProjectionIds, lastReplicatedAt, lastError: nextError };
  });
}

/**
 * Atomically merge all active non-noise replicable projections into each
 * namespace's live `pending_projection_ids_json` without dropping any
 * concurrently added pending IDs.
 */
export function requeueAllProjectionsForReplication(): number {
  const database = ensureDb();
  return runImmediateWithBusyRetry(database, 'requeueAllProjectionsForReplication', () => {
    const rows = database.prepare(`
      SELECT namespace_key, id
      FROM context_processed_local
      WHERE COALESCE(status, 'active') = 'active'
        AND COALESCE(is_noise, 0) = 0
        AND class IN ('recent_summary', 'durable_memory_candidate')
    `).all() as Array<{ namespace_key: string; id: string }>;
    const byNamespace = new Map<string, string[]>();
    for (const row of rows) {
      const list = byNamespace.get(row.namespace_key) ?? [];
      list.push(row.id);
      byNamespace.set(row.namespace_key, list);
    }
    let requeued = 0;
    for (const [namespaceKey, ids] of byNamespace) {
      if (ids.length === 0) continue;
      const existing = database.prepare(
        'SELECT pending_projection_ids_json, last_replicated_at FROM context_replication_state WHERE namespace_key = ?',
      ).get(namespaceKey) as {
        pending_projection_ids_json: string;
        last_replicated_at: number | null;
      } | undefined;
      const livePending = existing ? parseJson<string[]>(existing.pending_projection_ids_json, []) : [];
      const merged = Array.from(new Set([...livePending, ...ids]));
      const lastReplicatedAt = existing && typeof existing.last_replicated_at === 'number'
        ? existing.last_replicated_at
        : null;
      database.prepare(`
        INSERT INTO context_replication_state (namespace_key, pending_projection_ids_json, last_replicated_at, last_error)
        VALUES (?, ?, ?, NULL)
        ON CONFLICT(namespace_key) DO UPDATE SET
          pending_projection_ids_json = excluded.pending_projection_ids_json,
          last_error = NULL
      `).run(namespaceKey, JSON.stringify(merged), lastReplicatedAt);
      requeued += ids.length;
    }
    return requeued;
  });
}

const PENDING_FORCE_FLUSH_TARGETS_META_KEY = 'pending_force_flush_targets_json';

export function addPendingForceFlushTargets(targetKeys: readonly string[]): string[] {
  const uniqueIncoming = Array.from(new Set(targetKeys.map((k) => k.trim()).filter(Boolean)));
  if (uniqueIncoming.length === 0) return listPendingForceFlushTargets();
  const database = ensureDb();
  return runImmediateWithBusyRetry(database, 'addPendingForceFlushTargets', () => {
    const raw = internalGetContextMeta(database, PENDING_FORCE_FLUSH_TARGETS_META_KEY);
    const current = parseJson<string[]>(raw, []).filter((k): k is string => typeof k === 'string' && k.length > 0);
    const merged = Array.from(new Set([...current, ...uniqueIncoming]));
    internalSetContextMeta(database, PENDING_FORCE_FLUSH_TARGETS_META_KEY, JSON.stringify(merged));
    return merged;
  });
}

export function removePendingForceFlushTarget(targetKey: string): string[] {
  const database = ensureDb();
  return runImmediateWithBusyRetry(database, 'removePendingForceFlushTarget', () =>
    removePendingForceFlushTargetForDb(database, targetKey));
}

export function pruneStalePendingForceFlushTargets(): string[] {
  const database = ensureDb();
  return runImmediateWithBusyRetry(database, 'pruneStalePendingForceFlushTargets', () => {
    const raw = internalGetContextMeta(database, PENDING_FORCE_FLUSH_TARGETS_META_KEY);
    const current = parseJson<string[]>(raw, []).filter((k): k is string => typeof k === 'string' && k.length > 0);
    if (current.length === 0) return [];
    const liveRows = database.prepare('SELECT target_key FROM context_dirty_targets').all() as Array<{ target_key: string }>;
    const liveKeys = new Set(liveRows.map((row) => row.target_key));
    const next = current.filter((k) => liveKeys.has(k));
    if (next.length !== current.length) {
      internalSetContextMeta(database, PENDING_FORCE_FLUSH_TARGETS_META_KEY, JSON.stringify(next));
    }
    return next;
  });
}

export function listPendingForceFlushTargets(): string[] {
  const database = ensureDb();
  const raw = internalGetContextMeta(database, PENDING_FORCE_FLUSH_TARGETS_META_KEY);
  return parseJson<string[]>(raw, []).filter((k): k is string => typeof k === 'string' && k.length > 0);
}

export interface ReplicatedProjectionAckSnapshot {
  id: string;
  updatedAt: number;
  contentHash: string;
}

/**
 * Atomically clear acknowledged projection IDs from `context_replication_state`
 * ONLY when each ID's current local `(updated_at, content_hash)` still matches
 * the uploaded snapshot. If a newer revision landed locally while the upload
 * was in flight, the ID stays in `pendingProjectionIds` for the next sync.
 * Legacy rows with NULL or empty `content_hash` compute their live hash from
 * `summary` and `content_json` inside the transaction.
 */
export function acknowledgeReplicatedProjections(
  namespace: ContextNamespace,
  acked: readonly ReplicatedProjectionAckSnapshot[],
  replicatedAt = Date.now(),
): ContextReplicationState {
  const database = ensureDb();
  const namespaceKey = serializeContextNamespace(namespace);
  return runImmediateWithBusyRetry(database, 'acknowledgeReplicatedProjections', () => {
    const existing = database.prepare(
      'SELECT pending_projection_ids_json, last_replicated_at, last_error FROM context_replication_state WHERE namespace_key = ?',
    ).get(namespaceKey) as {
      pending_projection_ids_json: string;
      last_replicated_at: number | null;
      last_error: string | null;
    } | undefined;
    const currentPending = existing ? parseJson<string[]>(existing.pending_projection_ids_json, []) : [];
    const ackedById = new Map<string, ReplicatedProjectionAckSnapshot>();
    for (const item of acked) {
      if (item.id && item.id.trim().length > 0) {
        ackedById.set(item.id, item);
      }
    }
    const clearIds = new Set<string>();
    if (ackedById.size > 0) {
      const uniqueIds = Array.from(ackedById.keys());
      const chunkSize = 500;
      const liveById = new Map<string, {
        updated_at: number;
        content_hash: string | null;
        summary: string;
        content_json: string;
        is_noise: number;
        status: string | null;
      }>();
      for (let i = 0; i < uniqueIds.length; i += chunkSize) {
        const chunk = uniqueIds.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => '?').join(',');
        const rows = database.prepare(`
          SELECT id, updated_at, content_hash, summary, content_json, is_noise, status
          FROM context_processed_local
          WHERE id IN (${placeholders})
        `).all(...chunk) as Array<{
          id: string;
          updated_at: number;
          content_hash: string | null;
          summary: string;
          content_json: string;
          is_noise: number;
          status: string | null;
        }>;
        for (const row of rows) {
          liveById.set(row.id, row);
        }
      }
      for (const [id, snapshot] of ackedById) {
        const live = liveById.get(id);
        if (!live || Number(live.is_noise) === 1 || (live.status ?? 'active') !== 'active') {
          clearIds.add(id);
          continue;
        }
        const liveHash = typeof live.content_hash === 'string' && live.content_hash.length > 0
          ? live.content_hash
          : projectionContentHash(String(live.summary ?? ''), parseJson<Record<string, unknown>>(live.content_json, {}));
        if (
          Number(live.updated_at) === Number(snapshot.updatedAt)
          && liveHash === String(snapshot.contentHash)
        ) {
          clearIds.add(id);
        }
      }
    }
    const nextPending = clearIds.size > 0
      ? currentPending.filter((id) => !clearIds.has(id))
      : currentPending;
    return setReplicationStateForDb(database, namespace, {
      pendingProjectionIds: nextPending,
      lastReplicatedAt: replicatedAt,
      lastError: undefined,
    });
  });
}

export function getReplicationState(namespace: ContextNamespace): ContextReplicationState | undefined {
  const database = ensureDb();
  const row = database.prepare('SELECT * FROM context_replication_state WHERE namespace_key = ?').get(serializeContextNamespace(namespace)) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  return {
    namespace,
    lastReplicatedAt: typeof row.last_replicated_at === 'number' ? row.last_replicated_at : undefined,
    pendingProjectionIds: parseJson<string[]>(row.pending_projection_ids_json, []),
    lastError: typeof row.last_error === 'string' ? row.last_error : undefined,
  };
}

export function listReplicationStates(): ContextReplicationState[] {
  const database = ensureDb();
  const rows = database.prepare('SELECT * FROM context_replication_state ORDER BY namespace_key ASC').all() as Array<Record<string, unknown>>;
  return rows.map((row) => {
    const namespace = parseNamespaceKey(String(row.namespace_key));
    return {
      namespace,
      lastReplicatedAt: typeof row.last_replicated_at === 'number' ? row.last_replicated_at : undefined,
      pendingProjectionIds: parseJson<string[]>(row.pending_projection_ids_json, []),
      lastError: typeof row.last_error === 'string' ? row.last_error : undefined,
    };
  });
}

/**
 * Transaction-free body of {@link clearDirtyTarget}: clears a dirty-target row
 * directly on `database` with NO ensureDb. This function does not itself open a
 * transaction (the public wrapper did not either).
 */
export function clearDirtyTargetForDb(database: DatabaseSyncInstance, target: ContextTargetRef): void {
  database.prepare('DELETE FROM context_dirty_targets WHERE target_key = ?').run(serializeContextTarget(target));
}

export function clearDirtyTarget(target: ContextTargetRef): void {
  const database = ensureDb();
  clearDirtyTargetForDb(database, target);
}

function mapJobRecord(row: Record<string, unknown>, namespace: ContextNamespace): ContextJobRecord {
  return {
    id: String(row.id),
    target: decodeTarget(row, namespace),
    jobType: String(row.job_type) as ContextJobType,
    trigger: String(row.trigger) as ContextJobTrigger,
    status: String(row.status) as ContextJobStatus,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    attemptCount: Number(row.attempt_count),
    error: typeof row.error === 'string' ? row.error : undefined,
  };
}

const RECENT_SUMMARY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const DURABLE_CANDIDATE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000; // 90 days
const STALE_CANDIDATE_OBSERVATION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

function archiveStaleRecentSummariesForDb(
  database: DatabaseSyncInstance,
  options: { now: number; maxAgeMs: number; protectNewest: number },
): number {
  const cutoff = options.now - options.maxAgeMs;
  if (options.protectNewest <= 0) {
    const summaryResult = database.prepare(`
      UPDATE context_processed_local
      SET status = 'archived'
      WHERE class = 'recent_summary'
        AND status = 'active'
        AND hit_count = 0
        AND COALESCE(last_used_at, updated_at) < ?
    `).run(cutoff);
    return (summaryResult as { changes: number }).changes ?? 0;
  }
  const activeRows = database.prepare(`
    SELECT id, namespace_key, COALESCE(json_extract(content_json, '$.sessionName'), '') AS session_name,
           hit_count, COALESCE(last_used_at, updated_at) AS effective_at
    FROM context_processed_local
    WHERE class = 'recent_summary'
      AND status = 'active'
    ORDER BY namespace_key ASC, session_name ASC, updated_at DESC, id DESC
  `).all() as Array<{
    id: string;
    namespace_key: string;
    session_name: string;
    hit_count: number;
    effective_at: number;
  }>;

  const seenByGroup = new Map<string, number>();
  const idsToArchive: string[] = [];
  for (const row of activeRows) {
    const groupKey = `${row.namespace_key}\0${row.session_name}`;
    const rank = (seenByGroup.get(groupKey) ?? 0) + 1;
    seenByGroup.set(groupKey, rank);
    if (rank <= options.protectNewest) continue;
    if (Number(row.hit_count) === 0 && Number(row.effective_at) < cutoff) {
      idsToArchive.push(row.id);
    }
  }

  let archived = 0;
  if (idsToArchive.length > 0) {
    const chunkSize = 500;
    for (let i = 0; i < idsToArchive.length; i += chunkSize) {
      const chunk = idsToArchive.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const res = database.prepare(`
        UPDATE context_processed_local
        SET status = 'archived'
        WHERE id IN (${placeholders})
          AND class = 'recent_summary'
          AND status = 'active'
      `).run(...chunk) as { changes?: number };
      archived += res.changes ?? 0;
    }
  }
  return archived;
}

/**
 * Archive stale local memories:
 * - recent_summary older than 30 days with hit_count=0 → status='archived'
 *   (optionally protecting newest `protectNewestRecentSummaries` per
 *   `(namespace_key, sessionName)` — daemon startup passes 10)
 * - durable_memory_candidate older than 90 days with hit_count=0 → status='archived'
 * - orphan context_observations with state='candidate' older than 30 days → state='archived'
 * - Age measured from last_used_at (falls back to updated_at if never used)
 */
export function pruneLocalMemory(
  now = Date.now(),
  options?: { protectNewestRecentSummaries?: number },
): { archived: number } {
  clearPanelReadCache();
  const database = ensureDb();
  const durableCutoff = now - DURABLE_CANDIDATE_MAX_AGE_MS;
  const observationCutoff = now - STALE_CANDIDATE_OBSERVATION_MAX_AGE_MS;
  const protectNewest = Math.max(0, Math.floor(options?.protectNewestRecentSummaries ?? 0));

  const summaryArchived = archiveStaleRecentSummariesForDb(database, {
    now,
    maxAgeMs: RECENT_SUMMARY_MAX_AGE_MS,
    protectNewest,
  });

  const durableResult = database.prepare(`
    UPDATE context_processed_local
    SET status = 'archived'
    WHERE class = 'durable_memory_candidate'
      AND status = 'active'
      AND hit_count = 0
      AND COALESCE(last_used_at, updated_at) < ?
  `).run(durableCutoff);

  const observationResult = database.prepare(`
    UPDATE context_observations
    SET state = 'archived'
    WHERE state = 'candidate'
      AND projection_id IS NULL
      AND updated_at < ?
  `).run(observationCutoff);

  const archived = summaryArchived
    + ((durableResult as { changes: number }).changes ?? 0)
    + ((observationResult as { changes: number }).changes ?? 0);
  return { archived };
}

export interface PruneStaleRecentSummariesOptions {
  now?: number;
  maxAgeMs?: number;
  protectNewest?: number;
}

/**
 * Daily local cleanup for `recent_summary` ONLY.
 * - Never touches `durable_memory_candidate` or `context_observations`.
 * - Always protects the newest `protectNewest` (default 10) active
 *   `recent_summary` rows per `(namespace_key, sessionName)` regardless of age.
 * - Archives stale rows older than `maxAgeMs` (default 30d) with `hit_count = 0`
 *   measured from `COALESCE(last_used_at, updated_at)`.
 * - Prunes expired rolling-window bucket rows older than `maxAgeMs`.
 */
export function pruneStaleLocalRecentSummaries(
  options: PruneStaleRecentSummariesOptions = {},
): { archived: number; bucketsPruned: number } {
  clearPanelReadCache();
  const database = ensureDb();
  const now = options.now ?? Date.now();
  const maxAgeMs = Math.max(0, Math.floor(options.maxAgeMs ?? RECENT_SUMMARY_LOCAL_MAX_AGE_MS));
  const protectNewest = Math.max(0, Math.floor(options.protectNewest ?? RECENT_SUMMARY_LOCAL_PROTECT_NEWEST));
  const cutoff = now - maxAgeMs;

  return runImmediateWithBusyRetry(database, 'pruneStaleLocalRecentSummaries', () => {
    const archived = archiveStaleRecentSummariesForDb(database, {
      now,
      maxAgeMs,
      protectNewest,
    });
    const bucketRes = database.prepare(`
      DELETE FROM context_summary_buckets
      WHERE updated_at < ?
    `).run(cutoff) as { changes?: number };
    const bucketsPruned = bucketRes.changes ?? 0;

    return { archived, bucketsPruned };
  });
}

/**
 * Restore a previously archived projection back to active status.
 */
export function restoreArchivedMemory(id: string, now = Date.now()): boolean {
  clearPanelReadCache();
  const database = ensureDb();
  const row = database.prepare('SELECT class FROM context_processed_local WHERE id = ?').get(id) as { class?: string } | undefined;
  if (row?.class === 'durable_memory_candidate') {
    const result = database.prepare(`
      UPDATE context_processed_local
      SET status = 'active', updated_at = ?
      WHERE id = ? AND status = 'archived'
    `).run(now, id);
    return ((result as { changes: number }).changes ?? 0) > 0;
  }
  const result = database.prepare(`
    UPDATE context_processed_local
    SET status = 'active'
    WHERE id = ? AND status = 'archived'
  `).run(id);

  return ((result as { changes: number }).changes ?? 0) > 0;
}

/**
 * Archive an active projection (manual archive by user).
 */
export function archiveMemory(id: string): boolean {
  clearPanelReadCache();
  const database = ensureDb();
  return runImmediateWithBusyRetry(database, 'archiveMemory', () => {
    const result = database.prepare(`
      UPDATE context_processed_local
      SET status = 'archived'
      WHERE id = ? AND status = 'active'
    `).run(id);
    const changed = ((result as { changes: number }).changes ?? 0) > 0;
    if (changed) {
      rotateSummaryBucketsForProjectionIdsForDb(database, [id]);
      removeProjectionIdsFromReplicationState(database, [id]);
    }
    return changed;
  });
}


/**
 * Permanently delete a local processed projection.
 * Also removes the projection id from pending replication state so deleted items are not re-uploaded.
 */
export function deleteMemory(id: string): boolean {
  clearPanelReadCache();
  const database = ensureDb();
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = database.prepare('DELETE FROM context_processed_local WHERE id = ?').run(id);
    const deleted = ((result as { changes: number }).changes ?? 0) > 0;
    if (deleted) {
      database.prepare('DELETE FROM context_observations WHERE projection_id = ?').run(id);
      rotateSummaryBucketsForProjectionIdsForDb(database, [id]);
      removeProjectionIdsFromReplicationState(database, [id]);
    }
    database.exec('COMMIT');
    return deleted;
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}
