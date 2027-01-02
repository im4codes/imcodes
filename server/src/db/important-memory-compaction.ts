/**
 * Postgres transactional store for Phase 3 Important Memory async compaction:
 * - Deadlock-free lock order (NOWAIT on rows inside lease-protected commit; rows-first on revert/resolve).
 * - Server-side lossless guardrails (no silent truncation, expiry preservation, authority x recency).
 * - Post-compaction combined hard-cap auto-demotion (oldest, lowest-hit, unlocked rows only).
 * - Safe single-transaction rollback verifying post-run snapshots before touching any row.
 * - True-order complete conflict group listing & stale-safe resolution.
 * - Atomic single-transaction legacy `IMCODES_PROJECT_PREFERENCES` cleanup with CAS protection.
 */

import { randomUUID } from 'node:crypto';
import type { Database } from './client.js';
import { ImportantMemoryValidationError } from './important-memories.js';
import {
  computeEffectiveIdentityTokens,
  computeEffectivePoolAlwaysBudget,
  resolveEffectiveOrgUnitAncestorIds,
} from './important-memory-budget.js';
import {
  IMPORTANT_MEMORY_MAX_CONTENT_CHARS,
  IMPORTANT_MEMORY_MAX_TITLE_CHARS,
  IMPORTANT_MEMORY_STATUSES,
  IMPORTANT_MEMORY_TIERS,
  computeEffectiveAlwaysBudget,
  estimateImportantMemoryItemTokens,
  isImportantMemoryScopeType,
  normalizeImportantMemoryCategory,
  normalizeImportantMemoryScopeId,
  normalizeImportantMemoryTopicKey,
  type ImportantMemoryAuthority,
  type ImportantMemoryRecord,
  type ImportantMemoryScopeType,
  type ImportantMemoryStatus,
  type ImportantMemoryTier,
} from '../../../shared/important-memory.js';
import {
  IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES,
  IMPORTANT_MEMORY_COMPACTION_DEFAULT_RUNS_LIMIT,
  IMPORTANT_MEMORY_COMPACTION_LEASE_TTL_MS,
  IMPORTANT_MEMORY_COMPACTION_MAX_RUNS_LIMIT,
  IMPORTANT_MEMORY_COMPACTION_RUN_STATUSES,
  IMPORTANT_MEMORY_COMPACTION_TRIGGERS,
  IMPORTANT_MEMORY_CONFLICT_RESOLUTIONS,
  buildMemoryRowFingerprint,
  computeCompactionActionCounts,
  isCompactionTrigger,
  isConflictResolutionKind,
  isSemanticPreservingCompaction,
  pickCompactedAuthority,
  pickCompactedTier,
  validateCompactionCommit,
  type AcquireLeaseResponse,
  type CompactionAction,
  type CompactionActionCounts,
  type CompactionAfterSnapshot,
  type CompactionBeforeSnapshot,
  type CompactionCommitRequest,
  type CompactionCommitResponse,
  type CompactionRunDetailResponse,
  type CompactionRunRecord,
  type CompactionRunStatus,
  type CompactionSupersededPair,
  type CompactionTrigger,
  type ConflictGroupSummary,
  type ResolveConflictRequest,
  type ResolveConflictResponse,
  type RevertCompactionResponse,
} from '../../../shared/important-memory-compaction.js';
export { applyLegacyPreferencesCleanupAtomic } from './legacy-preferences-cleanup.js';

interface RawMemoryRow {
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
  locked: boolean;
  authority: string;
  expires_at: number | string | null;
  source_doc_id: string | null;
  source_doc_version: number | null;
  source_doc_sha256: string | null;
  superseded_by_id: string | null;
  conflict_group_id: string | null;
  legacy_source_id: string | null;
  hit_count: number;
  last_hit_at: number | string | null;
  created_at: number | string;
  updated_at: number | string;
  trashed_at: number | string | null;
}

interface RawScopeRow {
  user_id: string;
  scope_type: string;
  scope_id: string;
  revision: number | string;
  dirty_count: number;
  last_compacted_at: number | string | null;
  lease_owner: string | null;
  lease_expires_at: number | string | null;
  updated_at: number | string;
}

interface RawRunRow {
  id: string;
  user_id: string;
  scope_type: string;
  scope_id: string;
  base_revision: number | string;
  new_revision: number | string;
  trigger: string;
  status: string;
  before_ids: unknown;
  after_ids: unknown;
  superseded_pairs: unknown;
  conflict_groups: unknown;
  before_snapshots: unknown;
  after_snapshots?: unknown;
  demoted_ids?: unknown;
  counts?: unknown;
  summary: string;
  tokens_before: number;
  tokens_after: number;
  created_at: number | string;
  reverted_at: number | string | null;
}

function toNum(raw: number | string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (Array.isArray(raw)) return raw as T[];
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function parseJsonObject<T>(raw: unknown): T | undefined {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as T;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as T) : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function isPgLockBusyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  const causeCode = (err as { cause?: { code?: unknown } }).cause?.code;
  return code === '55P03' || causeCode === '55P03';
}

function mapMemoryRow(row: RawMemoryRow): ImportantMemoryRecord {
  return {
    id: row.id,
    userId: row.user_id,
    scopeType: row.scope_type as ImportantMemoryScopeType,
    scopeId: row.scope_id ?? '',
    title: row.title,
    content: row.content,
    category: row.category || 'other',
    topicKey: row.topic_key ?? null,
    tier: row.tier as ImportantMemoryTier,
    status: row.status as ImportantMemoryStatus,
    locked: Boolean(row.locked),
    authority: row.authority as ImportantMemoryAuthority,
    expiresAt: toNum(row.expires_at),
    sourceDocId: row.source_doc_id ?? null,
    sourceDocVersion: row.source_doc_version ?? null,
    sourceDocSha256: row.source_doc_sha256 ?? null,
    supersededById: row.superseded_by_id ?? null,
    conflictGroupId: row.conflict_group_id ?? null,
    legacySourceId: row.legacy_source_id ?? null,
    hitCount: Number(row.hit_count ?? 0),
    lastHitAt: toNum(row.last_hit_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    trashedAt: toNum(row.trashed_at),
  };
}

function mapRunRow(row: RawRunRow): CompactionRunRecord {
  const counts = parseJsonObject<CompactionActionCounts>(row.counts);
  return {
    id: row.id,
    userId: row.user_id,
    scopeType: row.scope_type as ImportantMemoryScopeType,
    scopeId: row.scope_id ?? '',
    baseRevision: Number(row.base_revision),
    newRevision: Number(row.new_revision),
    trigger: row.trigger as CompactionTrigger,
    status: row.status as CompactionRunStatus,
    beforeIds: parseJsonArray<string>(row.before_ids),
    afterIds: parseJsonArray<string>(row.after_ids),
    supersededPairs: parseJsonArray<CompactionSupersededPair>(row.superseded_pairs),
    conflictGroups: parseJsonArray<string>(row.conflict_groups),
    ...(counts && typeof counts.kept === 'number' ? { counts } : {}),
    summary: row.summary ?? '',
    tokensBefore: Number(row.tokens_before ?? 0),
    tokensAfter: Number(row.tokens_after ?? 0),
    createdAt: Number(row.created_at),
    revertedAt: toNum(row.reverted_at),
  };
}

function assertScope(
  rawScopeType: unknown,
  rawScopeId: unknown,
  sharedSession: boolean,
): { scopeType: ImportantMemoryScopeType; scopeId: string } {
  if (!isImportantMemoryScopeType(rawScopeType)) {
    throw new ImportantMemoryValidationError('important_memory_invalid_scope', 'Invalid scopeType', 400);
  }
  if (sharedSession && rawScopeType === 'user') {
    throw new ImportantMemoryValidationError('important_memory_forbidden', 'Shared sessions cannot compact user-private scope', 403);
  }
  const scopeId = normalizeImportantMemoryScopeId(rawScopeType, typeof rawScopeId === 'string' ? rawScopeId : '');
  if (rawScopeType !== 'user' && !scopeId) {
    throw new ImportantMemoryValidationError('important_memory_invalid_scope', `scopeId required for scope=${rawScopeType}`, 400);
  }
  return { scopeType: rawScopeType, scopeId };
}

function computeTotalTokens(rows: readonly ImportantMemoryRecord[]): number {
  return rows.reduce((sum, item) => sum + estimateImportantMemoryItemTokens(item), 0);
}

// ── Single-flight lease acquire / release ────────────────────────────────────

export async function acquireCompactionLease(
  db: Database,
  input: {
    userId: string;
    scopeType: unknown;
    scopeId?: unknown;
    leaseOwner: string;
    ttlMs?: number;
    sharedSession?: boolean;
    now?: number;
  },
): Promise<AcquireLeaseResponse> {
  const { scopeType, scopeId } = assertScope(input.scopeType, input.scopeId, input.sharedSession === true);
  const leaseOwner = input.leaseOwner.trim();
  if (!leaseOwner || leaseOwner.length > 160) {
    throw new ImportantMemoryValidationError('important_memory_invalid_request', 'Valid leaseOwner required', 400);
  }
  const now = input.now ?? Date.now();
  const ttlMs = Math.max(5_000, Math.min(input.ttlMs ?? IMPORTANT_MEMORY_COMPACTION_LEASE_TTL_MS, 10 * 60_000));
  const leaseExpiresAt = now + ttlMs;

  return db.transaction(async (tx) => {
    await tx.execute(
      `INSERT INTO important_memory_scopes (user_id, scope_type, scope_id, revision, dirty_count, updated_at)
       VALUES ($1, $2, $3, 0, 0, $4)
       ON CONFLICT (user_id, scope_type, scope_id) DO NOTHING`,
      [input.userId, scopeType, scopeId, now],
    );

    const lockedScope = await tx.queryOne<RawScopeRow>(
      `SELECT * FROM important_memory_scopes
        WHERE user_id = $1 AND scope_type = $2 AND scope_id = $3
        FOR UPDATE`,
      [input.userId, scopeType, scopeId],
    );
    if (!lockedScope) {
      throw new ImportantMemoryValidationError('important_memory_scope_missing', 'Scope row unavailable', 500);
    }

    const existingOwner = lockedScope.lease_owner;
    const existingExpiry = toNum(lockedScope.lease_expires_at) ?? 0;
    const leaseHeldByOther = Boolean(existingOwner && existingOwner !== leaseOwner && existingExpiry > now);

    if (leaseHeldByOther) {
      return {
        leased: false,
        leaseOwner: existingOwner,
        leaseExpiresAt: existingExpiry,
        baseRevision: Number(lockedScope.revision),
      };
    }

    await tx.execute(
      `UPDATE important_memory_scopes
          SET lease_owner = $4,
              lease_expires_at = $5,
              updated_at = GREATEST(updated_at, $6)
        WHERE user_id = $1 AND scope_type = $2 AND scope_id = $3`,
      [input.userId, scopeType, scopeId, leaseOwner, leaseExpiresAt, now],
    );

    const rows = await tx.query<RawMemoryRow>(
      `SELECT * FROM important_memories
        WHERE user_id = $1 AND scope_type = $2 AND scope_id = $3 AND status = 'active'
        ORDER BY created_at ASC, id ASC`,
      [input.userId, scopeType, scopeId],
    );

    const ancestorIds = await resolveEffectiveOrgUnitAncestorIds(tx, input.userId, scopeType, scopeId);
    const identityTokens = await computeEffectiveIdentityTokens(
      tx,
      input.userId,
      scopeType,
      scopeId,
      ancestorIds,
      input.sharedSession === true,
    );
    const { poolAlwaysTokens } = await computeEffectivePoolAlwaysBudget(
      tx,
      input.userId,
      scopeType,
      scopeId,
      ancestorIds,
      input.sharedSession === true,
      now,
    );
    const combinedAlwaysTokens = identityTokens + poolAlwaysTokens;

    return {
      leased: true,
      leaseOwner,
      leaseExpiresAt,
      baseRevision: Number(lockedScope.revision),
      dirtyCount: Number(lockedScope.dirty_count ?? 0),
      items: rows.map(mapMemoryRow),
      identityTokens,
      poolAlwaysTokens,
      combinedAlwaysTokens,
    };
  });
}

export async function releaseCompactionLease(
  db: Database,
  input: {
    userId: string;
    scopeType: unknown;
    scopeId?: unknown;
    leaseOwner: string;
    sharedSession?: boolean;
  },
): Promise<{ released: boolean }> {
  const { scopeType, scopeId } = assertScope(input.scopeType, input.scopeId, input.sharedSession === true);
  const leaseOwner = input.leaseOwner.trim();
  if (!leaseOwner) return { released: false };
  const row = await db.queryOne<{ user_id: string }>(
    `UPDATE important_memory_scopes
        SET lease_owner = NULL, lease_expires_at = NULL
      WHERE user_id = $1 AND scope_type = $2 AND scope_id = $3 AND lease_owner = $4
      RETURNING user_id`,
    [input.userId, scopeType, scopeId, leaseOwner],
  );
  return { released: Boolean(row) };
}

// ── Atomic CAS Commit (deadlock-free NOWAIT + expiry + hard-cap demotion) ───

export async function commitCompactionRun(
  db: Database,
  input: CompactionCommitRequest & { userId: string; now?: number },
): Promise<CompactionCommitResponse> {
  const { scopeType, scopeId } = assertScope(input.scopeType, input.scopeId, input.sharedSession === true);
  const leaseOwner = input.leaseOwner?.trim() ?? '';
  if (!leaseOwner) {
    throw new ImportantMemoryValidationError('important_memory_invalid_request', 'leaseOwner required', 400);
  }
  if (!Number.isInteger(input.baseRevision) || input.baseRevision < 0) {
    throw new ImportantMemoryValidationError('important_memory_invalid_request', 'Valid baseRevision required', 400);
  }
  const trigger: CompactionTrigger = isCompactionTrigger(input.trigger)
    ? input.trigger
    : IMPORTANT_MEMORY_COMPACTION_TRIGGERS.AUTO;
  const actions: CompactionAction[] = Array.isArray(input.actions) ? input.actions : [];
  const now = input.now ?? Date.now();
  const hasExplicitIdentityTokens = typeof input.identityTokens === 'number' && Number.isFinite(input.identityTokens);
  const callerIdentityTokens = hasExplicitIdentityTokens ? Math.max(0, Math.trunc(input.identityTokens!)) : 0;

  try {
    return await db.transaction(async (tx) => {
      const scopeRow = await tx.queryOne<RawScopeRow>(
        `SELECT * FROM important_memory_scopes
          WHERE user_id = $1 AND scope_type = $2 AND scope_id = $3
          FOR UPDATE`,
        [input.userId, scopeType, scopeId],
      );
      if (!scopeRow) {
        return {
          ok: false,
          conflict: 'lease_lost' as const,
          errorCode: 'lease_lost',
          message: 'Compaction scope does not exist',
        };
      }
      const existingExpiry = toNum(scopeRow.lease_expires_at) ?? 0;
      if (scopeRow.lease_owner !== leaseOwner || existingExpiry < now) {
        return {
          ok: false,
          conflict: 'lease_lost' as const,
          errorCode: 'lease_lost',
          message: 'Compaction lease expired or held by another worker',
          currentRevision: Number(scopeRow.revision),
        };
      }

      const currentRevision = Number(scopeRow.revision);
      if (currentRevision !== input.baseRevision) {
        await tx.execute(
          `UPDATE important_memory_scopes
              SET lease_owner = NULL, lease_expires_at = NULL
            WHERE user_id = $1 AND scope_type = $2 AND scope_id = $3 AND lease_owner = $4`,
          [input.userId, scopeType, scopeId, leaseOwner],
        );
        return {
          ok: false,
          conflict: 'revision_mismatch' as const,
          errorCode: 'revision_mismatch',
          message: `Scope revision advanced from ${input.baseRevision} to ${currentRevision}`,
          currentRevision,
        };
      }

      // Lock active rows with NOWAIT in deterministic ID order so concurrent normal
      // writes (PATCH / resolveConflictGroup) never deadlock against compaction.
      const activeRowsRaw = await tx.query<RawMemoryRow>(
        `SELECT * FROM important_memories
          WHERE user_id = $1 AND scope_type = $2 AND scope_id = $3 AND status = 'active'
          ORDER BY id ASC
          FOR UPDATE NOWAIT`,
        [input.userId, scopeType, scopeId],
      );
      const activeRows = activeRowsRaw.map(mapMemoryRow);
      const byId = new Map(activeRows.map((r) => [r.id, r]));

      const validation = validateCompactionCommit(activeRows, actions);
      if (!validation.ok) {
        await tx.execute(
          `UPDATE important_memory_scopes
              SET lease_owner = NULL, lease_expires_at = NULL
            WHERE user_id = $1 AND scope_type = $2 AND scope_id = $3 AND lease_owner = $4`,
          [input.userId, scopeType, scopeId, leaseOwner],
        );
        return {
          ok: false,
          conflict: 'validation_failed' as const,
          errorCode: validation.errors[0]?.code ?? 'validation_failed',
          message: validation.errors.map((e) => `${e.code}: ${e.message}`).join('; '),
          currentRevision,
        };
      }

      const tokensBefore = computeTotalTokens(activeRows);
      const beforeMap = new Map<string, CompactionBeforeSnapshot>();
      const afterIds: string[] = [];
      const afterSnapshots: CompactionAfterSnapshot[] = [];
      const archivedIds: string[] = [];
      const demotedIds: string[] = [];
      const supersededPairs: CompactionSupersededPair[] = [];
      const conflictGroups: string[] = [];
      const createdMemories: ImportantMemoryRecord[] = [];

      const recordBefore = (
        row: ImportantMemoryRecord,
        post: Partial<Pick<CompactionBeforeSnapshot, 'postStatus' | 'postSupersededById' | 'postConflictGroupId' | 'postTopicKey' | 'postTier' | 'postUpdatedAt' | 'postFingerprint'>>,
      ) => {
        const existing = beforeMap.get(row.id);
        if (existing) {
          // Keep the earliest pre-run state, always refresh post-run state to the final write!
          beforeMap.set(row.id, { ...existing, ...post });
          return;
        }
        beforeMap.set(row.id, {
          id: row.id,
          status: row.status,
          supersededById: row.supersededById,
          conflictGroupId: row.conflictGroupId,
          topicKey: row.topicKey,
          tier: row.tier,
          locked: row.locked,
          scopeType: row.scopeType,
          scopeId: row.scopeId,
          updatedAt: row.updatedAt,
          ...post,
        });
      };

      const activeTopicKeys = new Set<string>();
      for (const action of actions) {
        if (
          action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.KEEP
          || action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.FLAG_CONFLICT
        ) {
          for (const id of action.sourceIds) {
            const row = byId.get(id);
            if (row?.topicKey) activeTopicKeys.add(row.topicKey);
          }
        } else if (action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.SUPERSEDE && action.winnerId) {
          const winner = byId.get(action.winnerId);
          if (winner?.topicKey) activeTopicKeys.add(winner.topicKey);
        }
      }

      const pendingInserts: Array<{
        id: string;
        sources: ImportantMemoryRecord[];
        action: CompactionAction;
      }> = [];

      for (const action of actions) {
        if (action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.KEEP) continue;

        if (action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.MERGE || action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.COMPRESS) {
          const sources = action.sourceIds.map((id) => byId.get(id)!).filter(Boolean);
          const newId = `mem_${randomUUID()}`;
          for (const src of sources) {
            archivedIds.push(src.id);
            supersededPairs.push({ loserId: src.id, winnerId: newId, reason: action.reason || action.type });
            const updated = await tx.queryOne<RawMemoryRow>(
              `UPDATE important_memories
                  SET status = $3,
                      superseded_by_id = $4,
                      updated_at = $5
                WHERE user_id = $1 AND id = $2
                RETURNING *`,
              [input.userId, src.id, IMPORTANT_MEMORY_STATUSES.SUPERSEDED, newId, now],
            );
            const postRow = updated ? mapMemoryRow(updated) : { ...src, status: IMPORTANT_MEMORY_STATUSES.SUPERSEDED, supersededById: newId, updatedAt: now };
            recordBefore(src, {
              postStatus: postRow.status,
              postSupersededById: postRow.supersededById,
              postConflictGroupId: postRow.conflictGroupId,
              postTopicKey: postRow.topicKey,
              postTier: postRow.tier,
              postUpdatedAt: postRow.updatedAt,
              postFingerprint: buildMemoryRowFingerprint(postRow),
            });
          }
          pendingInserts.push({ id: newId, sources, action });
          continue;
        }

        if (action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.SUPERSEDE) {
          const winnerId = action.winnerId!;
          for (const id of action.sourceIds) {
            if (id === winnerId) continue;
            const loser = byId.get(id);
            if (!loser) continue;
            archivedIds.push(loser.id);
            supersededPairs.push({ loserId: loser.id, winnerId, reason: action.reason || 'supersede' });
            const updated = await tx.queryOne<RawMemoryRow>(
              `UPDATE important_memories
                  SET status = $3,
                      superseded_by_id = $4,
                      updated_at = $5
                WHERE user_id = $1 AND id = $2
                RETURNING *`,
              [input.userId, loser.id, IMPORTANT_MEMORY_STATUSES.SUPERSEDED, winnerId, now],
            );
            const postRow = updated ? mapMemoryRow(updated) : { ...loser, status: IMPORTANT_MEMORY_STATUSES.SUPERSEDED, supersededById: winnerId, updatedAt: now };
            recordBefore(loser, {
              postStatus: postRow.status,
              postSupersededById: postRow.supersededById,
              postConflictGroupId: postRow.conflictGroupId,
              postTopicKey: postRow.topicKey,
              postTier: postRow.tier,
              postUpdatedAt: postRow.updatedAt,
              postFingerprint: buildMemoryRowFingerprint(postRow),
            });
          }
          continue;
        }

        if (action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.FLAG_CONFLICT) {
          const groupId = `cg_${randomUUID()}`;
          conflictGroups.push(groupId);
          for (const id of action.sourceIds) {
            const row = byId.get(id);
            if (!row) continue;
            // Preserve true pre-conflict `updated_at` so newer/older UI order stays accurate!
            const updated = await tx.queryOne<RawMemoryRow>(
              `UPDATE important_memories
                  SET conflict_group_id = $3
                WHERE user_id = $1 AND id = $2
                RETURNING *`,
              [input.userId, row.id, groupId],
            );
            const postRow = updated ? mapMemoryRow(updated) : { ...row, conflictGroupId: groupId };
            recordBefore(row, {
              postStatus: postRow.status,
              postSupersededById: postRow.supersededById,
              postConflictGroupId: postRow.conflictGroupId,
              postTopicKey: postRow.topicKey,
              postTier: postRow.tier,
              postUpdatedAt: postRow.updatedAt,
              postFingerprint: buildMemoryRowFingerprint(postRow),
            });
          }
        }
      }

      for (const pending of pendingInserts) {
        const { id: newId, sources, action } = pending;
        const result = action.result!;
        const title = result.title.trim();
        const content = result.content.trim();
        if ([...title].length > IMPORTANT_MEMORY_MAX_TITLE_CHARS || [...content].length > IMPORTANT_MEMORY_MAX_CONTENT_CHARS) {
          throw new ImportantMemoryValidationError('important_memory_field_too_long', 'Compacted memory exceeds max length', 400);
        }
        const sourceTopicKeys = [...new Set(sources.map((s) => s.topicKey).filter((k): k is string => Boolean(k)))];
        const requestedTopic = result.topicKey !== undefined
          ? normalizeImportantMemoryTopicKey(result.topicKey)
          : (sourceTopicKeys.length === 1 ? sourceTopicKeys[0]! : null);
        const topicKey = requestedTopic && !activeTopicKeys.has(requestedTopic) ? requestedTopic : null;
        if (topicKey) activeTopicKeys.add(topicKey);

        // Inherit shared expiresAt (already verified identical across sources).
        const inheritedExpiry = sources[0]?.expiresAt ?? null;
        const effectiveExpiry = result.expiresAt !== undefined ? result.expiresAt : inheritedExpiry;

        const category = normalizeImportantMemoryCategory(result.category ?? sources[0]?.category ?? 'other');
        let tier = result.tier === IMPORTANT_MEMORY_TIERS.ALWAYS || result.tier === IMPORTANT_MEMORY_TIERS.ON_DEMAND
          ? result.tier
          : pickCompactedTier(sources);
        if (effectiveExpiry !== null && effectiveExpiry <= now && tier === IMPORTANT_MEMORY_TIERS.ALWAYS) {
          tier = IMPORTANT_MEMORY_TIERS.ON_DEMAND;
        }
        const authority = pickCompactedAuthority(sources);
        const distinctSourceDocIds = [...new Set(sources.map((s) => s.sourceDocId).filter((d): d is string => Boolean(d)))];
        const sourceDocId = distinctSourceDocIds.length === 1 ? distinctSourceDocIds[0]! : null;
        const sourceDocRef = sourceDocId ? sources.find((s) => s.sourceDocId === sourceDocId) : undefined;
        const hitCount = sources.reduce((sum, s) => sum + s.hitCount, 0);
        const lastHitAt = sources.reduce<number | null>((max, s) => {
          if (s.lastHitAt === null) return max;
          return max === null ? s.lastHitAt : Math.max(max, s.lastHitAt);
        }, null);

        const inserted = await tx.queryOne<RawMemoryRow>(
          `INSERT INTO important_memories (
             id, user_id, scope_type, scope_id, title, content, category, topic_key,
             tier, status, locked, authority, expires_at,
             source_doc_id, source_doc_version, source_doc_sha256,
             superseded_by_id, conflict_group_id, legacy_source_id,
             hit_count, last_hit_at, created_at, updated_at, trashed_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7, $8,
             $9, 'active', FALSE, $10, $11,
             $12, $13, $14,
             NULL, NULL, NULL,
             $15, $16, $17, $17, NULL
           ) RETURNING *`,
          [
            newId,
            input.userId,
            scopeType,
            scopeId,
            title,
            content,
            category,
            topicKey,
            tier,
            authority,
            effectiveExpiry,
            sourceDocId,
            sourceDocRef?.sourceDocVersion ?? null,
            sourceDocRef?.sourceDocSha256 ?? null,
            hitCount,
            lastHitAt,
            now,
          ],
        );
        if (inserted) {
          const mapped = mapMemoryRow(inserted);
          createdMemories.push(mapped);
          afterIds.push(mapped.id);
          afterSnapshots.push({
            id: mapped.id,
            scopeType: mapped.scopeType,
            scopeId: mapped.scopeId,
            status: mapped.status,
            tier: mapped.tier,
            locked: mapped.locked,
            conflictGroupId: mapped.conflictGroupId,
            updatedAt: mapped.updatedAt,
            fingerprint: buildMemoryRowFingerprint(mapped),
          });
        }
      }

      // Enforce effective Always Important Memory budget cap (with independent floor)
      // post-compaction: auto-demote oldest, lowest-hit, unlocked `always` rows ONLY
      // (never `locked === true` rows, and never below the guaranteed floor!).
      const updatedActiveRaw = await tx.query<RawMemoryRow>(
        `SELECT * FROM important_memories
          WHERE user_id = $1 AND scope_type = $2 AND scope_id = $3 AND status = 'active'`,
        [input.userId, scopeType, scopeId],
      );
      let updatedActive = updatedActiveRaw.map(mapMemoryRow);
      const ancestorIds = await resolveEffectiveOrgUnitAncestorIds(tx, input.userId, scopeType, scopeId);
      const serverIdentityTokens = await computeEffectiveIdentityTokens(
        tx,
        input.userId,
        scopeType,
        scopeId,
        ancestorIds,
        input.sharedSession === true,
      );
      const effectiveIdentityTokens = hasExplicitIdentityTokens ? Math.max(serverIdentityTokens, callerIdentityTokens) : serverIdentityTokens;
      const { poolAlwaysTokens, effectiveAlwaysIds } = await computeEffectivePoolAlwaysBudget(
        tx,
        input.userId,
        scopeType,
        scopeId,
        ancestorIds,
        input.sharedSession === true,
        now,
      );
      const alwaysBudgetCap = computeEffectiveAlwaysBudget(effectiveIdentityTokens);
      let remainingPoolAlways = poolAlwaysTokens;
      if (remainingPoolAlways > alwaysBudgetCap) {
        const candidates = updatedActive
          .filter((r) => !r.locked && effectiveAlwaysIds.has(r.id))
          .sort((a, b) => (a.hitCount - b.hitCount) || ((a.lastHitAt ?? a.updatedAt) - (b.lastHitAt ?? b.updatedAt)) || (a.updatedAt - b.updatedAt));
        for (const cand of candidates) {
          if (remainingPoolAlways <= alwaysBudgetCap) break;
          const demoted = await tx.queryOne<RawMemoryRow>(
            `UPDATE important_memories
                SET tier = 'on_demand', updated_at = $3
              WHERE user_id = $1 AND id = $2
              RETURNING *`,
            [input.userId, cand.id, now],
          );
          if (!demoted) continue;
          const postRow = mapMemoryRow(demoted);
          demotedIds.push(cand.id);
          remainingPoolAlways -= estimateImportantMemoryItemTokens(cand);
          if (afterIds.includes(cand.id)) {
            // Update snapshot for a newly created row that was immediately demoted to fit cap.
            const snapIdx = afterSnapshots.findIndex((s) => s.id === cand.id);
            if (snapIdx >= 0) {
              afterSnapshots[snapIdx] = {
                id: postRow.id,
                scopeType: postRow.scopeType,
                scopeId: postRow.scopeId,
                status: postRow.status,
                tier: postRow.tier,
                locked: postRow.locked,
                conflictGroupId: postRow.conflictGroupId,
                updatedAt: postRow.updatedAt,
                fingerprint: buildMemoryRowFingerprint(postRow),
              };
            }
            const memIdx = createdMemories.findIndex((m) => m.id === cand.id);
            if (memIdx >= 0) createdMemories[memIdx] = postRow;
          } else {
            recordBefore(cand, {
              postStatus: postRow.status,
              postSupersededById: postRow.supersededById,
              postConflictGroupId: postRow.conflictGroupId,
              postTopicKey: postRow.topicKey,
              postTier: postRow.tier,
              postUpdatedAt: postRow.updatedAt,
              postFingerprint: buildMemoryRowFingerprint(postRow),
            });
          }
          updatedActive = updatedActive.map((r) => (r.id === cand.id ? postRow : r));
        }
      }

      const counts = computeCompactionActionCounts(actions, demotedIds.length);
      const semanticPreserving = isSemanticPreservingCompaction(actions, demotedIds.length);
      const tokensAfter = computeTotalTokens(updatedActive);
      const newRevision = currentRevision + 1;
      const runId = `run_${randomUUID()}`;
      const summaryText = (input.summary?.trim() ?? '').slice(0, 500);

      const insertedRun = await tx.queryOne<RawRunRow>(
        `INSERT INTO memory_compaction_runs (
           id, user_id, scope_type, scope_id, base_revision, new_revision, trigger, status,
           before_ids, after_ids, superseded_pairs, conflict_groups,
           before_snapshots, after_snapshots, demoted_ids, counts,
           summary, tokens_before, tokens_after, created_at, reverted_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, 'applied',
           $8::jsonb, $9::jsonb, $10::jsonb, $11::jsonb,
           $12::jsonb, $13::jsonb, $14::jsonb, $15::jsonb,
           $16, $17, $18, $19, NULL
         ) RETURNING *`,
        [
          runId,
          input.userId,
          scopeType,
          scopeId,
          currentRevision,
          newRevision,
          trigger,
          JSON.stringify([...beforeMap.keys()]),
          JSON.stringify(afterIds),
          JSON.stringify(supersededPairs),
          JSON.stringify(conflictGroups),
          JSON.stringify([...beforeMap.values()]),
          JSON.stringify(afterSnapshots),
          JSON.stringify(demotedIds),
          JSON.stringify(counts),
          summaryText,
          tokensBefore,
          tokensAfter,
          now,
        ],
      );

      await tx.execute(
        `UPDATE important_memory_scopes
            SET revision = $4,
                dirty_count = 0,
                last_compacted_at = $5,
                lease_owner = NULL,
                lease_expires_at = NULL,
                updated_at = $5
          WHERE user_id = $1 AND scope_type = $2 AND scope_id = $3`,
        [input.userId, scopeType, scopeId, newRevision, now],
      );

      return {
        ok: true,
        newRevision,
        run: insertedRun ? mapRunRow(insertedRun) : undefined,
        semanticPreserving,
        archivedIds,
        createdMemories,
        demotedIds,
        flaggedConflictGroups: conflictGroups,
      };
    });
  } catch (err) {
    if (isPgLockBusyError(err)) {
      await releaseCompactionLease(db, {
        userId: input.userId,
        scopeType,
        scopeId,
        leaseOwner,
        sharedSession: input.sharedSession,
      }).catch(() => {});
      return {
        ok: false,
        conflict: 'revision_mismatch' as const,
        errorCode: 'lock_busy',
        message: 'Concurrent memory write in progress; retry compaction',
      };
    }
    throw err;
  }
}

// ── Safe Single-Transaction 1-Click Rollback (rows-first lock order) ─────────

export async function revertCompactionRun(
  db: Database,
  input: {
    userId: string;
    runId: string;
    expectedScopeType?: unknown;
    expectedScopeId?: unknown;
    sharedSession?: boolean;
    now?: number;
  },
): Promise<RevertCompactionResponse> {
  const runId = input.runId.trim();
  if (!runId) {
    throw new ImportantMemoryValidationError('important_memory_invalid_request', 'runId required', 400);
  }
  const now = input.now ?? Date.now();

  return db.transaction(async (tx) => {
    const runRow = await tx.queryOne<RawRunRow>(
      `SELECT * FROM memory_compaction_runs WHERE user_id = $1 AND id = $2 FOR UPDATE`,
      [input.userId, runId],
    );
    if (!runRow) {
      throw new ImportantMemoryValidationError('compaction_run_not_found', 'Compaction run not found', 404);
    }
    const scopeType = runRow.scope_type as ImportantMemoryScopeType;
    const scopeId = runRow.scope_id ?? '';
    if (input.sharedSession && scopeType === 'user') {
      throw new ImportantMemoryValidationError('important_memory_forbidden', 'Shared sessions cannot revert user-private compaction', 403);
    }
    if (input.expectedScopeType !== undefined && input.expectedScopeType !== '') {
      const expected = assertScope(input.expectedScopeType, input.expectedScopeId, input.sharedSession === true);
      if (expected.scopeType !== scopeType || expected.scopeId !== scopeId) {
        throw new ImportantMemoryValidationError('compaction_scope_mismatch', 'Compaction run does not belong to active scope', 409);
      }
    }
    if (runRow.status !== IMPORTANT_MEMORY_COMPACTION_RUN_STATUSES.APPLIED) {
      throw new ImportantMemoryValidationError('compaction_run_already_reverted', 'Compaction run has already been reverted', 409);
    }

    const beforeIds = parseJsonArray<string>(runRow.before_ids);
    const afterIds = parseJsonArray<string>(runRow.after_ids);
    const beforeSnapshots = parseJsonArray<CompactionBeforeSnapshot>(runRow.before_snapshots);
    const afterSnapshots = parseJsonArray<CompactionAfterSnapshot>(runRow.after_snapshots);
    const beforeSnapById = new Map(beforeSnapshots.map((s) => [s.id, s]));
    const afterSnapById = new Map(afterSnapshots.map((s) => [s.id, s]));

    // Lock ALL affected memory rows FIRST in sorted ID order (matches updateImportantMemory lock order!).
    const allIds = [...new Set([...beforeIds, ...afterIds])].sort();
    const lockedRowsRaw = allIds.length > 0
      ? await tx.query<RawMemoryRow>(
          `SELECT * FROM important_memories
            WHERE user_id = $1 AND id = ANY($2::text[])
            ORDER BY id ASC
            FOR UPDATE`,
          [input.userId, allIds],
        )
      : [];
    const currentById = new Map(lockedRowsRaw.map((r) => [r.id, mapMemoryRow(r)]));

    // Safety gate: atomically refuse revert if ANY created or superseded/flagged/demoted row
    // was subsequently edited, locked, moved, trashed, or had its conflict manually resolved.
    const conflictingIds: string[] = [];
    for (const id of afterIds) {
      const cur = currentById.get(id);
      const snap = afterSnapById.get(id);
      if (!cur || cur.status !== 'active' || cur.scopeType !== scopeType || cur.scopeId !== scopeId) {
        conflictingIds.push(id);
        continue;
      }
      if (snap) {
        const curFp = buildMemoryRowFingerprint(cur);
        if (curFp !== snap.fingerprint || cur.updatedAt !== snap.updatedAt || cur.locked !== snap.locked) {
          conflictingIds.push(id);
        }
      }
    }
    for (const id of beforeIds) {
      const cur = currentById.get(id);
      const snap = beforeSnapById.get(id);
      if (!cur || !snap) {
        conflictingIds.push(id);
        continue;
      }
      if (cur.scopeType !== snap.scopeType || cur.scopeId !== snap.scopeId) {
        conflictingIds.push(id);
        continue;
      }
      if (snap.postFingerprint) {
        if (buildMemoryRowFingerprint(cur) !== snap.postFingerprint || (snap.postUpdatedAt !== undefined && cur.updatedAt !== snap.postUpdatedAt)) {
          conflictingIds.push(id);
        }
      }
    }

    if (conflictingIds.length > 0) {
      return {
        ok: false,
        conflict: 'revert_conflict' as const,
        errorCode: 'compaction_revert_conflict',
        message: 'Subsequent edits, locks, scope moves, or conflict resolutions block safe rollback',
        conflictingIds: [...new Set(conflictingIds)].sort(),
      };
    }

    // 1. Archive ONLY rows created solely by this compaction run.
    const archivedIds: string[] = [];
    for (const id of afterIds) {
      const updated = await tx.queryOne<{ id: string }>(
        `UPDATE important_memories
            SET status = 'archived', updated_at = $3
          WHERE user_id = $1 AND id = $2 AND status = 'active'
          RETURNING id`,
        [input.userId, id, now],
      );
      if (updated) archivedIds.push(updated.id);
    }

    // Track remaining active topic keys (including post-run inserts) so restoring never collides.
    const remainingTopicsRaw = await tx.query<{ id: string; topic_key: string | null }>(
      `SELECT id, topic_key FROM important_memories
        WHERE user_id = $1 AND scope_type = $2 AND scope_id = $3
          AND status = 'active' AND topic_key IS NOT NULL`,
      [input.userId, scopeType, scopeId],
    );
    const topicOwnerByKey = new Map<string, string>();
    for (const r of remainingTopicsRaw) {
      if (r.topic_key) topicOwnerByKey.set(r.topic_key, r.id);
    }

    // 2. Restore ONLY IDs recorded in `before_ids` using their pre-run snapshot (including tier!).
    const restoredIds: string[] = [];
    const clearedTopicCollisionIds: string[] = [];
    for (const id of beforeIds) {
      const snap = beforeSnapById.get(id)!;
      let topicKey = snap.topicKey ?? null;
      const existingOwner = topicKey ? topicOwnerByKey.get(topicKey) : undefined;
      if (topicKey && existingOwner && existingOwner !== id) {
        topicKey = null;
        clearedTopicCollisionIds.push(id);
      }
      if (topicKey) topicOwnerByKey.set(topicKey, id);

      const restored = await tx.queryOne<{ id: string }>(
        `UPDATE important_memories
            SET status = $3,
                superseded_by_id = $4,
                conflict_group_id = $5,
                tier = $6,
                topic_key = CASE WHEN $7::boolean THEN NULL ELSE topic_key END,
                updated_at = $8
          WHERE user_id = $1 AND id = $2
          RETURNING id`,
        [
          input.userId,
          id,
          snap.status ?? IMPORTANT_MEMORY_STATUSES.ACTIVE,
          snap.supersededById ?? null,
          snap.conflictGroupId ?? null,
          snap.tier ?? IMPORTANT_MEMORY_TIERS.ON_DEMAND,
          Boolean(snap.topicKey && topicKey === null),
          now,
        ],
      );
      if (restored) restoredIds.push(restored.id);
    }

    const updatedRun = await tx.queryOne<RawRunRow>(
      `UPDATE memory_compaction_runs
          SET status = 'reverted', reverted_at = $3
        WHERE user_id = $1 AND id = $2
        RETURNING *`,
      [input.userId, runId, now],
    );

    const revRow = await tx.queryOne<{ revision: number | string }>(
      `INSERT INTO important_memory_scopes (user_id, scope_type, scope_id, revision, dirty_count, updated_at)
       VALUES ($1, $2, $3, 1, 0, $4)
       ON CONFLICT (user_id, scope_type, scope_id) DO UPDATE SET
         revision = important_memory_scopes.revision + 1,
         lease_owner = NULL,
         lease_expires_at = NULL,
         updated_at = GREATEST(important_memory_scopes.updated_at, $4)
       RETURNING revision`,
      [input.userId, scopeType, scopeId, now],
    );

    return {
      ok: true,
      run: updatedRun ? mapRunRow(updatedRun) : undefined,
      restoredIds,
      archivedIds,
      clearedTopicCollisionIds,
      newRevision: Number(revRow?.revision ?? 1),
    };
  });
}

// ── List Compaction Runs ─────────────────────────────────────────────────────

export async function listCompactionRuns(
  db: Database,
  input: {
    userId: string;
    scopeType?: unknown;
    scopeId?: unknown;
    limit?: number;
    sharedSession?: boolean;
  },
): Promise<{ runs: CompactionRunRecord[] }> {
  const limit = Math.max(
    1,
    Math.min(
      Math.trunc(input.limit ?? IMPORTANT_MEMORY_COMPACTION_DEFAULT_RUNS_LIMIT),
      IMPORTANT_MEMORY_COMPACTION_MAX_RUNS_LIMIT,
    ),
  );
  const clauses: string[] = ['user_id = $1'];
  const params: unknown[] = [input.userId];
  if (input.sharedSession) {
    clauses.push(`scope_type <> 'user'`);
  }
  if (input.scopeType !== undefined && input.scopeType !== '') {
    const { scopeType, scopeId } = assertScope(input.scopeType, input.scopeId, input.sharedSession === true);
    params.push(scopeType, scopeId);
    clauses.push(`scope_type = $${params.length - 1} AND scope_id = $${params.length}`);
  }
  params.push(limit);
  const rows = await db.query<RawRunRow>(
    `SELECT * FROM memory_compaction_runs
      WHERE ${clauses.join(' AND ')}
      ORDER BY created_at DESC, id DESC
      LIMIT $${params.length}`,
    params,
  );
  return { runs: rows.map(mapRunRow) };
}

export async function getCompactionRunDetail(
  db: Database,
  input: {
    userId: string;
    runId: string;
    sharedSession?: boolean;
  },
): Promise<CompactionRunDetailResponse | null> {
  const runId = input.runId.trim();
  if (!runId) return null;
  const row = await db.queryOne<RawRunRow>(
    `SELECT * FROM memory_compaction_runs WHERE user_id = $1 AND id = $2`,
    [input.userId, runId],
  );
  if (!row) return null;
  if (input.sharedSession && row.scope_type === 'user') {
    throw new ImportantMemoryValidationError('important_memory_forbidden', 'Shared sessions cannot inspect user-private compaction runs', 403);
  }
  return {
    run: mapRunRow(row),
    beforeSnapshots: parseJsonArray<CompactionBeforeSnapshot>(row.before_snapshots),
    afterSnapshots: parseJsonArray<CompactionAfterSnapshot>(row.after_snapshots),
  };
}

// ── Complete Conflict Groups Listing & Stale-Safe Resolution ────────────────

export async function listConflictGroups(
  db: Database,
  input: {
    userId: string;
    scopeType?: unknown;
    scopeId?: unknown;
    sharedSession?: boolean;
  },
): Promise<{ groups: ConflictGroupSummary[] }> {
  const clauses: string[] = [`user_id = $1`, `status = 'active'`, `conflict_group_id IS NOT NULL`];
  const params: unknown[] = [input.userId];
  if (input.sharedSession) {
    clauses.push(`scope_type <> 'user'`);
  }
  if (input.scopeType !== undefined && input.scopeType !== '') {
    const { scopeType, scopeId } = assertScope(input.scopeType, input.scopeId, input.sharedSession === true);
    params.push(scopeType, scopeId);
    clauses.push(`scope_type = $${params.length - 1} AND scope_id = $${params.length}`);
  }
  const rows = await db.query<RawMemoryRow>(
    `SELECT * FROM important_memories
      WHERE ${clauses.join(' AND ')}
      ORDER BY updated_at DESC, created_at DESC, id DESC`,
    params,
  );
  const byGroup = new Map<string, ConflictGroupSummary>();
  for (const row of rows) {
    const mem = mapMemoryRow(row);
    const gid = mem.conflictGroupId?.trim();
    if (!gid) continue;
    const existing = byGroup.get(gid);
    if (existing) {
      existing.members.push(mem);
    } else {
      byGroup.set(gid, {
        groupId: gid,
        scopeType: mem.scopeType,
        scopeId: mem.scopeId,
        members: [mem],
      });
    }
  }
  return { groups: [...byGroup.values()].filter((g) => g.members.length >= 2) };
}

export async function resolveConflictGroup(
  db: Database,
  input: ResolveConflictRequest & { userId: string; groupId: string; now?: number },
): Promise<ResolveConflictResponse> {
  const groupId = input.groupId.trim();
  if (!groupId) {
    throw new ImportantMemoryValidationError('important_memory_invalid_request', 'groupId required', 400);
  }
  if (!isConflictResolutionKind(input.resolution)) {
    throw new ImportantMemoryValidationError('important_memory_invalid_request', 'resolution must be keep_one or merge', 400);
  }
  const now = input.now ?? Date.now();

  return db.transaction(async (tx) => {
    // Lock rows in sorted ID order first (matches updateImportantMemory lock order!).
    const rawMembers = await tx.query<RawMemoryRow>(
      `SELECT * FROM important_memories
        WHERE user_id = $1 AND conflict_group_id = $2 AND status = 'active'
        ORDER BY id ASC
        FOR UPDATE`,
      [input.userId, groupId],
    );
    if (rawMembers.length === 0) {
      throw new ImportantMemoryValidationError('conflict_group_not_found', 'No active conflict entries found for group', 404);
    }
    const members = rawMembers.map(mapMemoryRow);
    const scopeType = members[0]!.scopeType;
    const scopeId = members[0]!.scopeId;
    if (input.sharedSession && scopeType === 'user') {
      throw new ImportantMemoryValidationError('important_memory_forbidden', 'Shared sessions cannot resolve user-private conflicts', 403);
    }

    // Verify expectedMembers so stale partial views never silently archive unseen members.
    if (Array.isArray(input.expectedMembers) && input.expectedMembers.length > 0) {
      const expectedMap = new Map(input.expectedMembers.map((e) => [e.id, e.updatedAt]));
      if (expectedMap.size !== members.length || members.some((m) => expectedMap.get(m.id) !== m.updatedAt)) {
        throw new ImportantMemoryValidationError(
          'conflict_members_changed',
          'Conflict group changed since it was loaded; refresh and try again',
          409,
        );
      }
    }

    const archivedIds: string[] = [];
    let keptMemory: ImportantMemoryRecord | undefined;

    if (input.resolution === IMPORTANT_MEMORY_CONFLICT_RESOLUTIONS.KEEP_ONE) {
      const keepId = input.keepId?.trim() ?? '';
      const target = members.find((m) => m.id === keepId);
      if (!target) {
        throw new ImportantMemoryValidationError('important_memory_invalid_request', 'keepId must belong to the conflict group', 400);
      }
      const updatedKeeper = await tx.queryOne<RawMemoryRow>(
        `UPDATE important_memories
            SET conflict_group_id = NULL, updated_at = $3
          WHERE user_id = $1 AND id = $2
          RETURNING *`,
        [input.userId, target.id, now],
      );
      if (updatedKeeper) keptMemory = mapMemoryRow(updatedKeeper);
      for (const m of members) {
        if (m.id === target.id) continue;
        archivedIds.push(m.id);
        await tx.execute(
          `UPDATE important_memories
              SET status = 'superseded',
                  superseded_by_id = $3,
                  conflict_group_id = NULL,
                  updated_at = $4
            WHERE user_id = $1 AND id = $2`,
          [input.userId, m.id, target.id, now],
        );
      }
    } else {
      const title = input.merged?.title?.trim() ?? '';
      const content = input.merged?.content?.trim() ?? '';
      if (!title || !content) {
        throw new ImportantMemoryValidationError('important_memory_invalid_request', 'merged title and content required', 400);
      }
      if ([...title].length > IMPORTANT_MEMORY_MAX_TITLE_CHARS) {
        throw new ImportantMemoryValidationError(
          'important_memory_field_too_long',
          `title exceeds ${IMPORTANT_MEMORY_MAX_TITLE_CHARS} characters`,
          400,
        );
      }
      if ([...content].length > IMPORTANT_MEMORY_MAX_CONTENT_CHARS) {
        throw new ImportantMemoryValidationError(
          'important_memory_field_too_long',
          `content exceeds ${IMPORTANT_MEMORY_MAX_CONTENT_CHARS} characters`,
          400,
        );
      }
      const newId = `mem_${randomUUID()}`;
      for (const m of members) {
        archivedIds.push(m.id);
        await tx.execute(
          `UPDATE important_memories
              SET status = 'superseded',
                  superseded_by_id = $3,
                  conflict_group_id = NULL,
                  updated_at = $4
            WHERE user_id = $1 AND id = $2`,
          [input.userId, m.id, newId, now],
        );
      }
      const anyLocked = members.some((m) => m.locked);
      const authority: ImportantMemoryAuthority = anyLocked ? 'user_locked' : 'user_explicit';
      const uniqueExpiries = new Set(members.map((m) => m.expiresAt ?? null));
      const inheritedExpiry = input.merged?.expiresAt !== undefined
        ? input.merged.expiresAt
        : (uniqueExpiries.size === 1 ? ([...uniqueExpiries][0] ?? null) : null);
      let tier = input.merged?.tier === 'always' || input.merged?.tier === 'on_demand'
        ? input.merged.tier
        : pickCompactedTier(members);
      if (inheritedExpiry !== null && inheritedExpiry <= now && tier === 'always') {
        tier = 'on_demand';
      }
      const category = normalizeImportantMemoryCategory(input.merged?.category ?? members[0]?.category ?? 'other');
      const requestedTopic = input.merged?.topicKey !== undefined
        ? normalizeImportantMemoryTopicKey(input.merged.topicKey)
        : (members.find((m) => m.topicKey)?.topicKey ?? null);
      let topicKey = requestedTopic;
      if (topicKey) {
        const collision = await tx.queryOne<{ id: string }>(
          `SELECT id FROM important_memories
            WHERE user_id = $1 AND scope_type = $2 AND scope_id = $3
              AND status = 'active' AND topic_key = $4
            LIMIT 1`,
          [input.userId, scopeType, scopeId, topicKey],
        );
        if (collision) topicKey = null;
      }
      const hitCount = members.reduce((sum, m) => sum + m.hitCount, 0);
      const lastHitAt = members.reduce<number | null>((max, m) => {
        if (m.lastHitAt === null) return max;
        return max === null ? m.lastHitAt : Math.max(max, m.lastHitAt);
      }, null);

      const inserted = await tx.queryOne<RawMemoryRow>(
        `INSERT INTO important_memories (
           id, user_id, scope_type, scope_id, title, content, category, topic_key,
           tier, status, locked, authority, expires_at,
           source_doc_id, source_doc_version, source_doc_sha256,
           superseded_by_id, conflict_group_id, legacy_source_id,
           hit_count, last_hit_at, created_at, updated_at, trashed_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8,
           $9, 'active', $10, $11, $12,
           NULL, NULL, NULL,
           NULL, NULL, NULL,
           $13, $14, $15, $15, NULL
         ) RETURNING *`,
        [
          newId,
          input.userId,
          scopeType,
          scopeId,
          title,
          content,
          category,
          topicKey,
          tier,
          anyLocked,
          authority,
          inheritedExpiry,
          hitCount,
          lastHitAt,
          now,
        ],
      );
      if (inserted) keptMemory = mapMemoryRow(inserted);
    }

    const revRow = await tx.queryOne<{ revision: number | string }>(
      `INSERT INTO important_memory_scopes (user_id, scope_type, scope_id, revision, dirty_count, updated_at)
       VALUES ($1, $2, $3, 1, 0, $4)
       ON CONFLICT (user_id, scope_type, scope_id) DO UPDATE SET
         revision = important_memory_scopes.revision + 1,
         updated_at = GREATEST(important_memory_scopes.updated_at, $4)
       RETURNING revision`,
      [input.userId, scopeType, scopeId, now],
    );

    return {
      ok: true,
      groupId,
      keptMemory,
      archivedIds,
      newRevision: Number(revRow?.revision ?? 1),
    };
  });
}
