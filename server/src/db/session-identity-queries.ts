import { createHash } from 'node:crypto';
import type { Database } from './client.js';
import {
  SESSION_IDENTITY_SCOPES,
  SESSION_IDENTITY_SYNC_MAX_BYTES,
  SESSION_IDENTITY_SYNC_MAX_PROFILES,
  SESSION_IDENTITY_SYNC_STATEMENT_TIMEOUT_MS,
  isCanonicalProjectIdentityKey,
  isLocalProjectIdentityOverrideKey,
  normalizeSessionIdentityContent,
  sessionIdentityContentLength,
  truncateSessionIdentityForSync,
  type SessionIdentityProfile,
  type SessionIdentityScope,
} from '../../../shared/session-identity.js';
import {
  SESSION_IDENTITY_NOTIFY_CHANNEL,
  type SessionIdentityNotifyPayload,
} from '../../../shared/session-identity-ws.js';
import { recordServerIdentityHistoryInTx } from './session-identity-history-queries.js';

interface IdentityProfileRow {
  scope: SessionIdentityScope;
  scope_key: string;
  /**
   * NULL once a PROJECT/SESSION row's content has been migrated to (and
   * hash-confirmed by) its owning daemon (legacy 097) OR deleted via tombstone
   * (`deleted_at IS NOT NULL`). USER-scope rows are never null.
   */
  content: string | null;
  content_hash: string;
  revision: number;
  updated_at: number;
  source: 'web' | 'mcp';
  source_file: string | null;
  deleted_at?: number | string | null;
}

export interface SessionIdentityProfileState {
  profile: SessionIdentityProfile;
  hasContent: boolean;
  isDeleted: boolean;
  deletedAt: number | null;
  rawContentHash: string;
}

const fallbackProjectTxQueues = new Map<string, Promise<unknown>>();

async function runFallbackQueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = fallbackProjectTxQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  fallbackProjectTxQueues.set(key, gate);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (fallbackProjectTxQueues.get(key) === gate) {
      fallbackProjectTxQueues.delete(key);
    }
  }
}

export async function runIdentityTransaction<T>(
  db: Database,
  lockKey: string,
  fn: (tx: Database) => Promise<T>,
): Promise<T> {
  const txCandidate = db as Database & {
    transaction?: (cb: (tx: Database) => Promise<T>) => Promise<T>;
  };
  if (typeof txCandidate.transaction === 'function') {
    return txCandidate.transaction(async (tx) => {
      await tx.queryOne('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockKey]);
      return fn(tx);
    });
  }
  return runFallbackQueue(lockKey, () => fn(db));
}

export function projectProfileForSync(profile: SessionIdentityProfile): {
  profile: SessionIdentityProfile;
  originalContentHash: string;
  truncated: boolean;
} {
  if (!profile.content) {
    return { profile, originalContentHash: profile.contentHash, truncated: false };
  }
  const { content, truncated } = truncateSessionIdentityForSync(profile.content, profile.scope);
  if (!truncated) {
    return { profile, originalContentHash: profile.contentHash, truncated: false };
  }
  const contentHash = createHash('sha256').update(content, 'utf8').digest('hex');
  return {
    profile: { ...profile, content, contentHash },
    originalContentHash: profile.contentHash,
    truncated: true,
  };
}

export interface SessionIdentityProfileSnapshot {
  profiles: SessionIdentityProfile[];
  truncated: boolean;
}

interface IdentityMetadataRow {
  scope: SessionIdentityScope;
  scope_key: string;
  content_hash: string;
  content_length: number;
  revision: number;
  updated_at: number;
  source: 'web' | 'mcp';
  source_file: string | null;
}

function mapMetadataRow(row: IdentityMetadataRow): SessionIdentityProfile {
  return {
    scope: row.scope,
    scopeKey: row.scope_key,
    content: '',
    contentHash: row.content_hash,
    revision: Number(row.revision),
    updatedAt: Number(row.updated_at),
    source: row.source,
    ...(row.source_file ? { sourceFile: row.source_file } : {}),
  };
}

export async function getSessionIdentityMetadata(
  db: Database,
  userId: string,
  scope: SessionIdentityScope,
  scopeKey: string,
): Promise<SessionIdentityProfile | null> {
  const row = await db.queryOne<IdentityMetadataRow>(
    `SELECT scope, scope_key, content_hash, content_length, revision, updated_at, source, source_file
       FROM session_identity_metadata
      WHERE user_id = $1 AND scope = $2 AND scope_key = $3`,
    [userId, scope, scopeKey],
  );
  return row ? mapMetadataRow(row) : null;
}

export async function upsertSessionIdentityMetadata(
  db: Database,
  input: {
    userId: string;
    scope: SessionIdentityScope;
    scopeKey: string;
    contentHash: string;
    contentLength: number;
    source: 'web' | 'mcp';
    sourceFile?: string;
  },
): Promise<SessionIdentityProfile> {
  const now = Date.now();
  const row = await db.queryOne<IdentityMetadataRow>(
    `INSERT INTO session_identity_metadata
       (user_id, scope, scope_key, content_hash, content_length, source, revision, updated_at, source_file)
     VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8)
     ON CONFLICT (user_id, scope, scope_key) DO UPDATE SET
       content_hash = excluded.content_hash,
       content_length = excluded.content_length,
       source = excluded.source,
       source_file = excluded.source_file,
       revision = session_identity_metadata.revision + 1,
       updated_at = excluded.updated_at
     RETURNING scope, scope_key, content_hash, content_length, revision, updated_at, source, source_file`,
    [input.userId, input.scope, input.scopeKey, input.contentHash, input.contentLength, input.source, now, input.sourceFile ?? null],
  );
  if (!row) throw new Error('identity metadata write failed');
  return mapMetadataRow(row);
}

export async function deleteSessionIdentityMetadata(
  db: Database,
  userId: string,
  scope: SessionIdentityScope,
  scopeKey: string,
): Promise<boolean> {
  const result = await db.execute(
    `DELETE FROM session_identity_metadata WHERE user_id = $1 AND scope = $2 AND scope_key = $3`,
    [userId, scope, scopeKey],
  );
  return result.changes > 0;
}

export async function listSessionIdentityMetadata(
  db: Database,
  userId: string,
): Promise<SessionIdentityProfileSnapshot> {
  const rows = await db.query<IdentityMetadataRow>(
    `SELECT scope, scope_key, content_hash, content_length, revision, updated_at, source, source_file
       FROM session_identity_metadata
      WHERE user_id = $1
      ORDER BY CASE scope WHEN 'user' THEN 0 WHEN 'project' THEN 1 ELSE 2 END, scope_key ASC`,
    [userId],
  );
  return { profiles: rows.map(mapMetadataRow), truncated: false };
}

function mapRow(row: IdentityProfileRow): SessionIdentityProfile {
  return {
    scope: row.scope,
    scopeKey: row.scope_key,
    // NULL (a migrated PROJECT/SESSION row) reads as "no content here" --
    // callers that need PROJECT/SESSION content now read it from the daemon.
    content: row.content ?? '',
    contentHash: row.content_hash,
    revision: Number(row.revision),
    updatedAt: Number(row.updated_at),
    source: row.source,
    ...(row.source_file ? { sourceFile: row.source_file } : {}),
  };
}

export async function getSessionIdentityProfile(
  db: Database,
  userId: string,
  scope: SessionIdentityScope,
  scopeKey: string,
): Promise<SessionIdentityProfile | null> {
  const row = await db.queryOne<IdentityProfileRow>(
    `SELECT scope, scope_key, content, content_hash, revision, updated_at, source, source_file, deleted_at
       FROM session_identity_profiles
      WHERE user_id = $1 AND scope = $2 AND scope_key = $3 AND deleted_at IS NULL`,
    [userId, scope, scopeKey],
  );
  return row ? mapRow(row) : null;
}

export async function getSessionIdentityProfileState(
  db: Database,
  userId: string,
  scope: SessionIdentityScope,
  scopeKey: string,
): Promise<SessionIdentityProfileState | null> {
  const row = await db.queryOne<IdentityProfileRow>(
    `SELECT scope, scope_key, content, content_hash, revision, updated_at, source, source_file, deleted_at
       FROM session_identity_profiles
      WHERE user_id = $1 AND scope = $2 AND scope_key = $3`,
    [userId, scope, scopeKey],
  );
  if (!row) return null;
  const deletedAt = row.deleted_at === null || row.deleted_at === undefined ? null : Number(row.deleted_at);
  const isDeleted = deletedAt !== null;
  return {
    profile: mapRow(row),
    hasContent: !isDeleted && row.content !== null,
    isDeleted,
    deletedAt,
    rawContentHash: row.content_hash,
  };
}

export async function upsertCanonicalProjectIdentityAtomic(
  db: Database,
  input: {
    userId: string;
    scopeKey: string;
    content: string;
    contentHash: string;
    source: 'web' | 'mcp';
    sourceFile?: string;
    excludeServerId?: string;
  },
): Promise<SessionIdentityProfile> {
  const lockKey = `identity:project:${input.userId}:${input.scopeKey}`;
  return runIdentityTransaction(db, lockKey, async (tx) => {
    const now = Date.now();
    const existing = await getSessionIdentityProfileState(tx, input.userId, SESSION_IDENTITY_SCOPES.PROJECT, input.scopeKey);
    if (existing && !existing.isDeleted && existing.hasContent && existing.profile.contentHash !== input.contentHash) {
      await recordServerIdentityHistoryInTx(tx, {
        userId: input.userId,
        scope: SESSION_IDENTITY_SCOPES.PROJECT,
        scopeKey: input.scopeKey,
        content: existing.profile.content,
        contentHash: existing.profile.contentHash,
        revision: existing.profile.revision,
        source: existing.profile.source,
        action: 'before_update',
        isDeleted: false,
        createdAt: now,
      });
    }
    const row = await tx.queryOne<IdentityProfileRow>(
      `INSERT INTO session_identity_profiles
         (user_id, scope, scope_key, content, content_hash, source, revision, updated_at, source_file, deleted_at)
       VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, NULL)
       ON CONFLICT (user_id, scope, scope_key) DO UPDATE SET
         content = excluded.content,
         content_hash = excluded.content_hash,
         source = excluded.source,
         source_file = excluded.source_file,
         deleted_at = NULL,
         revision = session_identity_profiles.revision + 1,
         updated_at = excluded.updated_at
       RETURNING scope, scope_key, content, content_hash, revision, updated_at, source, source_file, deleted_at`,
      [input.userId, SESSION_IDENTITY_SCOPES.PROJECT, input.scopeKey, input.content, input.contentHash, input.source, now, input.sourceFile ?? null],
    );
    if (!row) throw new Error('canonical project identity upsert failed');
    const mapped = mapRow(row);
    await upsertSessionIdentityMetadata(tx, {
      userId: input.userId,
      scope: SESSION_IDENTITY_SCOPES.PROJECT,
      scopeKey: input.scopeKey,
      contentHash: mapped.contentHash,
      contentLength: sessionIdentityContentLength(mapped.content),
      source: mapped.source,
      sourceFile: mapped.sourceFile,
    });
    await emitSessionIdentityNotify(tx, {
      userId: input.userId,
      scope: SESSION_IDENTITY_SCOPES.PROJECT,
      scopeKey: input.scopeKey,
      revision: mapped.revision,
      deleted: false,
      contentHash: mapped.contentHash,
      ...(input.excludeServerId ? { excludeServerId: input.excludeServerId } : {}),
    });
    return mapped;
  });
}

export async function deleteCanonicalProjectIdentityAtomic(
  db: Database,
  input: {
    userId: string;
    scopeKey: string;
    source: 'web' | 'mcp';
    excludeServerId?: string;
  },
): Promise<{ deleted: boolean; tombstoneWritten: boolean; revision: number; deletedAt: number }> {
  const lockKey = `identity:project:${input.userId}:${input.scopeKey}`;
  return runIdentityTransaction(db, lockKey, async (tx) => {
    const existing = await getSessionIdentityProfileState(tx, input.userId, SESSION_IDENTITY_SCOPES.PROJECT, input.scopeKey);
    const existingMeta = await getSessionIdentityMetadata(tx, input.userId, SESSION_IDENTITY_SCOPES.PROJECT, input.scopeKey);
    if (existing?.isDeleted) {
      await deleteSessionIdentityMetadata(tx, input.userId, SESSION_IDENTITY_SCOPES.PROJECT, input.scopeKey);
      return {
        deleted: false,
        tombstoneWritten: false,
        revision: existing.profile.revision,
        deletedAt: existing.deletedAt ?? existing.profile.updatedAt,
      };
    }
    const now = Date.now();
    if (existing && !existing.isDeleted && existing.hasContent) {
      await recordServerIdentityHistoryInTx(tx, {
        userId: input.userId,
        scope: SESSION_IDENTITY_SCOPES.PROJECT,
        scopeKey: input.scopeKey,
        content: existing.profile.content,
        contentHash: existing.profile.contentHash,
        revision: existing.profile.revision,
        source: existing.profile.source,
        action: 'before_delete',
        isDeleted: false,
        createdAt: now,
      });
    }
    const minNextRevision = existing
      ? existing.profile.revision + 1
      : Math.max(1, (existingMeta?.revision ?? 0) + 1);
    const row = await tx.queryOne<IdentityProfileRow>(
      `INSERT INTO session_identity_profiles
         (user_id, scope, scope_key, content, content_hash, source, revision, updated_at, source_file, deleted_at)
       VALUES ($1, $2, $3, NULL, '', $5, $6, $4, NULL, $4)
       ON CONFLICT (user_id, scope, scope_key) DO UPDATE SET
         content = NULL,
         content_hash = '',
         deleted_at = excluded.deleted_at,
         revision = GREATEST(session_identity_profiles.revision + 1, excluded.revision),
         updated_at = excluded.updated_at,
         source = excluded.source,
         source_file = NULL
        WHERE session_identity_profiles.deleted_at IS NULL
       RETURNING scope, scope_key, content, content_hash, revision, updated_at, source, source_file, deleted_at`,
      [input.userId, SESSION_IDENTITY_SCOPES.PROJECT, input.scopeKey, now, input.source, minNextRevision],
    );
    await deleteSessionIdentityMetadata(tx, input.userId, SESSION_IDENTITY_SCOPES.PROJECT, input.scopeKey);
    const hadResource = Boolean((existing && !existing.isDeleted) || existingMeta);
    if (!row) {
      const latest = await getSessionIdentityProfileState(tx, input.userId, SESSION_IDENTITY_SCOPES.PROJECT, input.scopeKey);
      return {
        deleted: false,
        tombstoneWritten: false,
        revision: latest?.profile.revision ?? existing?.profile.revision ?? 0,
        deletedAt: latest?.deletedAt ?? now,
      };
    }
    const mapped = mapRow(row);
    const deletedAt = Number(row.deleted_at ?? now);
    await emitSessionIdentityNotify(tx, {
      userId: input.userId,
      scope: SESSION_IDENTITY_SCOPES.PROJECT,
      scopeKey: input.scopeKey,
      revision: mapped.revision,
      deleted: true,
      ...(input.excludeServerId ? { excludeServerId: input.excludeServerId } : {}),
    });
    return { deleted: hadResource, tombstoneWritten: true, revision: mapped.revision, deletedAt };
  });
}

export async function confirmMigratedSessionIdentity(
  db: Database,
  input: {
    userId: string;
    scope: 'project' | 'session';
    scopeKey: string;
    contentHash: string;
  },
): Promise<void> {
  if (input.scope === SESSION_IDENTITY_SCOPES.PROJECT) {
    if (isLocalProjectIdentityOverrideKey(input.scopeKey) || !isCanonicalProjectIdentityKey(input.scopeKey)) {
      return;
    }
  }
  const lockKey = `identity:${input.scope}:${input.userId}:${input.scopeKey}`;
  await runIdentityTransaction(db, lockKey, async (tx) => {
    const state = await getSessionIdentityProfileState(tx, input.userId, input.scope, input.scopeKey);
    if (!state || state.isDeleted || !state.hasContent) return;
    if (state.rawContentHash !== input.contentHash) return;
    if (input.scope === SESSION_IDENTITY_SCOPES.PROJECT) {
      const existingMeta = await getSessionIdentityMetadata(tx, input.userId, SESSION_IDENTITY_SCOPES.PROJECT, input.scopeKey);
      if (existingMeta && existingMeta.contentHash === state.rawContentHash) return;
    }
    await upsertSessionIdentityMetadata(tx, {
      userId: input.userId,
      scope: input.scope,
      scopeKey: input.scopeKey,
      contentHash: state.rawContentHash,
      contentLength: sessionIdentityContentLength(state.profile.content),
      source: state.profile.source,
      sourceFile: state.profile.sourceFile,
    });
    if (input.scope === SESSION_IDENTITY_SCOPES.SESSION) {
      await tx.execute(
        `UPDATE session_identity_profiles SET content = NULL
          WHERE user_id = $1 AND scope = $2 AND scope_key = $3 AND content_hash = $4`,
        [input.userId, input.scope, input.scopeKey, input.contentHash],
      );
    }
  });
}

export type CanonicalProjectBackfillOutcome =
  | { status: 'backfilled'; profile: SessionIdentityProfile; truncated: boolean }
  | { status: 'already_populated'; state: SessionIdentityProfileState }
  | { status: 'deleted'; state: SessionIdentityProfileState }
  | { status: 'hash_mismatch'; state: SessionIdentityProfileState | null }
  | { status: 'missing' };

function contentMatchesHash(rawContent: string, normalizedContent: string, expectedHash: string): boolean {
  const normHash = createHash('sha256').update(normalizedContent, 'utf8').digest('hex');
  if (normHash === expectedHash) return true;
  if (rawContent !== normalizedContent) {
    return createHash('sha256').update(rawContent, 'utf8').digest('hex') === expectedHash;
  }
  return false;
}

export async function executeCanonicalProjectBackfill(
  db: Database,
  input: {
    userId: string;
    scopeKey: string;
    declaredContentHash?: string;
    excludeServerId?: string;
    fetchLocalContent: () => Promise<string | null>;
  },
): Promise<CanonicalProjectBackfillOutcome> {
  const preState = await getSessionIdentityProfileState(db, input.userId, SESSION_IDENTITY_SCOPES.PROJECT, input.scopeKey);
  if (preState?.isDeleted) return { status: 'deleted', state: preState };
  if (preState?.hasContent) return { status: 'already_populated', state: preState };

  const preMeta = await getSessionIdentityMetadata(db, input.userId, SESSION_IDENTITY_SCOPES.PROJECT, input.scopeKey);
  const preExpectedHash = preMeta?.contentHash || preState?.rawContentHash || null;
  if (preExpectedHash && input.declaredContentHash && input.declaredContentHash !== preExpectedHash) {
    return { status: 'hash_mismatch', state: preState };
  }

  const rawContent = await input.fetchLocalContent();
  if (typeof rawContent !== 'string' || !rawContent.trim()) {
    return { status: 'missing' };
  }
  const normalizedRaw = normalizeSessionIdentityContent(rawContent);
  if (!normalizedRaw) return { status: 'missing' };

  if (input.declaredContentHash && !contentMatchesHash(rawContent, normalizedRaw, input.declaredContentHash)) {
    return { status: 'hash_mismatch', state: preState };
  }
  if (preExpectedHash && !contentMatchesHash(rawContent, normalizedRaw, preExpectedHash)) {
    return { status: 'hash_mismatch', state: preState };
  }

  const { content: finalContent, truncated } = truncateSessionIdentityForSync(normalizedRaw, SESSION_IDENTITY_SCOPES.PROJECT);
  if (!finalContent) return { status: 'missing' };
  const finalHash = createHash('sha256').update(finalContent, 'utf8').digest('hex');

  const lockKey = `identity:project:${input.userId}:${input.scopeKey}`;
  return runIdentityTransaction(db, lockKey, async (tx) => {
    const txState = await getSessionIdentityProfileState(tx, input.userId, SESSION_IDENTITY_SCOPES.PROJECT, input.scopeKey);
    if (txState?.isDeleted) return { status: 'deleted', state: txState };
    if (txState?.hasContent) return { status: 'already_populated', state: txState };

    const txMeta = await getSessionIdentityMetadata(tx, input.userId, SESSION_IDENTITY_SCOPES.PROJECT, input.scopeKey);
    const txExpectedHash = txMeta?.contentHash || txState?.rawContentHash || null;
    if (txExpectedHash && !contentMatchesHash(rawContent, normalizedRaw, txExpectedHash)) {
      return { status: 'hash_mismatch', state: txState };
    }

    const now = Date.now();
    const row = await tx.queryOne<IdentityProfileRow>(
      `INSERT INTO session_identity_profiles
         (user_id, scope, scope_key, content, content_hash, source, revision, updated_at, source_file, deleted_at)
       VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, NULL)
       ON CONFLICT (user_id, scope, scope_key) DO UPDATE SET
         content = excluded.content,
         content_hash = excluded.content_hash,
         source = excluded.source,
         source_file = excluded.source_file,
         deleted_at = NULL,
         revision = session_identity_profiles.revision + 1,
         updated_at = excluded.updated_at
       WHERE session_identity_profiles.content IS NULL
         AND session_identity_profiles.deleted_at IS NULL
       RETURNING scope, scope_key, content, content_hash, revision, updated_at, source, source_file, deleted_at`,
      [input.userId, SESSION_IDENTITY_SCOPES.PROJECT, input.scopeKey, finalContent, finalHash, 'mcp', now, null],
    );
    if (!row) {
      const afterState = await getSessionIdentityProfileState(tx, input.userId, SESSION_IDENTITY_SCOPES.PROJECT, input.scopeKey);
      if (afterState?.isDeleted) return { status: 'deleted', state: afterState };
      if (afterState?.hasContent) return { status: 'already_populated', state: afterState };
      return { status: 'hash_mismatch', state: afterState };
    }
    const mapped = mapRow(row);
    await upsertSessionIdentityMetadata(tx, {
      userId: input.userId,
      scope: SESSION_IDENTITY_SCOPES.PROJECT,
      scopeKey: input.scopeKey,
      contentHash: mapped.contentHash,
      contentLength: sessionIdentityContentLength(mapped.content),
      source: mapped.source,
      sourceFile: mapped.sourceFile,
    });
    const notifyExclude = truncated ? undefined : input.excludeServerId;
    await emitSessionIdentityNotify(tx, {
      userId: input.userId,
      scope: SESSION_IDENTITY_SCOPES.PROJECT,
      scopeKey: input.scopeKey,
      revision: mapped.revision,
      deleted: false,
      contentHash: mapped.contentHash,
      ...(notifyExclude ? { excludeServerId: notifyExclude } : {}),
    });
    return { status: 'backfilled', profile: mapped, truncated };
  });
}

export async function emitSessionIdentityNotify(
  db: Database,
  payload: SessionIdentityNotifyPayload,
): Promise<void> {
  await db.execute('SELECT pg_notify($1, $2)', [
    SESSION_IDENTITY_NOTIFY_CHANNEL,
    JSON.stringify(payload),
  ]);
}

export async function listSessionIdentityProfiles(
  db: Database,
  userId: string,
  serverId?: string,
): Promise<SessionIdentityProfileSnapshot> {
  const params: unknown[] = [userId];
  // The daemon owns the authoritative live-session projection (including
  // contextNamespace project IDs and sub-sessions). The server cannot safely
  // reconstruct those keys from sessions alone, so serverId only selects the
  // bounded sync mode; the daemon applies profilesForSession locally.
  const relevant = serverId ? 'TRUE' : `scope = 'user'`;
  params.push(SESSION_IDENTITY_SYNC_MAX_PROFILES, SESSION_IDENTITY_SYNC_MAX_BYTES);
  const query = async (queryDb: Database): Promise<SessionIdentityProfileSnapshot> => {
    const bounds = await queryDb.queryOne<{ total_profiles: number | string; total_bytes: number | string }>(
      `SELECT COUNT(*)::int AS total_profiles,
              COALESCE(SUM(octet_length(content)), 0)::bigint AS total_bytes
         FROM session_identity_profiles
        WHERE user_id = $1 AND deleted_at IS NULL AND ${relevant}`,
      [userId],
    );
    const rows = await queryDb.query<IdentityProfileRow>(
      `WITH candidates AS (
       SELECT scope, scope_key, octet_length(content) AS content_bytes,
              ROW_NUMBER() OVER (
                ORDER BY CASE scope WHEN 'user' THEN 0 WHEN 'project' THEN 1 ELSE 2 END, scope_key ASC
              ) AS profile_rank
         FROM session_identity_profiles
        WHERE user_id = $1 AND deleted_at IS NULL AND ${relevant}
        ORDER BY CASE scope WHEN 'user' THEN 0 WHEN 'project' THEN 1 ELSE 2 END, scope_key ASC
        LIMIT $2::int
     ), bounded AS (
       SELECT scope, scope_key, profile_rank,
              SUM(content_bytes) OVER (
                ORDER BY CASE scope WHEN 'user' THEN 0 WHEN 'project' THEN 1 ELSE 2 END, scope_key ASC
                ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
              ) AS bytes_so_far
         FROM candidates
     )
     SELECT profile.scope, profile.scope_key, profile.content, profile.content_hash,
            profile.revision, profile.updated_at, profile.source, profile.source_file
       FROM bounded
       JOIN session_identity_profiles AS profile
         ON profile.user_id = $1 AND profile.scope = bounded.scope AND profile.scope_key = bounded.scope_key
      WHERE profile_rank <= $2::int
        AND (bytes_so_far <= $3::bigint OR profile_rank = 1)
      ORDER BY profile_rank ASC`,
      params,
    );
    return {
      profiles: rows.map((row) => projectProfileForSync(mapRow(row)).profile),
      truncated: Number(bounds?.total_profiles ?? 0) > SESSION_IDENTITY_SYNC_MAX_PROFILES
        || Number(bounds?.total_bytes ?? 0) > SESSION_IDENTITY_SYNC_MAX_BYTES,
    };
  };
  let snapshot: SessionIdentityProfileSnapshot;
  // Keep the timeout local to the pooled connection. Test doubles from the
  // route unit tests do not implement transactions, so retain their direct
  // query path while production PostgreSQL always gets the bound.
  if (typeof (db as Database & { transaction?: unknown }).transaction === 'function') {
    snapshot = await db.transaction(async (tx) => {
      await tx.exec(`SET LOCAL statement_timeout = '${SESSION_IDENTITY_SYNC_STATEMENT_TIMEOUT_MS}ms'`);
      return query(tx);
    });
  } else {
    snapshot = await query(db);
  }
  return snapshot;
}

export async function upsertSessionIdentityProfile(
  db: Database,
  input: {
    userId: string;
    scope: SessionIdentityScope;
    scopeKey: string;
    content: string;
    contentHash: string;
    source: 'web' | 'mcp';
    expectedRevision?: number;
    expectedContentHash?: string | null;
    sourceFile?: string;
    changeSummary?: string;
  },
): Promise<SessionIdentityProfile | 'revision_conflict'> {
  const lockKey = `identity:${input.scope}:${input.userId}:${input.scopeKey}`;
  return runIdentityTransaction(db, lockKey, async (tx) => {
    const existing = await getSessionIdentityProfileState(tx, input.userId, input.scope, input.scopeKey);
    const liveExisting = existing && !existing.isDeleted && existing.hasContent ? existing.profile : null;

    if (input.expectedRevision !== undefined) {
      const actualRevision = liveExisting ? liveExisting.revision : 0;
      if (actualRevision !== input.expectedRevision) {
        return 'revision_conflict';
      }
    }
    if (input.expectedContentHash !== undefined) {
      const actualHash = liveExisting ? liveExisting.contentHash : null;
      if (actualHash !== input.expectedContentHash) {
        return 'revision_conflict';
      }
    }

    const now = Date.now();
    if (liveExisting && liveExisting.contentHash !== input.contentHash) {
      await recordServerIdentityHistoryInTx(tx, {
        userId: input.userId,
        scope: input.scope,
        scopeKey: input.scopeKey,
        content: liveExisting.content,
        contentHash: liveExisting.contentHash,
        revision: liveExisting.revision,
        source: liveExisting.source,
        action: 'before_update',
        changeSummary: input.changeSummary ?? null,
        isDeleted: false,
        createdAt: now,
      });
    }

    const row = await tx.queryOne<IdentityProfileRow>(
      `INSERT INTO session_identity_profiles
         (user_id, scope, scope_key, content, content_hash, source, revision, updated_at, source_file, deleted_at)
       VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, NULL)
       ON CONFLICT (user_id, scope, scope_key) DO UPDATE SET
         content = excluded.content,
         content_hash = excluded.content_hash,
         source = excluded.source,
         source_file = excluded.source_file,
         deleted_at = NULL,
         revision = session_identity_profiles.revision + 1,
         updated_at = excluded.updated_at
       RETURNING scope, scope_key, content, content_hash, revision, updated_at, source, source_file, deleted_at`,
      [
        input.userId,
        input.scope,
        input.scopeKey,
        input.content,
        input.contentHash,
        input.source,
        now,
        input.sourceFile ?? null,
      ],
    );
    return row ? mapRow(row) : 'revision_conflict';
  });
}

export async function deleteSessionIdentityProfile(
  db: Database,
  userId: string,
  scope: SessionIdentityScope,
  scopeKey: string,
  expectedRevision?: number,
  source: 'web' | 'mcp' = 'web',
): Promise<'deleted' | 'not_found' | 'revision_conflict'> {
  const lockKey = `identity:${scope}:${userId}:${scopeKey}`;
  return runIdentityTransaction(db, lockKey, async (tx) => {
    const existing = await getSessionIdentityProfileState(tx, userId, scope, scopeKey);
    if (!existing || existing.isDeleted) return 'not_found';
    if (expectedRevision !== undefined && existing.profile.revision !== expectedRevision) {
      return 'revision_conflict';
    }
    const now = Date.now();
    if (existing.hasContent) {
      await recordServerIdentityHistoryInTx(tx, {
        userId,
        scope,
        scopeKey,
        content: existing.profile.content,
        contentHash: existing.profile.contentHash,
        revision: existing.profile.revision,
        source: existing.profile.source,
        action: 'before_delete',
        isDeleted: false,
        createdAt: now,
      });
    }
    // Soft-delete via tombstone so revision stays strictly monotonic across delete/recreate.
    const row = await tx.queryOne<IdentityProfileRow>(
      `UPDATE session_identity_profiles
          SET content = NULL,
              content_hash = '',
              deleted_at = $4,
              revision = session_identity_profiles.revision + 1,
              updated_at = $4,
              source = $5,
              source_file = NULL
        WHERE user_id = $1 AND scope = $2 AND scope_key = $3 AND deleted_at IS NULL
        RETURNING scope, scope_key, content, content_hash, revision, updated_at, source, source_file, deleted_at`,
      [userId, scope, scopeKey, now, source],
    );
    return row ? 'deleted' : 'not_found';
  });
}
