/**
 * Atomic single-transaction cleanup for legacy `IMCODES_PROJECT_PREFERENCES`
 * blocks inside `<project>` identity with `expectedRevision` / `expectedContentHash`
 * CAS protection and idempotent memory migration.
 */

import { createHash, randomUUID } from 'node:crypto';
import type { Database } from './client.js';
import { ImportantMemoryValidationError } from './important-memories.js';
import {
  IMPORTANT_MEMORY_MAX_CONTENT_CHARS,
  IMPORTANT_MEMORY_MAX_TITLE_CHARS,
  normalizeImportantMemoryCategory,
} from '../../../shared/important-memory.js';
import { SESSION_IDENTITY_SCOPES, sessionIdentityContentLength } from '../../../shared/session-identity.js';
import {
  emitSessionIdentityNotify,
  runIdentityTransaction,
  upsertSessionIdentityMetadata,
} from './session-identity-queries.js';

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export async function applyLegacyPreferencesCleanupAtomic(
  db: Database,
  input: {
    userId: string;
    scopeKey: string;
    expectedRevision: number | null;
    expectedContentHash: string | null;
    cleanedContent: string;
    migrateItems: Array<{ title: string; content: string; category?: string }>;
    sharedSession?: boolean;
    excludeServerId?: string;
    now?: number;
  },
): Promise<{
  ok: true;
  identityRevision: number;
  identityContentHash: string;
  updatedAt: number;
  migratedIds: string[];
  memoryRevision: number;
} | {
  ok: false;
  conflict: 'identity_revision_mismatch';
  currentRevision: number | null;
  currentContentHash: string | null;
}> {
  const scopeKey = input.scopeKey.trim();
  if (!scopeKey) {
    throw new ImportantMemoryValidationError('important_memory_invalid_scope', 'scopeKey required', 400);
  }
  const now = input.now ?? Date.now();
  const cleanedHash = sha256Hex(input.cleanedContent);
  const lockKey = `identity:project:${input.userId}:${scopeKey}`;

  return runIdentityTransaction(db, lockKey, async (tx) => {
    const current = await tx.queryOne<{
      content: string | null;
      content_hash: string | null;
      revision: number | string;
      deleted_at: number | string | null;
    }>(
      `SELECT content, content_hash, revision, deleted_at
         FROM session_identity_profiles
        WHERE user_id = $1 AND scope = $2 AND scope_key = $3
        FOR UPDATE`,
      [input.userId, SESSION_IDENTITY_SCOPES.PROJECT, scopeKey],
    );
    const curRev = current && current.deleted_at === null ? Number(current.revision) : null;
    const curHash = current && current.deleted_at === null ? (current.content_hash ?? null) : null;

    if (
      (input.expectedRevision !== null && curRev !== input.expectedRevision)
      || (input.expectedContentHash !== null && curHash !== input.expectedContentHash)
    ) {
      return {
        ok: false as const,
        conflict: 'identity_revision_mismatch' as const,
        currentRevision: curRev,
        currentContentHash: curHash,
      };
    }

    const migratedIds: string[] = [];
    for (const item of input.migrateItems) {
      const title = item.title.trim();
      const content = item.content.trim();
      if (!title || !content) continue;
      if ([...title].length > IMPORTANT_MEMORY_MAX_TITLE_CHARS || [...content].length > IMPORTANT_MEMORY_MAX_CONTENT_CHARS) {
        throw new ImportantMemoryValidationError('important_memory_field_too_long', 'Migrated preference exceeds max length', 400);
      }
      const legacySourceId = `legacy_pref_cleanup:${sha256Hex(`${scopeKey}\0${content}`).slice(0, 32)}`;
      const existingDup = await tx.queryOne<{ id: string }>(
        `SELECT id FROM important_memories
          WHERE user_id = $1 AND scope_type = 'project' AND scope_id = $2
            AND legacy_source_id = $3 AND status = 'active'
          LIMIT 1`,
        [input.userId, scopeKey, legacySourceId],
      );
      if (existingDup) {
        migratedIds.push(existingDup.id);
        continue;
      }
      const newId = `mem_${randomUUID()}`;
      const category = normalizeImportantMemoryCategory(item.category ?? 'decision');
      await tx.execute(
        `INSERT INTO important_memories (
           id, user_id, scope_type, scope_id, title, content, category, topic_key,
           tier, status, locked, authority, expires_at,
           source_doc_id, source_doc_version, source_doc_sha256,
           superseded_by_id, conflict_group_id, legacy_source_id,
           hit_count, last_hit_at, created_at, updated_at, trashed_at
         ) VALUES (
           $1, $2, 'project', $3, $4, $5, $6, NULL,
           'on_demand', 'active', FALSE, 'user_explicit', NULL,
           NULL, NULL, NULL,
           NULL, NULL, $7,
           0, NULL, $8, $8, NULL
         )`,
        [newId, input.userId, scopeKey, title, content, category, legacySourceId, now],
      );
      migratedIds.push(newId);
    }

    const updatedIdentity = await tx.queryOne<{ revision: number | string; content_hash: string; source: string; source_file: string | null }>(
      `INSERT INTO session_identity_profiles
         (user_id, scope, scope_key, content, content_hash, source, revision, updated_at, source_file, deleted_at)
       VALUES ($1, $2, $3, $4, $5, 'web', 1, $6, NULL, NULL)
       ON CONFLICT (user_id, scope, scope_key) DO UPDATE SET
         content = excluded.content,
         content_hash = excluded.content_hash,
         source = excluded.source,
         deleted_at = NULL,
         revision = session_identity_profiles.revision + 1,
         updated_at = excluded.updated_at
       RETURNING revision, content_hash, source, source_file`,
      [input.userId, SESSION_IDENTITY_SCOPES.PROJECT, scopeKey, input.cleanedContent, cleanedHash, now],
    );
    const nextIdentityRev = Number(updatedIdentity?.revision ?? 1);
    await upsertSessionIdentityMetadata(tx, {
      userId: input.userId,
      scope: SESSION_IDENTITY_SCOPES.PROJECT,
      scopeKey,
      contentHash: cleanedHash,
      contentLength: sessionIdentityContentLength(input.cleanedContent),
      source: 'web',
      sourceFile: updatedIdentity?.source_file ?? undefined,
    });
    await emitSessionIdentityNotify(tx, {
      userId: input.userId,
      scope: SESSION_IDENTITY_SCOPES.PROJECT,
      scopeKey,
      revision: nextIdentityRev,
      deleted: false,
      contentHash: cleanedHash,
      ...(input.excludeServerId ? { excludeServerId: input.excludeServerId } : {}),
    });

    let memoryRevision = 0;
    if (migratedIds.length > 0) {
      const revRow = await tx.queryOne<{ revision: number | string }>(
        `INSERT INTO important_memory_scopes (user_id, scope_type, scope_id, revision, dirty_count, updated_at)
         VALUES ($1, 'project', $2, 1, 1, $3)
         ON CONFLICT (user_id, scope_type, scope_id) DO UPDATE SET
           revision = important_memory_scopes.revision + 1,
           dirty_count = important_memory_scopes.dirty_count + 1,
           updated_at = GREATEST(important_memory_scopes.updated_at, $3)
         RETURNING revision`,
        [input.userId, scopeKey, now],
      );
      memoryRevision = Number(revRow?.revision ?? 1);
    }

    return {
      ok: true as const,
      identityRevision: nextIdentityRev,
      identityContentHash: cleanedHash,
      updatedAt: now,
      migratedIds,
      memoryRevision,
    };
  });
}
