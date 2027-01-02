import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { SESSION_IDENTITY_HISTORY_MAX_ENTRIES } from '../../shared/session-identity-guard.js';
import type { SessionIdentityProfile, SessionIdentityScope } from '../../shared/session-identity.js';

type DatabaseSyncInstance = DatabaseSyncType;

export interface LocalIdentityHistoryRecord {
  id: number;
  scope: SessionIdentityScope;
  scopeKey: string;
  content: string;
  contentHash: string;
  revision: number;
  source: 'web' | 'mcp';
  action: string;
  changeSummary: string | null;
  isDeleted: boolean;
  createdAt: number;
}

export interface LocalIdentityHistorySummary extends Omit<LocalIdentityHistoryRecord, 'content'> {
  preview: string;
  contentLength: number;
}

interface HistoryRow {
  id: number;
  scope: SessionIdentityScope;
  scope_key: string;
  content: string;
  content_hash: string;
  revision: number;
  source: 'web' | 'mcp';
  action: string;
  change_summary: string | null;
  is_deleted: number;
  created_at: number;
}

const PREVIEW_MAX_CHARS = 120;

export function ensureSessionIdentityHistorySchema(db: DatabaseSyncInstance): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_identity_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      content TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      revision INTEGER NOT NULL,
      source TEXT NOT NULL,
      action TEXT NOT NULL,
      change_summary TEXT,
      is_deleted INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_session_identity_history_lookup
      ON session_identity_history(scope, scope_key, id DESC);
  `);
}

/**
 * Snapshot a previous identity state inside the caller's open SQLite transaction.
 * Deduplicates by `(scope, scope_key, content_hash, is_deleted)` by refreshing
 * recency so A/B jitter never evicts older distinct snapshots, and retains at
 * most 15 unique entries per `(scope, scope_key)`.
 */
export function recordLocalIdentityHistoryInTx(
  db: DatabaseSyncInstance,
  entry: {
    scope: SessionIdentityScope;
    scopeKey: string;
    content: string;
    contentHash: string;
    revision: number;
    source: 'web' | 'mcp';
    action: string;
    changeSummary?: string | null;
    isDeleted?: boolean;
    createdAt?: number;
  },
): number {
  const isDeletedInt = entry.isDeleted ? 1 : 0;
  const createdAt = entry.createdAt ?? Date.now();
  // Remove older duplicate with same hash+deleted flag so inserting refreshes its recency.
  db.prepare(`
    DELETE FROM session_identity_history
    WHERE scope = ? AND scope_key = ? AND content_hash = ? AND is_deleted = ?
  `).run(entry.scope, entry.scopeKey, entry.contentHash, isDeletedInt);

  const inserted = db.prepare(`
    INSERT INTO session_identity_history
      (scope, scope_key, content, content_hash, revision, source, action, change_summary, is_deleted, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    entry.scope,
    entry.scopeKey,
    entry.content,
    entry.contentHash,
    entry.revision,
    entry.source,
    entry.action,
    entry.changeSummary ?? null,
    isDeletedInt,
    createdAt,
  );
  const newId = Number(inserted.lastInsertRowid);

  db.prepare(`
    DELETE FROM session_identity_history
    WHERE scope = ? AND scope_key = ?
      AND id NOT IN (
        SELECT id FROM session_identity_history
        WHERE scope = ? AND scope_key = ?
        ORDER BY id DESC
        LIMIT ?
      )
  `).run(
    entry.scope,
    entry.scopeKey,
    entry.scope,
    entry.scopeKey,
    SESSION_IDENTITY_HISTORY_MAX_ENTRIES,
  );

  return newId;
}

function buildPreview(content: string): string {
  const single = content.replace(/\s+/gu, ' ').trim();
  const codePoints = Array.from(single);
  if (codePoints.length <= PREVIEW_MAX_CHARS) return single;
  return `${codePoints.slice(0, PREVIEW_MAX_CHARS).join('')}…`;
}

function mapHistoryRow(row: HistoryRow): LocalIdentityHistoryRecord {
  return {
    id: Number(row.id),
    scope: row.scope,
    scopeKey: row.scope_key,
    content: row.content,
    contentHash: row.content_hash,
    revision: Number(row.revision),
    source: row.source,
    action: row.action,
    changeSummary: row.change_summary,
    isDeleted: Number(row.is_deleted) === 1,
    createdAt: Number(row.created_at),
  };
}

export function listLocalSessionIdentityHistoryWithDb(
  db: DatabaseSyncInstance,
  scope: SessionIdentityScope,
  scopeKey: string,
  includeContent = false,
): Array<LocalIdentityHistoryRecord | LocalIdentityHistorySummary> {
  const rows = db.prepare(`
    SELECT id, scope, scope_key, content, content_hash, revision, source, action, change_summary, is_deleted, created_at
    FROM session_identity_history
    WHERE scope = ? AND scope_key = ?
    ORDER BY id DESC
    LIMIT ?
  `).all(scope, scopeKey, SESSION_IDENTITY_HISTORY_MAX_ENTRIES) as unknown as HistoryRow[];
  return rows.map((row) => {
    const mapped = mapHistoryRow(row);
    if (includeContent) return mapped;
    const { content, ...rest } = mapped;
    return {
      ...rest,
      preview: buildPreview(content),
      contentLength: Array.from(content).length,
    };
  });
}

export function getLocalSessionIdentityHistoryEntryWithDb(
  db: DatabaseSyncInstance,
  id: number,
): LocalIdentityHistoryRecord | null {
  const row = db.prepare(`
    SELECT id, scope, scope_key, content, content_hash, revision, source, action, change_summary, is_deleted, created_at
    FROM session_identity_history
    WHERE id = ?
  `).get(id) as unknown as HistoryRow | undefined;
  return row ? mapHistoryRow(row) : null;
}

export type RestoreLocalIdentityOutcome =
  | {
      status: 'restored';
      deleted: boolean;
      profile: SessionIdentityProfile | null;
      revision: number;
      updatedAt: number;
      previousHistoryId: number | null;
    }
  | { status: 'not_found' }
  | { status: 'conflict'; currentContentHash: string | null };

/**
 * Atomically restore a local identity profile from a SQLite history entry.
 * Pins the target row BEFORE snapshotting the current state and pruning so
 * restoring the oldest 15th entry always succeeds.
 */
export function restoreLocalSessionIdentityFromHistoryWithDb(
  db: DatabaseSyncInstance,
  input: {
    scope: SessionIdentityScope;
    scopeKey: string;
    historyId: number;
    expectedContentHash?: string | null;
  },
): RestoreLocalIdentityOutcome {
  db.exec('BEGIN IMMEDIATE');
  try {
    const targetRow = db.prepare(`
      SELECT id, scope, scope_key, content, content_hash, revision, source, action, change_summary, is_deleted, created_at
      FROM session_identity_history
      WHERE id = ? AND scope = ? AND scope_key = ?
    `).get(input.historyId, input.scope, input.scopeKey) as unknown as HistoryRow | undefined;
    if (!targetRow) {
      db.exec('ROLLBACK');
      return { status: 'not_found' };
    }
    const target = mapHistoryRow(targetRow);

    const existing = db.prepare(`
      SELECT scope, scope_key, content, content_hash, revision, updated_at, source, source_file
      FROM session_identity_profiles
      WHERE scope = ? AND scope_key = ?
    `).get(input.scope, input.scopeKey) as {
      scope: SessionIdentityScope;
      scope_key: string;
      content: string;
      content_hash: string;
      revision: number;
      updated_at: number;
      source: 'web' | 'mcp';
      source_file: string | null;
    } | undefined;
    const currentHash = existing?.content_hash ?? null;
    if (input.expectedContentHash !== undefined && input.expectedContentHash !== currentHash) {
      db.exec('ROLLBACK');
      return { status: 'conflict', currentContentHash: currentHash };
    }

    const now = Date.now();
    let previousHistoryId: number | null = null;
    if (existing) {
      // Inline snapshot while keeping the target history row pinned before pruning.
      db.prepare(`
        DELETE FROM session_identity_history
        WHERE scope = ? AND scope_key = ? AND content_hash = ? AND is_deleted = 0 AND id <> ?
      `).run(input.scope, input.scopeKey, existing.content_hash, target.id);
      const inserted = db.prepare(`
        INSERT INTO session_identity_history
          (scope, scope_key, content, content_hash, revision, source, action, change_summary, is_deleted, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'before_restore', ?, 0, ?)
      `).run(
        input.scope,
        input.scopeKey,
        existing.content,
        existing.content_hash,
        existing.revision,
        existing.source,
        `Restore from history #${target.id}`,
        now,
      );
      previousHistoryId = Number(inserted.lastInsertRowid);
      db.prepare(`
        DELETE FROM session_identity_history
        WHERE scope = ? AND scope_key = ?
          AND id <> ?
          AND id NOT IN (
            SELECT id FROM session_identity_history
            WHERE scope = ? AND scope_key = ?
            ORDER BY id DESC
            LIMIT ?
          )
      `).run(
        input.scope,
        input.scopeKey,
        target.id,
        input.scope,
        input.scopeKey,
        SESSION_IDENTITY_HISTORY_MAX_ENTRIES,
      );
    }

    const nextRevision = (existing?.revision ?? 0) + 1;
    if (target.isDeleted) {
      db.prepare(`DELETE FROM session_identity_profiles WHERE scope = ? AND scope_key = ?`).run(input.scope, input.scopeKey);
      db.exec('COMMIT');
      return { status: 'restored', deleted: true, profile: null, revision: nextRevision, updatedAt: now, previousHistoryId };
    }

    const restoredHash = target.contentHash || createHash('sha256').update(target.content, 'utf8').digest('hex');
    db.prepare(`
      INSERT OR REPLACE INTO session_identity_profiles
        (scope, scope_key, content, content_hash, revision, updated_at, source, source_file)
      VALUES (?, ?, ?, ?, ?, ?, 'web', NULL)
    `).run(input.scope, input.scopeKey, target.content, restoredHash, nextRevision, now);
    db.exec('COMMIT');
    return {
      status: 'restored',
      deleted: false,
      profile: {
        scope: input.scope,
        scopeKey: input.scopeKey,
        content: target.content,
        contentHash: restoredHash,
        revision: nextRevision,
        updatedAt: now,
        source: 'web',
      },
      revision: nextRevision,
      updatedAt: now,
      previousHistoryId,
    };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}
