/**
 * Shared server-side effective-budget computation for Important Memory compaction.
 *
 * Resolves the real org-unit binding + recursive ancestor chain, computes
 * inherited `session_identity_profiles` + `org_units.identity_content` tokens,
 * and applies the exact same `filterEffectiveInheritedMemories` topic-override
 * precedence (including `on_demand` entries shadowing broader `always` rows)
 * used by runtime prompt injection.
 */

import type { Database } from './client.js';
import {
  IMPORTANT_MEMORY_CATEGORIES,
  estimateImportantMemoryItemTokens,
  estimateMemoryTokens,
  filterEffectiveInheritedMemories,
  type ImportantMemoryAuthority,
  type ImportantMemoryRecord,
  type ImportantMemoryScopeType,
  type ImportantMemoryStatus,
  type ImportantMemoryTier,
} from '../../../shared/important-memory.js';

interface BudgetRawMemoryRow {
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
  source_doc_version: number | string | null;
  source_doc_sha256: string | null;
  superseded_by_id: string | null;
  conflict_group_id: string | null;
  legacy_source_id: string | null;
  hit_count: number | string;
  last_hit_at: number | string | null;
  created_at: number | string;
  updated_at: number | string;
  trashed_at: number | string | null;
}

function toNum(v: number | string | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function toRecord(row: BudgetRawMemoryRow): ImportantMemoryRecord {
  const category = (IMPORTANT_MEMORY_CATEGORIES as readonly string[]).includes(row.category)
    ? row.category
    : 'other';
  return {
    id: row.id,
    userId: row.user_id,
    scopeType: row.scope_type as ImportantMemoryScopeType,
    scopeId: row.scope_id ?? '',
    title: row.title ?? '',
    content: row.content ?? '',
    category,
    topicKey: row.topic_key ?? null,
    tier: row.tier as ImportantMemoryTier,
    status: row.status as ImportantMemoryStatus,
    locked: Boolean(row.locked),
    authority: row.authority as ImportantMemoryAuthority,
    expiresAt: toNum(row.expires_at),
    sourceDocId: row.source_doc_id ?? null,
    sourceDocVersion: toNum(row.source_doc_version),
    sourceDocSha256: row.source_doc_sha256 ?? null,
    supersededById: row.superseded_by_id ?? null,
    conflictGroupId: row.conflict_group_id ?? null,
    legacySourceId: row.legacy_source_id ?? null,
    hitCount: toNum(row.hit_count) ?? 0,
    lastHitAt: toNum(row.last_hit_at),
    createdAt: toNum(row.created_at) ?? 0,
    updatedAt: toNum(row.updated_at) ?? 0,
    trashedAt: toNum(row.trashed_at),
  };
}

/**
 * Returns org-unit ancestor IDs ordered root -> leaf (matching
 * `resolveOrgUnitAncestorChain` and `scopeSpecificityRank`).
 */
export async function resolveEffectiveOrgUnitAncestorIds(
  tx: Database,
  userId: string,
  scopeType: ImportantMemoryScopeType,
  scopeId: string,
): Promise<string[]> {
  if (scopeType === 'user') return [];
  const rows = scopeType === 'org_unit'
    ? await tx.query<{ id: string; depth: number }>(
        `WITH RECURSIVE ancestors AS (
           SELECT id, parent_id, 0 AS depth FROM org_units WHERE user_id = $1 AND id = $2
           UNION ALL
           SELECT u.id, u.parent_id, a.depth + 1 FROM org_units u
             INNER JOIN ancestors a ON u.id = a.parent_id
            WHERE u.user_id = $1
         )
         SELECT id, depth FROM ancestors ORDER BY depth DESC`,
        [userId, scopeId],
      )
    : await tx.query<{ id: string; depth: number }>(
        `WITH RECURSIVE ancestors AS (
           SELECT u.id, u.parent_id, 0 AS depth
             FROM org_unit_bindings b
             INNER JOIN org_units u ON u.user_id = b.user_id AND u.id = b.unit_id
            WHERE b.user_id = $1 AND b.target_type = 'project' AND b.target_key = $2
           UNION ALL
           SELECT u.id, u.parent_id, a.depth + 1 FROM org_units u
             INNER JOIN ancestors a ON u.id = a.parent_id
            WHERE u.user_id = $1
         )
         SELECT id, depth FROM ancestors ORDER BY depth DESC`,
        [userId, scopeId],
      );
  return rows.map((r) => r.id);
}

export async function computeEffectiveIdentityTokens(
  tx: Database,
  userId: string,
  scopeType: ImportantMemoryScopeType,
  scopeId: string,
  ancestorIds: readonly string[],
  sharedSession: boolean,
): Promise<number> {
  let total = 0;
  if (!sharedSession) {
    const userProf = await tx.queryOne<{ content: string | null }>(
      `SELECT content FROM session_identity_profiles
        WHERE user_id = $1 AND scope = 'user' AND scope_key = '' AND deleted_at IS NULL`,
      [userId],
    );
    if (userProf?.content?.trim()) total += estimateMemoryTokens(userProf.content);
  }
  if (ancestorIds.length > 0) {
    const units = await tx.query<{ identity_content: string | null }>(
      `SELECT identity_content FROM org_units
        WHERE user_id = $1 AND id = ANY($2::text[])`,
      [userId, [...ancestorIds]],
    );
    for (const u of units) {
      if (u.identity_content?.trim()) total += estimateMemoryTokens(u.identity_content);
    }
  }
  if (scopeType === 'project' && scopeId) {
    const projProf = await tx.queryOne<{ content: string | null }>(
      `SELECT content FROM session_identity_profiles
        WHERE user_id = $1 AND scope = 'project' AND scope_key = $2 AND deleted_at IS NULL`,
      [userId, scopeId],
    );
    if (projProf?.content?.trim()) total += estimateMemoryTokens(projProf.content);
  }
  return total;
}

/**
 * Load ALL active inherited rows (including `on_demand` rows so topic overrides
 * shadow broader `always` rows identically to runtime injection!) and return
 * the surviving `always` token sum plus the effective surviving `always` ID set.
 */
export async function computeEffectivePoolAlwaysBudget(
  tx: Database,
  userId: string,
  scopeType: ImportantMemoryScopeType,
  scopeId: string,
  ancestorIds: readonly string[],
  sharedSession: boolean,
  now: number,
): Promise<{ poolAlwaysTokens: number; effectiveAlwaysIds: Set<string> }> {
  const rows = await tx.query<BudgetRawMemoryRow>(
    `SELECT * FROM important_memories
      WHERE user_id = $1 AND status = 'active'
        AND ($2::boolean = FALSE OR scope_type <> 'user')
        AND (
          (scope_type = 'user' AND $2::boolean = FALSE)
          OR (scope_type = $3 AND scope_id = $4)
          OR (scope_type = 'org_unit' AND scope_id = ANY($5::text[]))
        )`,
    [userId, sharedSession, scopeType, scopeId, [...ancestorIds]],
  );
  const filtered = filterEffectiveInheritedMemories(rows.map(toRecord), {
    orgUnitAncestorIds: ancestorIds,
    projectKey: scopeType === 'project' ? scopeId : null,
    sharedSession,
    now,
  });
  let poolAlwaysTokens = 0;
  const effectiveAlwaysIds = new Set<string>();
  for (const cand of filtered.alwaysCandidates) {
    poolAlwaysTokens += estimateImportantMemoryItemTokens(cand.item);
    effectiveAlwaysIds.add(cand.item.id);
  }
  return { poolAlwaysTokens, effectiveAlwaysIds };
}
