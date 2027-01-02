import type { Database } from './client.js';
import {
  SESSION_IDENTITY_HISTORY_MAX_ENTRIES,
} from '../../../shared/session-identity-guard.js';
import {
  SESSION_IDENTITY_SCOPES,
  type SessionIdentityProfile,
  type SessionIdentityScope,
} from '../../../shared/session-identity.js';
import {
  deleteSessionIdentityMetadata,
  emitSessionIdentityNotify,
  getSessionIdentityMetadata,
  getSessionIdentityProfileState,
  runIdentityTransaction,
  upsertSessionIdentityMetadata,
} from './session-identity-queries.js';
import { sessionIdentityContentLength } from '../../../shared/session-identity.js';
import { getPodIdentity } from '../util/pod-identity.js';

export interface ServerIdentityHistoryEntry {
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

export interface ServerIdentityHistorySummary extends Omit<ServerIdentityHistoryEntry, 'content'> {
  preview: string;
  contentLength: number;
}

interface HistoryRow {
  id: number | string;
  user_id: string;
  scope: SessionIdentityScope;
  scope_key: string;
  content: string;
  content_hash: string;
  revision: number | string;
  source: 'web' | 'mcp';
  action: string;
  change_summary: string | null;
  is_deleted: boolean;
  created_at: number | string;
}

const PREVIEW_MAX_CHARS = 120;

function buildPreview(content: string): string {
  const single = content.replace(/\s+/gu, ' ').trim();
  const codePoints = Array.from(single);
  if (codePoints.length <= PREVIEW_MAX_CHARS) return single;
  return `${codePoints.slice(0, PREVIEW_MAX_CHARS).join('')}…`;
}

function mapHistoryRow(row: HistoryRow): ServerIdentityHistoryEntry {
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
    isDeleted: Boolean(row.is_deleted),
    createdAt: Number(row.created_at),
  };
}

/**
 * Snapshot a previous identity state inside an active PostgreSQL transaction.
 * Deduplicates by `(user_id, scope, scope_key, content_hash, is_deleted)` by
 * refreshing recency so A/B jitter never evicts older distinct snapshots, and
 * retains at most 15 unique entries per `(user_id, scope, scope_key)`.
 */
export async function recordServerIdentityHistoryInTx(
  tx: Database,
  entry: {
    userId: string;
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
): Promise<number> {
  const isDeleted = Boolean(entry.isDeleted);
  const createdAt = entry.createdAt ?? Date.now();

  await tx.execute(
    `DELETE FROM session_identity_history
      WHERE user_id = $1 AND scope = $2 AND scope_key = $3
        AND content_hash = $4 AND is_deleted = $5`,
    [entry.userId, entry.scope, entry.scopeKey, entry.contentHash, isDeleted],
  );

  const inserted = await tx.queryOne<{ id: number | string }>(
    `INSERT INTO session_identity_history
       (user_id, scope, scope_key, content, content_hash, revision, source, action, change_summary, is_deleted, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING id`,
    [
      entry.userId,
      entry.scope,
      entry.scopeKey,
      entry.content,
      entry.contentHash,
      entry.revision,
      entry.source,
      entry.action,
      entry.changeSummary ?? null,
      isDeleted,
      createdAt,
    ],
  );

  await tx.execute(
    `DELETE FROM session_identity_history
      WHERE user_id = $1 AND scope = $2 AND scope_key = $3
        AND id NOT IN (
          SELECT id FROM session_identity_history
           WHERE user_id = $1 AND scope = $2 AND scope_key = $3
           ORDER BY id DESC
           LIMIT $4
        )`,
    [entry.userId, entry.scope, entry.scopeKey, SESSION_IDENTITY_HISTORY_MAX_ENTRIES],
  );

  return Number(inserted?.id ?? 0);
}

export async function listServerSessionIdentityHistory(
  db: Database,
  userId: string,
  scope: SessionIdentityScope,
  scopeKey: string,
  includeContent = false,
): Promise<Array<ServerIdentityHistoryEntry | ServerIdentityHistorySummary>> {
  const rows = await db.query<HistoryRow>(
    `SELECT id, user_id, scope, scope_key, content, content_hash, revision, source, action, change_summary, is_deleted, created_at
       FROM session_identity_history
      WHERE user_id = $1 AND scope = $2 AND scope_key = $3
      ORDER BY id DESC
      LIMIT $4`,
    [userId, scope, scopeKey, SESSION_IDENTITY_HISTORY_MAX_ENTRIES],
  );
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

export async function getServerSessionIdentityHistoryEntry(
  db: Database,
  userId: string,
  scope: SessionIdentityScope,
  scopeKey: string,
  historyId: number,
): Promise<ServerIdentityHistoryEntry | null> {
  const row = await db.queryOne<HistoryRow>(
    `SELECT id, user_id, scope, scope_key, content, content_hash, revision, source, action, change_summary, is_deleted, created_at
       FROM session_identity_history
      WHERE id = $1 AND user_id = $2 AND scope = $3 AND scope_key = $4`,
    [historyId, userId, scope, scopeKey],
  );
  return row ? mapHistoryRow(row) : null;
}

export type RestoreServerIdentityOutcome =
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
 * Atomically restore a `user` or canonical `project` identity profile from a
 * history entry. Reads and pins the target row BEFORE snapshotting the current
 * state and pruning history so restoring the oldest 15th entry never fails.
 */
export async function restoreServerSessionIdentityFromHistory(
  db: Database,
  input: {
    userId: string;
    scope: 'user' | 'project';
    scopeKey: string;
    historyId: number;
    expectedContentHash?: string | null;
  },
): Promise<RestoreServerIdentityOutcome> {
  const lockKey = `identity:${input.scope}:${input.userId}:${input.scopeKey}`;
  return runIdentityTransaction(db, lockKey, async (tx) => {
    const targetRow = await tx.queryOne<HistoryRow>(
      `SELECT id, user_id, scope, scope_key, content, content_hash, revision, source, action, change_summary, is_deleted, created_at
         FROM session_identity_history
        WHERE id = $1 AND user_id = $2 AND scope = $3 AND scope_key = $4`,
      [input.historyId, input.userId, input.scope, input.scopeKey],
    );
    if (!targetRow) return { status: 'not_found' };
    const target = mapHistoryRow(targetRow);

    const existing = await getSessionIdentityProfileState(tx, input.userId, input.scope, input.scopeKey);
    const currentHash = existing && !existing.isDeleted && existing.hasContent
      ? existing.profile.contentHash
      : null;

    if (input.expectedContentHash !== undefined && currentHash !== input.expectedContentHash) {
      return { status: 'conflict', currentContentHash: currentHash };
    }

    const now = Date.now();
    let previousHistoryId: number | null = null;
    if (existing) {
      const sameAsTarget = existing.isDeleted === target.isDeleted
        && (existing.isDeleted || existing.profile.contentHash === target.contentHash);
      if (!sameAsTarget && (existing.isDeleted || existing.hasContent)) {
        previousHistoryId = await recordServerIdentityHistoryInTx(tx, {
          userId: input.userId,
          scope: input.scope,
          scopeKey: input.scopeKey,
          content: existing.isDeleted ? '' : existing.profile.content,
          contentHash: existing.isDeleted ? '' : existing.profile.contentHash,
          revision: existing.profile.revision,
          source: existing.profile.source,
          action: 'before_restore',
          changeSummary: `Snapshot before restoring history #${target.id}`,
          isDeleted: existing.isDeleted,
          createdAt: now,
        });
      }
    }

    if (target.isDeleted) {
      const existingMeta = input.scope === SESSION_IDENTITY_SCOPES.PROJECT
        ? await getSessionIdentityMetadata(tx, input.userId, input.scope, input.scopeKey)
        : null;
      const minRev = existing
        ? existing.profile.revision + 1
        : Math.max(1, (existingMeta?.revision ?? 0) + 1);
      const delRow = await tx.queryOne<{ revision: number | string; updated_at: number | string }>(
        `INSERT INTO session_identity_profiles
           (user_id, scope, scope_key, content, content_hash, source, revision, updated_at, source_file, deleted_at)
         VALUES ($1, $2, $3, NULL, '', 'web', $4, $5, NULL, $5)
         ON CONFLICT (user_id, scope, scope_key) DO UPDATE SET
           content = NULL,
           content_hash = '',
           source = 'web',
           source_file = NULL,
           deleted_at = excluded.deleted_at,
           revision = GREATEST(session_identity_profiles.revision + 1, excluded.revision),
           updated_at = excluded.updated_at
         RETURNING revision, updated_at`,
        [input.userId, input.scope, input.scopeKey, minRev, now],
      );
      if (input.scope === SESSION_IDENTITY_SCOPES.PROJECT) {
        await deleteSessionIdentityMetadata(tx, input.userId, input.scope, input.scopeKey);
      }
      const revision = Number(delRow?.revision ?? minRev);
      const updatedAt = Number(delRow?.updated_at ?? now);
      await emitSessionIdentityNotify(tx, {
        userId: input.userId,
        scope: input.scope,
        scopeKey: input.scopeKey,
        revision,
        deleted: true,
        source: 'web',
        updatedAt,
        originPodId: getPodIdentity(),
      });
      return {
        status: 'restored',
        deleted: true,
        profile: null,
        revision,
        updatedAt,
        previousHistoryId,
      };
    }

    const row = await tx.queryOne<{
      scope: SessionIdentityScope;
      scope_key: string;
      content: string | null;
      content_hash: string;
      revision: number | string;
      updated_at: number | string;
      source: 'web' | 'mcp';
      source_file: string | null;
    }>(
      `INSERT INTO session_identity_profiles
         (user_id, scope, scope_key, content, content_hash, source, revision, updated_at, source_file, deleted_at)
       VALUES ($1, $2, $3, $4, $5, 'web', 1, $6, NULL, NULL)
       ON CONFLICT (user_id, scope, scope_key) DO UPDATE SET
         content = excluded.content,
         content_hash = excluded.content_hash,
         source = 'web',
         source_file = NULL,
         deleted_at = NULL,
         revision = session_identity_profiles.revision + 1,
         updated_at = excluded.updated_at
       RETURNING scope, scope_key, content, content_hash, revision, updated_at, source, source_file`,
      [input.userId, input.scope, input.scopeKey, target.content, target.contentHash, now],
    );
    if (!row) throw new Error('identity restore write failed');
    const profile: SessionIdentityProfile = {
      scope: row.scope,
      scopeKey: row.scope_key,
      content: row.content ?? '',
      contentHash: row.content_hash,
      revision: Number(row.revision),
      updatedAt: Number(row.updated_at),
      source: row.source,
      ...(row.source_file ? { sourceFile: row.source_file } : {}),
    };
    if (input.scope === SESSION_IDENTITY_SCOPES.PROJECT) {
      await upsertSessionIdentityMetadata(tx, {
        userId: input.userId,
        scope: input.scope,
        scopeKey: input.scopeKey,
        contentHash: profile.contentHash,
        contentLength: sessionIdentityContentLength(profile.content),
        source: 'web',
      });
    }
    await emitSessionIdentityNotify(tx, {
      userId: input.userId,
      scope: input.scope,
      scopeKey: input.scopeKey,
      revision: profile.revision,
      deleted: false,
      contentHash: profile.contentHash,
      source: 'web',
      updatedAt: profile.updatedAt,
      originPodId: getPodIdentity(),
    });
    return {
      status: 'restored',
      deleted: false,
      profile,
      revision: profile.revision,
      updatedAt: profile.updatedAt,
      previousHistoryId,
    };
  });
}
