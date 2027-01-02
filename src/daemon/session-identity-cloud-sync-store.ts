import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  SESSION_IDENTITY_SCOPES,
  normalizeSessionIdentityContent,
  truncateSessionIdentityForSync,
  type SessionIdentityProfile,
  type SessionIdentityScope,
} from '../../shared/session-identity.js';
import { stripProtectedCloudDocsFromUserIdentity } from '../../shared/session-identity-strip.js';
import { recordLocalIdentityHistoryInTx } from './session-identity-history-store.js';

export const PROJECT_CLOUD_REV_META_PREFIX = 'project_cloud_rev:';
export const PROJECT_CLOUD_DELETED_META_PREFIX = 'project_cloud_deleted:';
export const USER_CLOUD_REV_META_KEY = 'user_cloud_rev';
export const USER_CLOUD_DELETED_META_KEY = 'user_cloud_deleted';

interface ProfileRow {
  scope: SessionIdentityScope;
  scope_key: string;
  content: string;
  content_hash: string;
  revision: number;
  updated_at: number;
  source: 'web' | 'mcp';
  source_file: string | null;
}

export interface CloudWatermark {
  revision: number;
  deleted: boolean;
}

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export function cloudWatermarkKeys(scope: 'user' | 'project', scopeKey: string): { revKey: string; deletedKey: string } {
  if (scope === SESSION_IDENTITY_SCOPES.USER) {
    return { revKey: USER_CLOUD_REV_META_KEY, deletedKey: USER_CLOUD_DELETED_META_KEY };
  }
  return {
    revKey: `${PROJECT_CLOUD_REV_META_PREFIX}${scopeKey}`,
    deletedKey: `${PROJECT_CLOUD_DELETED_META_PREFIX}${scopeKey}`,
  };
}

export function readCloudWatermarkWithDb(
  db: DatabaseSync,
  scope: 'user' | 'project',
  scopeKey: string,
): CloudWatermark | null {
  const { revKey, deletedKey } = cloudWatermarkKeys(scope, scopeKey);
  const revRow = db.prepare(`SELECT value FROM session_identity_meta WHERE key = ?`).get(revKey) as { value: string } | undefined;
  if (!revRow) return null;
  const parsed = Number(revRow.value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  const delRow = db.prepare(`SELECT value FROM session_identity_meta WHERE key = ?`).get(deletedKey) as { value: string } | undefined;
  return { revision: Math.trunc(parsed), deleted: delRow?.value === '1' };
}

export function writeCloudWatermarkWithDb(
  db: DatabaseSync,
  scope: 'user' | 'project',
  scopeKey: string,
  revision: number,
  deleted: boolean,
): void {
  const { revKey, deletedKey } = cloudWatermarkKeys(scope, scopeKey);
  const nextRev = Math.max(0, Math.trunc(revision));
  const current = readCloudWatermarkWithDb(db, scope, scopeKey);
  if (current && nextRev < current.revision) return;
  const effectiveDeleted = current && nextRev === current.revision ? (current.deleted || deleted) : deleted;
  db.prepare(`INSERT OR REPLACE INTO session_identity_meta (key, value) VALUES (?, ?)`).run(revKey, String(nextRev));
  db.prepare(`INSERT OR REPLACE INTO session_identity_meta (key, value) VALUES (?, ?)`).run(deletedKey, effectiveDeleted ? '1' : '0');
}

export function sanitizeExactIdentityContent(input: {
  rawContent: string;
  providedHash?: string;
  scope?: SessionIdentityScope;
}): {
  content: string;
  contentHash: string;
  strippedChanged: boolean;
  truncated: boolean;
} {
  const normalizedOriginal = normalizeSessionIdentityContent(input.rawContent);
  const stripped = normalizeSessionIdentityContent(stripProtectedCloudDocsFromUserIdentity(normalizedOriginal).stripped);
  const strippedChanged = stripped !== normalizedOriginal;
  if (!stripped) {
    return { content: '', contentHash: '', strippedChanged, truncated: false };
  }
  const truncatedResult = input.scope
    ? truncateSessionIdentityForSync(stripped, input.scope)
    : { content: stripped, truncated: false };
  const finalContent = truncatedResult.content;
  const effectiveHash = !strippedChanged && !truncatedResult.truncated && input.providedHash
    ? input.providedHash
    : sha256(finalContent);
  return {
    content: finalContent,
    contentHash: effectiveHash,
    strippedChanged,
    truncated: truncatedResult.truncated,
  };
}

/**
 * Apply an authoritative cloud state (`PUSH`, `MIGRATE`, or `REPORT_ACK`) for
 * `user` or canonical `project` inside ONE `BEGIN IMMEDIATE` transaction,
 * enforcing monotonic per-slot `(revision, deleted)` watermark ordering so a
 * delayed ACK or push can never overwrite a newer version or resurrect a tombstone.
 */
export function applyAuthoritativeCloudSyncWithDb(
  db: DatabaseSync,
  input: {
    scope: 'user' | 'project';
    scopeKey: string;
    deleted: boolean;
    revision?: number;
    updatedAt?: number;
    content?: string;
    contentHash?: string;
    source?: 'web' | 'mcp';
    sourceFile?: string;
    onlyIfAbsent?: boolean;
    historyAction?: string;
    changeSummary?: string | null;
    expectedReplacedHash?: string | null;
  },
): { applied: boolean; deletedRow: boolean; profile?: SessionIdentityProfile | null } {
  const scopeKey = input.scope === SESSION_IDENTITY_SCOPES.USER ? '' : input.scopeKey.trim();
  db.exec('BEGIN IMMEDIATE');
  try {
    const wm = readCloudWatermarkWithDb(db, input.scope, scopeKey);
    const existingRow = db.prepare(`
      SELECT scope, scope_key, content, content_hash, revision, updated_at, source, source_file
      FROM session_identity_profiles WHERE scope = ? AND scope_key = ?
    `).get(input.scope, scopeKey) as ProfileRow | undefined;

    const rev = typeof input.revision === 'number' && Number.isFinite(input.revision)
      ? Math.max(0, Math.trunc(input.revision))
      : undefined;

    if (input.deleted) {
      if (rev !== undefined && wm !== null && rev < wm.revision) {
        db.exec('ROLLBACK');
        return {
          applied: false,
          deletedRow: false,
          profile: existingRow ? {
            scope: existingRow.scope,
            scopeKey: existingRow.scope_key,
            content: existingRow.content,
            contentHash: existingRow.content_hash,
            revision: existingRow.revision,
            updatedAt: existingRow.updated_at,
            source: existingRow.source,
            ...(existingRow.source_file ? { sourceFile: existingRow.source_file } : {}),
          } : null,
        };
      }
      if (existingRow) {
        recordLocalIdentityHistoryInTx(db, {
          scope: input.scope,
          scopeKey,
          content: existingRow.content,
          contentHash: existingRow.content_hash,
          revision: existingRow.revision,
          source: existingRow.source,
          action: input.historyAction ?? 'before_cloud_delete',
          changeSummary: input.changeSummary ?? null,
          isDeleted: false,
          createdAt: input.updatedAt ?? Date.now(),
        });
      }
      const delRes = db.prepare(`
        DELETE FROM session_identity_profiles WHERE scope = ? AND scope_key = ?
      `).run(input.scope, scopeKey);
      if (rev !== undefined) {
        writeCloudWatermarkWithDb(db, input.scope, scopeKey, rev, true);
      }
      db.exec('COMMIT');
      return { applied: true, deletedRow: Number(delRes.changes) > 0, profile: null };
    }

    if (input.onlyIfAbsent && existingRow) {
      db.exec('ROLLBACK');
      return { applied: false, deletedRow: false };
    }

    const effectiveRev = rev ?? 1;
    if (wm !== null && (effectiveRev < wm.revision || (effectiveRev === wm.revision && (wm.deleted || !existingRow)))) {
      db.exec('ROLLBACK');
      return {
        applied: false,
        deletedRow: false,
        profile: existingRow ? {
          scope: existingRow.scope,
          scopeKey: existingRow.scope_key,
          content: existingRow.content,
          contentHash: existingRow.content_hash,
          revision: existingRow.revision,
          updatedAt: existingRow.updated_at,
          source: existingRow.source,
          ...(existingRow.source_file ? { sourceFile: existingRow.source_file } : {}),
        } : null,
      };
    }
    if (typeof input.content !== 'string') {
      db.exec('ROLLBACK');
      return { applied: false, deletedRow: false };
    }

    const sanitized = sanitizeExactIdentityContent({
      rawContent: input.content,
      providedHash: typeof input.contentHash === 'string' && input.contentHash ? input.contentHash : undefined,
      scope: input.scope,
    });
    if (!sanitized.content) {
      if (sanitized.strippedChanged) {
        const delRes = db.prepare(`
          DELETE FROM session_identity_profiles WHERE scope = ? AND scope_key = ?
        `).run(input.scope, scopeKey);
        writeCloudWatermarkWithDb(db, input.scope, scopeKey, effectiveRev, true);
        db.exec('COMMIT');
        return { applied: true, deletedRow: Number(delRes.changes) > 0, profile: null };
      }
      db.exec('ROLLBACK');
      return { applied: false, deletedRow: false };
    }

    if (wm !== null && effectiveRev === wm.revision && existingRow?.content_hash === sanitized.contentHash) {
      db.exec('ROLLBACK');
      return {
        applied: false,
        deletedRow: false,
        profile: {
          scope: existingRow.scope,
          scopeKey: existingRow.scope_key,
          content: existingRow.content,
          contentHash: existingRow.content_hash,
          revision: existingRow.revision,
          updatedAt: existingRow.updated_at,
          source: existingRow.source,
          ...(existingRow.source_file ? { sourceFile: existingRow.source_file } : {}),
        },
      };
    }

    const updatedAt = typeof input.updatedAt === 'number' && Number.isFinite(input.updatedAt) ? input.updatedAt : Date.now();
    const source: 'web' | 'mcp' = input.source ?? (input.onlyIfAbsent ? 'mcp' : 'web');
    if (existingRow && existingRow.content_hash !== sanitized.contentHash) {
      const matchedExpectedBase = input.expectedReplacedHash === undefined
        || existingRow.content_hash === input.expectedReplacedHash;
      recordLocalIdentityHistoryInTx(db, {
        scope: input.scope,
        scopeKey,
        content: existingRow.content,
        contentHash: existingRow.content_hash,
        revision: existingRow.revision,
        source: existingRow.source,
        action: input.historyAction ?? 'before_cloud_sync',
        changeSummary: matchedExpectedBase ? (input.changeSummary ?? null) : null,
        isDeleted: false,
        createdAt: updatedAt,
      });
    }
    db.prepare(`
      INSERT OR REPLACE INTO session_identity_profiles
        (scope, scope_key, content, content_hash, revision, updated_at, source, source_file)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.scope,
      scopeKey,
      sanitized.content,
      sanitized.contentHash,
      effectiveRev,
      updatedAt,
      source,
      input.sourceFile ?? null,
    );
    writeCloudWatermarkWithDb(db, input.scope, scopeKey, effectiveRev, false);
    db.exec('COMMIT');
    return {
      applied: true,
      deletedRow: false,
      profile: {
        scope: input.scope,
        scopeKey,
        content: sanitized.content,
        contentHash: sanitized.contentHash,
        revision: effectiveRev,
        updatedAt,
        source,
        ...(input.sourceFile ? { sourceFile: input.sourceFile } : {}),
      },
    };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}
