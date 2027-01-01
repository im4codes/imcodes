/**
 * Local SQLite read cache for cloud-authoritative 3-tier Important Memories.
 *
 * Stored at `<IMCODES_HOME>/important-memories-cache.sqlite` (WAL mode) so
 * session bootstrap and `search_memory` stay fast and gracefully survive
 * transient server disconnects without ever blocking `session.send` ack.
 */

import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { suppressSqliteExperimentalWarning } from '../util/suppress-sqlite-warning.js';
import { imcodesStateDir } from '../util/imcodes-state-dir.js';
import {
  IMPORTANT_MEMORY_API_PATH,
  IMPORTANT_MEMORY_SCOPE_TYPES,
  IMPORTANT_MEMORY_STATUSES,
  IMPORTANT_MEMORY_TIERS,
  computeLexicalSimilarity,
  type ImportantMemoryListResponse,
  type ImportantMemoryRecord,
  type ImportantMemoryScopeType,
  type ImportantMemoryStatus,
  type ImportantMemoryTier,
} from '../../shared/important-memory.js';

const require = createRequire(import.meta.url);
suppressSqliteExperimentalWarning();
const sqlite = require('node:sqlite') as typeof import('node:sqlite');
const { DatabaseSync } = sqlite;
type DatabaseSyncInstance = InstanceType<typeof DatabaseSync>;

export const IMPORTANT_MEMORY_CACHE_DB_FILE = 'important-memories-cache.sqlite';
const BUSY_TIMEOUT_MS = 3_000;
const SYNC_TIMEOUT_MS = 4_000;
const META_LEGACY_IMPORT_KEY = 'legacy_observations_import_done';

let cachedHandle: { db: DatabaseSyncInstance; path: string } | null = null;

function resolveDbPath(overridePath?: string): string {
  if (overridePath?.trim()) return overridePath.trim();
  return join(imcodesStateDir(), IMPORTANT_MEMORY_CACHE_DB_FILE);
}

function initSchema(db: DatabaseSyncInstance): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS important_memories_cache (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      scope_type TEXT NOT NULL,
      scope_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'other',
      topic_key TEXT,
      tier TEXT NOT NULL DEFAULT 'always',
      status TEXT NOT NULL DEFAULT 'active',
      locked INTEGER NOT NULL DEFAULT 0,
      authority TEXT NOT NULL DEFAULT 'agent_inferred',
      expires_at INTEGER,
      source_doc_id TEXT,
      source_doc_version INTEGER,
      source_doc_sha256 TEXT,
      superseded_by_id TEXT,
      conflict_group_id TEXT,
      legacy_source_id TEXT,
      hit_count INTEGER NOT NULL DEFAULT 0,
      last_hit_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      trashed_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_im_cache_scope
      ON important_memories_cache (user_id, status, scope_type, scope_id, tier);

    CREATE TABLE IF NOT EXISTS important_memories_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
}

function getDb(overridePath?: string): DatabaseSyncInstance {
  const targetPath = resolveDbPath(overridePath);
  if (cachedHandle && cachedHandle.path === targetPath) {
    return cachedHandle.db;
  }
  if (cachedHandle) {
    try {
      cachedHandle.db.close();
    } catch {
      // Ignore close error when switching DB path (e.g. tests toggling IMCODES_HOME).
    }
    cachedHandle = null;
  }
  mkdirSync(dirname(targetPath), { recursive: true });
  const db = new DatabaseSync(targetPath);
  initSchema(db);
  cachedHandle = { db, path: targetPath };
  return db;
}

export function closeImportantMemoryCacheForTests(): void {
  if (!cachedHandle) return;
  try {
    cachedHandle.db.close();
  } catch {
    // Ignore close errors.
  }
  cachedHandle = null;
}

interface CacheRow {
  id: string;
  user_id: string;
  scope_type: string;
  scope_id: string;
  title: string;
  content: string;
  category: string;
  topic_key: string | null;
  tier: string;
  status: string;
  locked: number;
  authority: string;
  expires_at: number | null;
  source_doc_id: string | null;
  source_doc_version: number | null;
  source_doc_sha256: string | null;
  superseded_by_id: string | null;
  conflict_group_id: string | null;
  legacy_source_id: string | null;
  hit_count: number;
  last_hit_at: number | null;
  created_at: number;
  updated_at: number;
  trashed_at: number | null;
}

function rowToRecord(row: CacheRow, now = Date.now()): ImportantMemoryRecord {
  const expiresAt = typeof row.expires_at === 'number' ? row.expires_at : null;
  const expiredAlways = row.tier === IMPORTANT_MEMORY_TIERS.ALWAYS
    && expiresAt !== null
    && expiresAt <= now;
  return {
    id: row.id,
    userId: row.user_id,
    scopeType: row.scope_type as ImportantMemoryScopeType,
    scopeId: row.scope_id ?? '',
    title: row.title,
    content: row.content,
    category: row.category || 'other',
    topicKey: row.topic_key ?? null,
    tier: (expiredAlways ? IMPORTANT_MEMORY_TIERS.ON_DEMAND : row.tier) as ImportantMemoryTier,
    status: row.status as ImportantMemoryStatus,
    locked: Boolean(row.locked),
    authority: row.authority as ImportantMemoryRecord['authority'],
    expiresAt,
    sourceDocId: row.source_doc_id ?? null,
    sourceDocVersion: typeof row.source_doc_version === 'number' ? row.source_doc_version : null,
    sourceDocSha256: row.source_doc_sha256 ?? null,
    supersededById: row.superseded_by_id ?? null,
    conflictGroupId: row.conflict_group_id ?? null,
    legacySourceId: row.legacy_source_id ?? null,
    hitCount: Number(row.hit_count ?? 0),
    lastHitAt: typeof row.last_hit_at === 'number' ? row.last_hit_at : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    trashedAt: typeof row.trashed_at === 'number' ? row.trashed_at : null,
  };
}

export function upsertCachedImportantMemories(
  items: readonly ImportantMemoryRecord[],
  options?: { dbPath?: string; replaceScope?: { userId: string; scopeType?: ImportantMemoryScopeType; scopeId?: string } },
): void {
  if (!options?.replaceScope && items.length === 0) return;
  try {
    const db = getDb(options?.dbPath);
    const stmt = db.prepare(`
      INSERT INTO important_memories_cache (
        id, user_id, scope_type, scope_id, title, content, category, topic_key,
        tier, status, locked, authority, expires_at, source_doc_id,
        source_doc_version, source_doc_sha256, superseded_by_id, conflict_group_id,
        legacy_source_id, hit_count, last_hit_at, created_at, updated_at, trashed_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?
      )
      ON CONFLICT(id) DO UPDATE SET
        user_id = excluded.user_id,
        scope_type = excluded.scope_type,
        scope_id = excluded.scope_id,
        title = excluded.title,
        content = excluded.content,
        category = excluded.category,
        topic_key = excluded.topic_key,
        tier = excluded.tier,
        status = excluded.status,
        locked = excluded.locked,
        authority = excluded.authority,
        expires_at = excluded.expires_at,
        source_doc_id = excluded.source_doc_id,
        source_doc_version = excluded.source_doc_version,
        source_doc_sha256 = excluded.source_doc_sha256,
        superseded_by_id = excluded.superseded_by_id,
        conflict_group_id = excluded.conflict_group_id,
        legacy_source_id = excluded.legacy_source_id,
        hit_count = excluded.hit_count,
        last_hit_at = excluded.last_hit_at,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        trashed_at = excluded.trashed_at
    `);
    db.exec('BEGIN');
    try {
      if (options?.replaceScope) {
        const { userId, scopeType, scopeId } = options.replaceScope;
        if (scopeType && scopeId !== undefined) {
          db.prepare(
            'DELETE FROM important_memories_cache WHERE user_id = ? AND scope_type = ? AND scope_id = ?',
          ).run(userId, scopeType, scopeId);
        } else if (scopeType) {
          db.prepare(
            'DELETE FROM important_memories_cache WHERE user_id = ? AND scope_type = ?',
          ).run(userId, scopeType);
        } else {
          db.prepare('DELETE FROM important_memories_cache WHERE user_id = ?').run(userId);
        }
      }
      for (const item of items) {
        stmt.run(
          item.id,
          item.userId,
          item.scopeType,
          item.scopeId ?? '',
          item.title,
          item.content,
          item.category || 'other',
          item.topicKey ?? null,
          item.tier,
          item.status,
          item.locked ? 1 : 0,
          item.authority,
          item.expiresAt ?? null,
          item.sourceDocId ?? null,
          item.sourceDocVersion ?? null,
          item.sourceDocSha256 ?? null,
          item.supersededById ?? null,
          item.conflictGroupId ?? null,
          item.legacySourceId ?? null,
          item.hitCount ?? 0,
          item.lastHitAt ?? null,
          item.createdAt,
          item.updatedAt,
          item.trashedAt ?? null,
        );
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  } catch {
    // Cache writes are best-effort; never fail the caller or block send ack.
  }
}

export function removeCachedImportantMemory(
  id: string,
  options?: { dbPath?: string },
): void {
  removeCachedImportantMemories([id], options);
}

export function removeCachedImportantMemories(
  ids: readonly string[],
  options?: { dbPath?: string },
): void {
  const clean = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  if (clean.length === 0) return;
  try {
    const db = getDb(options?.dbPath);
    const placeholders = clean.map(() => '?').join(', ');
    db.prepare(`DELETE FROM important_memories_cache WHERE id IN (${placeholders})`).run(...clean);
  } catch {
    // Best-effort cache invalidation.
  }
}

export interface ListCachedImportantMemoriesParams {
  userId?: string;
  orgUnitIds?: readonly string[];
  projectKey?: string | null;
  tier?: ImportantMemoryTier;
  status?: ImportantMemoryStatus;
  sharedSession?: boolean;
  dbPath?: string;
  now?: number;
}

export function getCachedImportantMemoryById(
  id: string,
  options?: { dbPath?: string; now?: number },
): ImportantMemoryRecord | null {
  const cleanId = id.trim();
  if (!cleanId) return null;
  try {
    const db = getDb(options?.dbPath);
    const row = db.prepare('SELECT * FROM important_memories_cache WHERE id = ?').get(cleanId) as CacheRow | undefined;
    return row ? rowToRecord(row, options?.now ?? Date.now()) : null;
  } catch {
    return null;
  }
}

export function listCachedImportantMemories(
  params: ListCachedImportantMemoriesParams,
): ImportantMemoryRecord[] {
  // Fail closed: never read cached memories without an explicit owner userId.
  const cleanUserId = params.userId?.trim();
  if (!cleanUserId) return [];
  try {
    const db = getDb(params.dbPath);
    const status = params.status ?? IMPORTANT_MEMORY_STATUSES.ACTIVE;
    const clauses: string[] = ['status = ?', 'user_id = ?'];
    const args: Array<string | number> = [status, cleanUserId];
    const scopeOr: string[] = [];
    if (!params.sharedSession) {
      scopeOr.push(`scope_type = '${IMPORTANT_MEMORY_SCOPE_TYPES.USER}'`);
    }
    const orgIds = [...new Set((params.orgUnitIds ?? []).map((id) => id.trim()).filter(Boolean))];
    if (orgIds.length > 0) {
      const placeholders = orgIds.map(() => '?').join(', ');
      scopeOr.push(`(scope_type = '${IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT}' AND scope_id IN (${placeholders}))`);
      args.push(...orgIds);
    }
    if (params.projectKey?.trim()) {
      scopeOr.push(`(scope_type = '${IMPORTANT_MEMORY_SCOPE_TYPES.PROJECT}' AND scope_id = ?)`);
      args.push(params.projectKey.trim());
    }
    if (scopeOr.length === 0) return [];
    clauses.push(`(${scopeOr.join(' OR ')})`);

    const rows = db.prepare(
      `SELECT * FROM important_memories_cache WHERE ${clauses.join(' AND ')} ORDER BY locked DESC, updated_at DESC`,
    ).all(...args) as unknown as CacheRow[];

    const now = params.now ?? Date.now();
    const mapped = rows.map((row) => rowToRecord(row, now));
    const filtered = params.tier ? mapped.filter((item) => item.tier === params.tier) : mapped;
    return params.sharedSession
      ? filtered.filter((item) => item.scopeType !== IMPORTANT_MEMORY_SCOPE_TYPES.USER)
      : filtered;
  } catch {
    return [];
  }
}

export interface SearchCachedImportantMemoriesParams {
  query: string;
  userId?: string;
  orgUnitIds?: readonly string[];
  projectKey?: string | null;
  sharedSession?: boolean;
  limit?: number;
  dbPath?: string;
}

/**
 * Search active Important Memories in the local SQLite cache for `search_memory`.
 * Explicit `on_demand` (and matching `always`) records are strictly scoped and
 * never leak `user` memories into multi-user shared sessions.
 */
export function searchCachedImportantMemories(
  params: SearchCachedImportantMemoriesParams,
): Array<{ record: ImportantMemoryRecord; score: number }> {
  const q = params.query.trim().toLowerCase();
  if (!q) return [];
  const candidates = listCachedImportantMemories({
    userId: params.userId,
    orgUnitIds: params.orgUnitIds,
    projectKey: params.projectKey,
    status: IMPORTANT_MEMORY_STATUSES.ACTIVE,
    sharedSession: params.sharedSession,
    dbPath: params.dbPath,
  });
  const limit = Math.max(1, Math.min(20, params.limit ?? 5));
  const scored: Array<{ record: ImportantMemoryRecord; score: number }> = [];
  for (const record of candidates) {
    const haystack = `${record.title}\n${record.content}\n${record.topicKey ?? ''}\n${record.category}`.toLowerCase();
    const exactMatch = haystack.includes(q);
    const lexSim = computeLexicalSimilarity(q, `${record.title} ${record.content}`);
    if (!exactMatch && lexSim < 0.12) continue;
    // Boost explicit on_demand Important Memories cleanly above background auto-history.
    const tierBoost = record.tier === IMPORTANT_MEMORY_TIERS.ON_DEMAND ? 0.35 : 0.2;
    const lockBoost = record.locked ? 0.1 : 0;
    const score = (exactMatch ? 1.5 : lexSim * 1.2) + tierBoost + lockBoost;
    scored.push({ record, score });
  }
  scored.sort((a, b) => b.score - a.score || b.record.updatedAt - a.record.updatedAt);
  return scored.slice(0, limit);
}

export function getLegacyImportWatermark(key = META_LEGACY_IMPORT_KEY, dbPath?: string): string | null {
  try {
    const db = getDb(dbPath);
    const row = db.prepare('SELECT value FROM important_memories_meta WHERE key = ?').get(key) as { value?: string } | undefined;
    return typeof row?.value === 'string' ? row.value : null;
  } catch {
    return null;
  }
}

export function setLegacyImportWatermark(value: string, key = META_LEGACY_IMPORT_KEY, dbPath?: string): void {
  try {
    const db = getDb(dbPath);
    db.prepare(`
      INSERT INTO important_memories_meta (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(key, value, Date.now());
  } catch {
    // Non-fatal.
  }
}

export interface SyncImportantMemoriesOptions {
  workerUrl: string;
  serverId: string;
  token: string;
  userId?: string;
  orgUnitIds?: readonly string[];
  projectKey?: string | null;
  sharedSession?: boolean;
  fetchImpl?: typeof fetch;
  authHeaders?: Record<string, string>;
  timeoutMs?: number;
  dbPath?: string;
}

export interface ImportantMemoryRevisionHint {
  userId?: string;
  scopeType: string;
  scopeId: string;
  revision: number;
}

export interface FetchImportantMemoriesSnapshotResult {
  previous: ImportantMemoryRecord[];
  collected: ImportantMemoryRecord[];
  revisions: ImportantMemoryRevisionHint[];
  allPagesOk: boolean;
  ok: boolean;
}

export interface SyncImportantMemoriesDiffResult {
  previous: ImportantMemoryRecord[];
  current: ImportantMemoryRecord[];
  reconciled: boolean;
}

function readAllCachedActiveForUser(userId: string, dbPath?: string): ImportantMemoryRecord[] {
  try {
    const db = getDb(dbPath);
    const rows = db.prepare(
      'SELECT * FROM important_memories_cache WHERE user_id = ? AND status = ? ORDER BY updated_at DESC',
    ).all(userId, IMPORTANT_MEMORY_STATUSES.ACTIVE) as unknown as CacheRow[];
    const now = Date.now();
    return rows.map((row) => rowToRecord(row, now));
  } catch {
    return [];
  }
}

/**
 * Fetch all active pages from cloud-authoritative Postgres WITHOUT mutating
 * the local SQLite cache, so callers can resolve concurrent run metadata and
 * discard stale snapshots before committing any cache transition.
 */
export async function fetchImportantMemoriesSnapshot(
  options: SyncImportantMemoriesOptions,
): Promise<FetchImportantMemoriesSnapshotResult> {
  const cleanUserId = options.userId?.trim();
  if (!cleanUserId) {
    return { previous: [], collected: [], revisions: [], allPagesOk: false, ok: false };
  }
  const previous = readAllCachedActiveForUser(cleanUserId, options.dbPath);
  const fetchFn = options.fetchImpl ?? fetch;
  const pageSize = 200;
  const collected: ImportantMemoryRecord[] = [];
  let revisions: ImportantMemoryRevisionHint[] = [];
  let offset = 0;
  let allPagesOk = false;

  try {
    while (true) {
      const params = new URLSearchParams();
      params.set('serverId', options.serverId);
      params.set('includeInherited', '1');
      params.set('status', IMPORTANT_MEMORY_STATUSES.ACTIVE);
      params.set('limit', String(pageSize));
      params.set('offset', String(offset));
      if (options.orgUnitIds && options.orgUnitIds.length > 0) {
        params.set('orgUnitIds', options.orgUnitIds.join(','));
      }
      if (options.projectKey?.trim()) {
        params.set('projectKey', options.projectKey.trim());
      }
      if (options.sharedSession) {
        params.set('sharedSession', '1');
      }
      const url = `${options.workerUrl.replace(/\/+$/, '')}${IMPORTANT_MEMORY_API_PATH}?${params.toString()}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? SYNC_TIMEOUT_MS);
      let data: (ImportantMemoryListResponse & { hasMore?: boolean; nextOffset?: number | null; revisions?: ImportantMemoryRevisionHint[] }) | null = null;
      try {
        const resp = await fetchFn(url, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${options.token}`,
            ...(options.authHeaders ?? {}),
          },
          signal: controller.signal,
        });
        if (!resp.ok) {
          return { previous, collected: [], revisions: [], allPagesOk: false, ok: false };
        }
        data = await resp.json() as ImportantMemoryListResponse & { hasMore?: boolean; nextOffset?: number | null; revisions?: ImportantMemoryRevisionHint[] };
      } finally {
        clearTimeout(timer);
      }
      if (Array.isArray(data?.revisions)) {
        revisions = data.revisions.map((r) => ({
          userId: r.userId,
          scopeType: r.scopeType,
          scopeId: r.scopeId,
          revision: Number(r.revision ?? 0),
        }));
      }
      const memories = Array.isArray(data?.memories) ? data.memories : [];
      const safePage = options.sharedSession
        ? memories.filter((m) => m.scopeType !== IMPORTANT_MEMORY_SCOPE_TYPES.USER)
        : memories;
      collected.push(...safePage.filter((m) => m.userId === cleanUserId));
      if (data?.hasMore === true && typeof data.nextOffset === 'number' && data.nextOffset > offset) {
        offset = data.nextOffset;
        continue;
      }
      if (memories.length < pageSize || data?.hasMore === false) {
        allPagesOk = true;
        break;
      }
      offset += memories.length;
    }
    return { previous, collected, revisions, allPagesOk, ok: true };
  } catch {
    return { previous, collected: [], revisions: [], allPagesOk: false, ok: false };
  }
}

/** Atomically publish a fetched full-page snapshot into local SQLite cache. */
export function applyImportantMemoriesSnapshot(
  snapshot: FetchImportantMemoriesSnapshotResult,
  options: SyncImportantMemoriesOptions,
): SyncImportantMemoriesDiffResult {
  const cleanUserId = options.userId?.trim();
  if (!cleanUserId || !snapshot.ok) {
    return {
      previous: snapshot.previous,
      current: cleanUserId ? listCachedImportantMemories({ ...options, userId: cleanUserId }) : [],
      reconciled: false,
    };
  }
  if (snapshot.allPagesOk && !options.sharedSession) {
    // Explicit userId guarantees empty cloud response atomically clears ONLY this user's rows.
    upsertCachedImportantMemories(snapshot.collected, {
      dbPath: options.dbPath,
      replaceScope: { userId: cleanUserId },
    });
    return { previous: snapshot.previous, current: snapshot.collected, reconciled: true };
  }
  upsertCachedImportantMemories(snapshot.collected, { dbPath: options.dbPath });
  return { previous: snapshot.previous, current: snapshot.collected, reconciled: false };
}

/**
 * Full-page HTTP sync from cloud-authoritative Postgres into the local SQLite
 * read cache with atomic reconciliation (removes deleted/superseded/moved rows,
 * including clearing the user's cache when the server returns an empty active set).
 * Returns `{ previous, current, reconciled }` so the daemon sync hub can emit
 * one-shot `<memory-delta>` updates for Web/cross-device changes.
 */
export async function syncImportantMemoriesWithDiff(
  options: SyncImportantMemoriesOptions,
): Promise<SyncImportantMemoriesDiffResult> {
  const snapshot = await fetchImportantMemoriesSnapshot(options);
  return applyImportantMemoriesSnapshot(snapshot, options);
}

/**
 * Convenience wrapper returning the synced/fallback record list.
 */
export async function syncImportantMemoriesFromServer(
  options: SyncImportantMemoriesOptions,
): Promise<ImportantMemoryRecord[]> {
  const result = await syncImportantMemoriesWithDiff(options);
  return result.current;
}
