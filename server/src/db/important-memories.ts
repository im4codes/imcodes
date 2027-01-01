/**
 * Postgres queries for cloud-authoritative 3-tier Important Memory (`important_memories`)
 * and per-scope revision / compaction lease metadata (`important_memory_scopes`).
 */

import { randomUUID } from 'node:crypto';
import type { Database } from './client.js';
import { resolveCloudDocAccess, resolveCloudDocsBatchAccess } from './cloud-docs.js';
import { getOrgUnitTreeSnapshot } from './org-units-queries.js';
import { resolveOrgUnitAncestorChain } from '../../../shared/org-units.js';
import {
  IMPORTANT_MEMORY_AUTHORITIES,
  IMPORTANT_MEMORY_DEFAULT_LIST_LIMIT,
  IMPORTANT_MEMORY_MAX_CATEGORY_CHARS,
  IMPORTANT_MEMORY_MAX_CONTENT_CHARS,
  IMPORTANT_MEMORY_MAX_IMPORT_BATCH,
  IMPORTANT_MEMORY_MAX_LEGACY_CONTENT_CHARS,
  IMPORTANT_MEMORY_MAX_LIST_LIMIT,
  IMPORTANT_MEMORY_MAX_SCOPE_ID_CHARS,
  IMPORTANT_MEMORY_MAX_TITLE_CHARS,
  IMPORTANT_MEMORY_SIMILARITY_LIMIT,
  IMPORTANT_MEMORY_SIMILARITY_THRESHOLD,
  IMPORTANT_MEMORY_SCOPE_TYPES,
  IMPORTANT_MEMORY_STATUSES,
  IMPORTANT_MEMORY_TIERS,
  computeLexicalSimilarity,
  isImportantMemoryAuthority,
  isImportantMemoryScopeType,
  isImportantMemoryStatus,
  isImportantMemoryTier,
  normalizeImportantMemoryCategory,
  normalizeImportantMemoryScopeId,
  normalizeImportantMemoryTopicKey,
  type ImportantMemoryAffectedScope,
  type ImportantMemoryAuthority,
  type ImportantMemoryImportRejectedItem,
  type ImportantMemoryImportResponse,
  type ImportantMemoryRecord,
  type ImportantMemoryScopeState,
  type ImportantMemoryScopeType,
  type ImportantMemorySimilarityHint,
  type ImportantMemoryStatus,
  type ImportantMemoryTier,
  type LegacyObservationImportItemDto,
} from '../../../shared/important-memory.js';

export class ImportantMemoryValidationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number = 400,
  ) {
    super(message);
    this.name = 'ImportantMemoryValidationError';
  }
}

interface RawImportantMemoryRow {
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

interface RawScopeStateRow {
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

function toNum(raw: number | string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function mapRow(row: RawImportantMemoryRow): ImportantMemoryRecord {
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

function mapScopeRow(row: RawScopeStateRow): ImportantMemoryScopeState {
  return {
    userId: row.user_id,
    scopeType: row.scope_type as ImportantMemoryScopeType,
    scopeId: row.scope_id ?? '',
    revision: Number(row.revision ?? 0),
    dirtyCount: Number(row.dirty_count ?? 0),
    lastCompactedAt: toNum(row.last_compacted_at),
    leaseOwner: row.lease_owner ?? null,
    leaseExpiresAt: toNum(row.lease_expires_at),
    updatedAt: Number(row.updated_at),
  };
}

function requireText(raw: unknown, field: string, maxChars: number): string {
  if (typeof raw !== 'string') {
    throw new ImportantMemoryValidationError('important_memory_invalid_field', `${field} must be a string`, 400);
  }
  const trimmed = raw.replace(/\0/gu, '').trim();
  if (!trimmed) {
    throw new ImportantMemoryValidationError('important_memory_invalid_field', `${field} is required`, 400);
  }
  const chars = [...trimmed];
  if (chars.length > maxChars) {
    throw new ImportantMemoryValidationError(
      'important_memory_field_too_long',
      `${field} exceeds ${maxChars} characters`,
      400,
    );
  }
  return trimmed;
}

function optionalText(raw: unknown, maxChars: number): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.replace(/\0/gu, '').trim();
  if (!trimmed) return null;
  const chars = [...trimmed];
  return chars.length <= maxChars ? trimmed : chars.slice(0, maxChars).join('');
}

function validateScope(
  rawScopeType: unknown,
  rawScopeId: unknown,
): { scopeType: ImportantMemoryScopeType; scopeId: string } {
  if (!isImportantMemoryScopeType(rawScopeType)) {
    throw new ImportantMemoryValidationError(
      'important_memory_invalid_scope',
      'scopeType must be user, org_unit, or project',
      400,
    );
  }
  const scopeId = normalizeImportantMemoryScopeId(
    rawScopeType,
    typeof rawScopeId === 'string' ? rawScopeId : null,
  );
  if (rawScopeType !== IMPORTANT_MEMORY_SCOPE_TYPES.USER && !scopeId) {
    throw new ImportantMemoryValidationError(
      'important_memory_invalid_scope',
      `scopeId is required for scopeType=${rawScopeType}`,
      400,
    );
  }
  if ([...scopeId].length > IMPORTANT_MEMORY_MAX_SCOPE_ID_CHARS) {
    throw new ImportantMemoryValidationError(
      'important_memory_invalid_scope',
      `scopeId exceeds ${IMPORTANT_MEMORY_MAX_SCOPE_ID_CHARS} characters`,
      400,
    );
  }
  return { scopeType: rawScopeType, scopeId };
}

function parseExpiresAt(raw: unknown): number | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.trunc(raw);
  if (typeof raw === 'string') {
    const asNum = Number(raw);
    if (Number.isFinite(asNum) && asNum > 0) return Math.trunc(asNum);
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  throw new ImportantMemoryValidationError('important_memory_invalid_field', 'expiresAt must be a valid timestamp or null', 400);
}

async function bumpScopeRevision(
  db: Pick<Database, 'queryOne'>,
  userId: string,
  scopeType: ImportantMemoryScopeType,
  scopeId: string,
  now: number,
  dirtyIncrement = 1,
): Promise<number> {
  const row = await db.queryOne<{ revision: number | string }>(
    `INSERT INTO important_memory_scopes (user_id, scope_type, scope_id, revision, dirty_count, updated_at)
     VALUES ($1, $2, $3, 1, $4, $5)
     ON CONFLICT (user_id, scope_type, scope_id) DO UPDATE SET
       revision = important_memory_scopes.revision + 1,
       dirty_count = important_memory_scopes.dirty_count + $4,
       updated_at = GREATEST(important_memory_scopes.updated_at, $5)
     RETURNING revision`,
    [userId, scopeType, scopeId, dirtyIncrement, now],
  );
  return Number(row?.revision ?? 1);
}

async function runExpiredDemotion(
  db: Pick<Database, 'execute'>,
  userId: string,
  now: number,
): Promise<void> {
  try {
    await db.execute(
      `UPDATE important_memories
          SET tier = 'on_demand', updated_at = GREATEST(updated_at, $2)
        WHERE user_id = $1
          AND status = 'active'
          AND tier = 'always'
          AND expires_at IS NOT NULL
          AND expires_at <= $2`,
      [userId, now],
    );
  } catch {
    // Non-fatal fallback; read-time mapping also treats expired always items as on_demand.
  }
}

/**
 * ACL-safe read-time comparison of `source_doc_id` against `cloud_docs`.
 * Reuses the canonical `resolveCloudDocsBatchAccess` check (owner, direct user
 * share, team share, folder-inherited share, revocation, active user status)
 * so existence/update status of an inaccessible Cloud Doc is never leaked.
 */
async function annotateSourceDocUpdates(
  db: Database,
  actorUserId: string,
  records: ImportantMemoryRecord[],
): Promise<void> {
  const docIds = [...new Set(records.map((r) => r.sourceDocId).filter((id): id is string => Boolean(id)))];
  if (docIds.length === 0) return;
  try {
    const allowedIds = await resolveCloudDocsBatchAccess(db, docIds, actorUserId);
    if (allowedIds.size === 0) return;
    const rows = await db.query<{
      id: string;
      doc_version: number | null;
      content_sha256: string | null;
    }>(
      `SELECT d.id, d.doc_version, d.content_sha256
         FROM cloud_docs d
        WHERE d.id = ANY($1::text[])`,
      [[...allowedIds]],
    );
    const byId = new Map(rows.map((r) => [r.id, r] as const));
    for (const rec of records) {
      if (!rec.sourceDocId) continue;
      const doc = byId.get(rec.sourceDocId);
      if (!doc) continue; // Inaccessible or missing -> do not leak.
      const versionChanged = rec.sourceDocVersion !== null
        && doc.doc_version !== null
        && doc.doc_version !== rec.sourceDocVersion;
      const hashChanged = Boolean(rec.sourceDocSha256)
        && Boolean(doc.content_sha256)
        && doc.content_sha256 !== rec.sourceDocSha256;
      if (versionChanged || hashChanged) {
        rec.sourceDocUpdated = true;
      }
    }
  } catch {
    // Cloud Docs schema may be absent in minimal unit tests; ignore gracefully.
  }
}

async function resolveAccessibleCloudDocSnapshot(
  db: Database,
  actorUserId: string,
  docId: string,
): Promise<{ version: number | null; sha256: string | null } | null> {
  try {
    const access = await resolveCloudDocAccess(db, docId, actorUserId);
    if (!access.allowed) return null;
    const row = await db.queryOne<{ doc_version: number | null; content_sha256: string | null }>(
      `SELECT doc_version, content_sha256 FROM cloud_docs WHERE id = $1 LIMIT 1`,
      [docId],
    );
    if (!row) return null;
    return { version: row.doc_version ?? null, sha256: row.content_sha256 ?? null };
  } catch {
    return null;
  }
}

function annotateOverriddenByLowerScope(
  records: ImportantMemoryRecord[],
  orgUnitAncestorIds: readonly string[],
  projectKey: string | null,
): void {
  const orgRank = new Map<string, number>();
  orgUnitAncestorIds.forEach((id, idx) => orgRank.set(id, 1 + idx));
  const rankOf = (rec: ImportantMemoryRecord): number => {
    if (rec.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.USER) return 0;
    if (rec.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT) return orgRank.get(rec.scopeId) ?? 1;
    if (rec.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.PROJECT) {
      return !projectKey || rec.scopeId === projectKey ? 10_000 : -1;
    }
    return -1;
  };
  const maxRankByTopic = new Map<string, number>();
  for (const rec of records) {
    if (rec.status !== IMPORTANT_MEMORY_STATUSES.ACTIVE || !rec.topicKey) continue;
    const rank = rankOf(rec);
    if (rank < 0) continue;
    const prev = maxRankByTopic.get(rec.topicKey);
    if (prev === undefined || rank > prev) {
      maxRankByTopic.set(rec.topicKey, rank);
    }
  }
  for (const rec of records) {
    if (rec.status !== IMPORTANT_MEMORY_STATUSES.ACTIVE || !rec.topicKey) continue;
    const maxRank = maxRankByTopic.get(rec.topicKey);
    if (maxRank !== undefined && rankOf(rec) >= 0 && maxRank > rankOf(rec)) {
      rec.overriddenByLowerScope = true;
    }
  }
}

export async function getImportantMemoryById(
  db: Pick<Database, 'queryOne'>,
  userId: string,
  id: string,
): Promise<ImportantMemoryRecord | null> {
  const row = await db.queryOne<RawImportantMemoryRow>(
    `SELECT * FROM important_memories WHERE user_id = $1 AND id = $2 LIMIT 1`,
    [userId, id],
  );
  return row ? mapRow(row) : null;
}

export async function getImportantMemoryScopeState(
  db: Pick<Database, 'queryOne'>,
  userId: string,
  scopeType: ImportantMemoryScopeType,
  scopeId: string,
): Promise<ImportantMemoryScopeState | null> {
  const normalizedId = normalizeImportantMemoryScopeId(scopeType, scopeId);
  const row = await db.queryOne<RawScopeStateRow>(
    `SELECT * FROM important_memory_scopes WHERE user_id = $1 AND scope_type = $2 AND scope_id = $3 LIMIT 1`,
    [userId, scopeType, normalizedId],
  );
  return row ? mapScopeRow(row) : null;
}

async function lockScopeTopic(
  tx: Pick<Database, 'queryOne'>,
  userId: string,
  scopeType: ImportantMemoryScopeType,
  scopeId: string,
  topicKey: string,
): Promise<void> {
  // Use JSON array encoding so the lock key is collision-free and valid UTF-8
  // (PostgreSQL rejects NUL bytes in text parameters).
  const lockKey = `imem_topic:${JSON.stringify([userId, scopeType, scopeId, topicKey])}`;
  await tx.queryOne('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockKey]);
}

async function bumpMultipleScopeRevisions(
  tx: Pick<Database, 'queryOne'>,
  userId: string,
  scopes: ReadonlyArray<{ scopeType: ImportantMemoryScopeType; scopeId: string }>,
  now: number,
  dirtyIncrement = 1,
): Promise<ImportantMemoryAffectedScope[]> {
  const unique = new Map<string, { scopeType: ImportantMemoryScopeType; scopeId: string }>();
  for (const s of scopes) {
    unique.set(`${s.scopeType}\0${s.scopeId}`, s);
  }
  const ordered = [...unique.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const out: ImportantMemoryAffectedScope[] = [];
  for (const [, scope] of ordered) {
    const revision = await bumpScopeRevision(tx, userId, scope.scopeType, scope.scopeId, now, dirtyIncrement);
    out.push({ scopeType: scope.scopeType, scopeId: scope.scopeId, revision });
  }
  return out;
}

async function resolveAuthoritativeOrgAncestorIds(
  db: Database,
  userId: string,
  leafOrgUnitId: string | null,
  fallbackIds: readonly string[],
): Promise<string[]> {
  if (!leafOrgUnitId && fallbackIds.length === 0) return [];
  try {
    const snap = await getOrgUnitTreeSnapshot(db, userId);
    if (!snap || snap.units.length === 0) {
      return leafOrgUnitId ? [leafOrgUnitId] : [];
    }
    if (leafOrgUnitId) {
      return resolveOrgUnitAncestorChain(snap.units, leafOrgUnitId).map((u) => u.id);
    }
    const validIds = new Set(snap.units.map((u) => u.id));
    return [...new Set(fallbackIds.map((id) => id.trim()).filter((id) => validIds.has(id)))];
  } catch {
    // Fail closed to the explicit leaf org unit so spoofed siblings can never leak.
    return leafOrgUnitId ? [leafOrgUnitId] : [];
  }
}

export interface ListImportantMemoriesInput {
  userId: string;
  actorUserId?: string;
  scopeType?: string;
  scopeId?: string;
  includeInherited?: boolean;
  orgUnitIds?: readonly string[];
  projectKey?: string | null;
  status?: string;
  tier?: string;
  category?: string;
  q?: string;
  sharedSession?: boolean;
  limit?: number;
  offset?: number;
  now?: number;
}

export async function listImportantMemories(
  db: Database,
  input: ListImportantMemoriesInput,
): Promise<{
  memories: ImportantMemoryRecord[];
  revisions: ImportantMemoryScopeState[];
  hasMore: boolean;
  nextOffset: number | null;
}> {
  const now = input.now ?? Date.now();
  const actorUserId = input.actorUserId ?? input.userId;
  await runExpiredDemotion(db, input.userId, now);

  const sharedSession = input.sharedSession === true;
  const includeInherited = input.includeInherited === true;
  const rawOrgUnitIds = (input.orgUnitIds ?? []).map((id) => id.trim()).filter(Boolean);
  const projectKey = input.projectKey?.trim() || null;
  const leafOrgUnitId = input.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT
    ? (input.scopeId?.trim() || rawOrgUnitIds[rawOrgUnitIds.length - 1] || null)
    : (rawOrgUnitIds[rawOrgUnitIds.length - 1] || null);
  const orgUnitIds = includeInherited
    ? await resolveAuthoritativeOrgAncestorIds(db, input.userId, leafOrgUnitId, rawOrgUnitIds)
    : rawOrgUnitIds;

  const statusFilter: ImportantMemoryStatus = isImportantMemoryStatus(input.status)
    ? input.status
    : IMPORTANT_MEMORY_STATUSES.ACTIVE;
  const limit = Math.max(
    1,
    Math.min(
      IMPORTANT_MEMORY_MAX_LIST_LIMIT,
      Math.trunc(input.limit ?? IMPORTANT_MEMORY_DEFAULT_LIST_LIMIT),
    ),
  );
  const offset = Math.max(0, Math.trunc(input.offset ?? 0));

  const conditions: string[] = ['user_id = $1', 'status = $2'];
  const params: unknown[] = [input.userId, statusFilter];
  const pushParam = (val: unknown): string => {
    params.push(val);
    return `$${params.length}`;
  };

  if (sharedSession) {
    conditions.push(`scope_type <> 'user'`);
  }

  if (isImportantMemoryTier(input.tier)) {
    conditions.push(`tier = ${pushParam(input.tier)}`);
  }

  if (input.category?.trim()) {
    conditions.push(`category = ${pushParam(normalizeImportantMemoryCategory(input.category))}`);
  }

  const q = input.q?.trim();
  if (q) {
    const like = pushParam(`%${q}%`);
    conditions.push(`(title ILIKE ${like} OR content ILIKE ${like} OR COALESCE(topic_key, '') ILIKE ${like})`);
  }

  if (input.scopeType && isImportantMemoryScopeType(input.scopeType)) {
    if (input.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.USER) {
      if (sharedSession) {
        return { memories: [], revisions: [], hasMore: false, nextOffset: null };
      }
      conditions.push(`scope_type = 'user'`);
    } else if (includeInherited) {
      const clauses: string[] = [];
      if (!sharedSession) {
        clauses.push(`scope_type = 'user'`);
      }
      if (orgUnitIds.length > 0) {
        clauses.push(`(scope_type = 'org_unit' AND scope_id = ANY(${pushParam(orgUnitIds)}::text[]))`);
      }
      if (input.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.PROJECT && (input.scopeId?.trim() || projectKey)) {
        const effProject = input.scopeId?.trim() || projectKey!;
        clauses.push(`(scope_type = 'project' AND scope_id = ${pushParam(effProject)})`);
      }
      if (clauses.length === 0) {
        return { memories: [], revisions: [], hasMore: false, nextOffset: null };
      }
      conditions.push(`(${clauses.join(' OR ')})`);
    } else {
      const cleanScopeId = input.scopeId?.trim() ?? '';
      conditions.push(`scope_type = ${pushParam(input.scopeType)}`);
      if (cleanScopeId) {
        conditions.push(`scope_id = ${pushParam(cleanScopeId)}`);
      }
    }
  } else if (includeInherited && (orgUnitIds.length > 0 || projectKey)) {
    const clauses: string[] = [];
    if (!sharedSession) clauses.push(`scope_type = 'user'`);
    if (orgUnitIds.length > 0) {
      clauses.push(`(scope_type = 'org_unit' AND scope_id = ANY(${pushParam(orgUnitIds)}::text[]))`);
    }
    if (projectKey) {
      clauses.push(`(scope_type = 'project' AND scope_id = ${pushParam(projectKey)})`);
    }
    conditions.push(`(${clauses.join(' OR ')})`);
  }

  const limitPlusOne = pushParam(limit + 1);
  const offsetParam = pushParam(offset);
  const rows = await db.query<RawImportantMemoryRow>(
    `SELECT * FROM important_memories
      WHERE ${conditions.join(' AND ')}
      ORDER BY locked DESC, updated_at DESC, id ASC
      LIMIT ${limitPlusOne} OFFSET ${offsetParam}`,
    params,
  );
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const memories = pageRows.map(mapRow);
  // Enforce expired always -> on_demand at read time too in case lazy UPDATE was skipped.
  for (const rec of memories) {
    if (
      rec.status === IMPORTANT_MEMORY_STATUSES.ACTIVE
      && rec.tier === IMPORTANT_MEMORY_TIERS.ALWAYS
      && rec.expiresAt !== null
      && rec.expiresAt <= now
    ) {
      rec.tier = IMPORTANT_MEMORY_TIERS.ON_DEMAND;
    }
  }

  annotateOverriddenByLowerScope(memories, orgUnitIds, projectKey ?? (input.scopeType === 'project' ? input.scopeId?.trim() || null : null));
  await annotateSourceDocUpdates(db, actorUserId, memories);

  const scopeRows = await db.query<RawScopeStateRow>(
    sharedSession
      ? `SELECT * FROM important_memory_scopes WHERE user_id = $1 AND scope_type <> 'user' ORDER BY updated_at DESC LIMIT 100`
      : `SELECT * FROM important_memory_scopes WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 100`,
    [input.userId],
  );
  return {
    memories,
    revisions: scopeRows.map(mapScopeRow),
    hasMore,
    nextOffset: hasMore ? offset + memories.length : null,
  };
}

export interface SaveImportantMemoryInput {
  userId: string;
  actorUserId?: string;
  scopeType: unknown;
  scopeId?: unknown;
  title: unknown;
  content: unknown;
  category?: unknown;
  topicKey?: unknown;
  tier?: unknown;
  locked?: unknown;
  authority?: unknown;
  expiresAt?: unknown;
  sourceDocId?: unknown;
  sourceDocVersion?: unknown;
  sourceDocSha256?: unknown;
  replacesIds?: unknown;
  replacesLegacySourceIds?: unknown;
  conflictGroupId?: unknown;
  legacySourceId?: unknown;
  sharedSession?: boolean;
  now?: number;
}

export async function saveImportantMemory(
  db: Database,
  input: SaveImportantMemoryInput,
): Promise<{
  memory: ImportantMemoryRecord;
  supersededIds: string[];
  similarExisting: ImportantMemorySimilarityHint[];
  revision: number;
  affectedScopes: ImportantMemoryAffectedScope[];
}> {
  const now = input.now ?? Date.now();
  const actorUserId = input.actorUserId ?? input.userId;
  const { scopeType, scopeId } = validateScope(input.scopeType, input.scopeId);
  if (input.sharedSession && scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.USER) {
    throw new ImportantMemoryValidationError(
      'important_memory_private_scope_forbidden',
      'Private user-scope memories cannot be written from a shared session',
      403,
    );
  }
  const title = requireText(input.title, 'title', IMPORTANT_MEMORY_MAX_TITLE_CHARS);
  const content = requireText(input.content, 'content', IMPORTANT_MEMORY_MAX_CONTENT_CHARS);
  const category = normalizeImportantMemoryCategory(input.category);
  const topicKey = normalizeImportantMemoryTopicKey(input.topicKey);
  const expiresAt = parseExpiresAt(input.expiresAt) ?? null;
  let tier: ImportantMemoryTier = IMPORTANT_MEMORY_TIERS.ALWAYS;
  if (input.tier !== undefined) {
    if (!isImportantMemoryTier(input.tier)) {
      throw new ImportantMemoryValidationError('important_memory_invalid_field', 'tier must be always or on_demand', 400);
    }
    tier = input.tier;
  }
  if (expiresAt !== null && expiresAt <= now && tier === IMPORTANT_MEMORY_TIERS.ALWAYS) {
    tier = IMPORTANT_MEMORY_TIERS.ON_DEMAND;
  }
  const locked = Boolean(input.locked);
  let authority: ImportantMemoryAuthority = locked
    ? IMPORTANT_MEMORY_AUTHORITIES.USER_LOCKED
    : IMPORTANT_MEMORY_AUTHORITIES.USER_EXPLICIT;
  if (input.authority !== undefined) {
    if (!isImportantMemoryAuthority(input.authority)) {
      throw new ImportantMemoryValidationError('important_memory_invalid_field', 'Invalid authority value', 400);
    }
    authority = locked ? IMPORTANT_MEMORY_AUTHORITIES.USER_LOCKED : input.authority;
  }
  const sourceDocId = optionalText(input.sourceDocId, IMPORTANT_MEMORY_MAX_SCOPE_ID_CHARS);
  let sourceDocVersion = typeof input.sourceDocVersion === 'number' && Number.isFinite(input.sourceDocVersion)
    ? Math.trunc(input.sourceDocVersion)
    : null;
  let sourceDocSha256 = optionalText(input.sourceDocSha256, 128);
  if (sourceDocId && (sourceDocVersion === null || !sourceDocSha256)) {
    const snap = await resolveAccessibleCloudDocSnapshot(db, actorUserId, sourceDocId);
    if (snap) {
      if (sourceDocVersion === null) sourceDocVersion = snap.version;
      if (!sourceDocSha256) sourceDocSha256 = snap.sha256;
    }
  }
  const conflictGroupId = optionalText(input.conflictGroupId, 128);
  const legacySourceId = optionalText(input.legacySourceId, 256);
  const replacesIds = Array.isArray(input.replacesIds)
    ? [...new Set(input.replacesIds.filter((id): id is string => typeof id === 'string' && Boolean(id.trim())).map((id) => id.trim()))]
    : [];
  const replacesLegacySourceIds = Array.isArray(input.replacesLegacySourceIds)
    ? [...new Set(input.replacesLegacySourceIds.filter((id): id is string => typeof id === 'string' && Boolean(id.trim())).map((id) => id.trim()))]
    : [];

  // Lightweight lexical similarity check BEFORE inserting (non-blocking, zero LLM).
  const candidateRows = await db.query<RawImportantMemoryRow>(
    `SELECT * FROM important_memories
      WHERE user_id = $1 AND scope_type = $2 AND scope_id = $3 AND status = 'active'
      ORDER BY updated_at DESC
      LIMIT 60`,
    [input.userId, scopeType, scopeId],
  );
  const queryText = `${title} ${content}`;
  const similarExisting: ImportantMemorySimilarityHint[] = candidateRows
    .filter((row) => !replacesIds.includes(row.id) && (!topicKey || row.topic_key !== topicKey))
    .map((row) => ({
      id: row.id,
      title: row.title,
      scopeType: row.scope_type as ImportantMemoryScopeType,
      scopeId: row.scope_id ?? '',
      topicKey: row.topic_key ?? null,
      score: Number(computeLexicalSimilarity(queryText, `${row.title} ${row.content}`).toFixed(3)),
    }))
    .filter((h) => h.score >= IMPORTANT_MEMORY_SIMILARITY_THRESHOLD)
    .sort((a, b) => b.score - a.score)
    .slice(0, IMPORTANT_MEMORY_SIMILARITY_LIMIT);

  const newId = `imem_${randomUUID().replace(/-/gu, '')}`;
  const supersededIds: string[] = [];

  const result = await db.transaction(async (tx) => {
    // Serialize concurrent saves on the same (user, scope, topic) key so two
    // simultaneous empty-topic inserts never collide on the partial unique index.
    if (topicKey) {
      await lockScopeTopic(tx, input.userId, scopeType, scopeId, topicKey);
    }

    const touchedScopes: Array<{ scopeType: ImportantMemoryScopeType; scopeId: string }> = [
      { scopeType, scopeId },
    ];

    // Idempotent retry dedup: if an active row with this exact legacySourceId
    // already exists in the target scope, return it without creating a duplicate.
    if (legacySourceId) {
      const existingLegacy = await tx.queryOne<RawImportantMemoryRow>(
        `SELECT * FROM important_memories
          WHERE user_id = $1
            AND scope_type = $2
            AND scope_id = $3
            AND legacy_source_id = $4
            AND status = 'active'
          LIMIT 1
          FOR UPDATE`,
        [input.userId, scopeType, scopeId, legacySourceId],
      );
      if (existingLegacy) {
        const revRow = await tx.queryOne<{ revision: number }>(
          `SELECT revision FROM important_memory_scopes
            WHERE user_id = $1 AND scope_type = $2 AND scope_id = $3`,
          [input.userId, scopeType, scopeId],
        );
        const rev = Number(revRow?.revision ?? 0);
        return {
          memory: mapRow(existingLegacy),
          supersededIds: [],
          revision: rev,
          affectedScopes: [{ scopeType, scopeId, revision: rev }],
        };
      }
    }

    // Resolve any legacy_source_id targets within the same account and scope so
    // compatibility saves supersede the prior on_demand entry atomically.
    const effectiveReplacesIds = [...replacesIds];
    if (replacesLegacySourceIds.length > 0) {
      const legacyTargets = await tx.query<{ id: string; scope_type: string; scope_id: string }>(
        `SELECT id, scope_type, scope_id
           FROM important_memories
          WHERE user_id = $1
            AND scope_type = $2
            AND scope_id = $3
            AND legacy_source_id = ANY($4::text[])
            AND status = 'active'
          ORDER BY id ASC
          FOR UPDATE`,
        [input.userId, scopeType, scopeId, replacesLegacySourceIds],
      );
      for (const lt of legacyTargets) {
        if (input.sharedSession && lt.scope_type === IMPORTANT_MEMORY_SCOPE_TYPES.USER) {
          throw new ImportantMemoryValidationError(
            'important_memory_private_scope_forbidden',
            'Cannot supersede private user-scope memories from a shared session',
            403,
          );
        }
        if (!effectiveReplacesIds.includes(lt.id)) effectiveReplacesIds.push(lt.id);
      }
    }

    // Supersede any existing active item sharing (user_id, scope_type, scope_id, topic_key).
    if (topicKey) {
      const priorByTopic = await tx.query<{ id: string }>(
        `UPDATE important_memories
            SET status = 'superseded',
                superseded_by_id = $5,
                updated_at = GREATEST(updated_at, $6)
          WHERE user_id = $1
            AND scope_type = $2
            AND scope_id = $3
            AND topic_key = $4
            AND status = 'active'
          RETURNING id`,
        [input.userId, scopeType, scopeId, topicKey, newId, now],
      );
      for (const r of priorByTopic) supersededIds.push(r.id);
    }

    // Lock and atomically supersede explicit replacesIds + resolved legacy targets.
    if (effectiveReplacesIds.length > 0) {
      const lockedTargets = await tx.query<{ id: string; scope_type: string; scope_id: string; status: string }>(
        `SELECT id, scope_type, scope_id, status
           FROM important_memories
          WHERE user_id = $1
            AND id = ANY($2::text[])
          ORDER BY id ASC
          FOR UPDATE`,
        [input.userId, effectiveReplacesIds],
      );
      for (const t of lockedTargets) {
        if (input.sharedSession && t.scope_type === IMPORTANT_MEMORY_SCOPE_TYPES.USER) {
          throw new ImportantMemoryValidationError(
            'important_memory_private_scope_forbidden',
            'Cannot supersede private user-scope memories from a shared session',
            403,
          );
        }
        if (t.status === IMPORTANT_MEMORY_STATUSES.ACTIVE) {
          touchedScopes.push({
            scopeType: t.scope_type as ImportantMemoryScopeType,
            scopeId: t.scope_id ?? '',
          });
        }
      }
      const priorByIds = await tx.query<{ id: string }>(
        `UPDATE important_memories
            SET status = 'superseded',
                superseded_by_id = $3,
                updated_at = GREATEST(updated_at, $4)
          WHERE user_id = $1
            AND id = ANY($2::text[])
            AND status = 'active'
          RETURNING id`,
        [input.userId, effectiveReplacesIds, newId, now],
      );
      for (const r of priorByIds) {
        if (!supersededIds.includes(r.id)) supersededIds.push(r.id);
      }
    }

    const inserted = await tx.queryOne<RawImportantMemoryRow>(
      `INSERT INTO important_memories (
         id, user_id, scope_type, scope_id, title, content, category, topic_key,
         tier, status, locked, authority, expires_at,
         source_doc_id, source_doc_version, source_doc_sha256,
         conflict_group_id, legacy_source_id, hit_count, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8,
         $9, 'active', $10, $11, $12,
         $13, $14, $15,
         $16, $17, 0, $18, $18
       )
       RETURNING *`,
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
        locked,
        authority,
        expiresAt,
        sourceDocId,
        sourceDocVersion,
        sourceDocSha256,
        conflictGroupId,
        legacySourceId,
        now,
      ],
    );
    if (!inserted) {
      throw new Error('important_memory_insert_failed');
    }
    const affectedScopes = await bumpMultipleScopeRevisions(tx, input.userId, touchedScopes, now, 1);
    const primary = affectedScopes.find((s) => s.scopeType === scopeType && s.scopeId === scopeId);
    return { memory: mapRow(inserted), revision: primary?.revision ?? 1, affectedScopes };
  });

  await annotateSourceDocUpdates(db, actorUserId, [result.memory]);
  return {
    memory: result.memory,
    supersededIds,
    similarExisting,
    revision: result.revision,
    affectedScopes: result.affectedScopes,
  };
}

export interface UpdateImportantMemoryInput {
  userId: string;
  actorUserId?: string;
  id: string;
  title?: unknown;
  content?: unknown;
  category?: unknown;
  topicKey?: unknown;
  tier?: unknown;
  locked?: unknown;
  authority?: unknown;
  expiresAt?: unknown;
  scopeType?: unknown;
  scopeId?: unknown;
  sourceDocId?: unknown;
  sourceDocVersion?: unknown;
  sourceDocSha256?: unknown;
  sharedSession?: boolean;
  now?: number;
}

export async function updateImportantMemory(
  db: Database,
  input: UpdateImportantMemoryInput,
): Promise<{
  memory: ImportantMemoryRecord;
  revision: number;
  supersededIds: string[];
  affectedScopes: ImportantMemoryAffectedScope[];
}> {
  const now = input.now ?? Date.now();
  const actorUserId = input.actorUserId ?? input.userId;

  // Validate explicitly provided field values before taking the row lock.
  const explicitTitle = input.title !== undefined
    ? requireText(input.title, 'title', IMPORTANT_MEMORY_MAX_TITLE_CHARS)
    : undefined;
  const explicitContent = input.content !== undefined
    ? requireText(input.content, 'content', IMPORTANT_MEMORY_MAX_CONTENT_CHARS)
    : undefined;
  const explicitCategory = input.category !== undefined
    ? normalizeImportantMemoryCategory(input.category)
    : undefined;
  const explicitTopicKey = input.topicKey !== undefined
    ? normalizeImportantMemoryTopicKey(input.topicKey)
    : undefined;
  const parsedExpires = parseExpiresAt(input.expiresAt);
  if (input.tier !== undefined && !isImportantMemoryTier(input.tier)) {
    throw new ImportantMemoryValidationError('important_memory_invalid_field', 'tier must be always or on_demand', 400);
  }
  if (input.authority !== undefined && !isImportantMemoryAuthority(input.authority)) {
    throw new ImportantMemoryValidationError('important_memory_invalid_field', 'Invalid authority value', 400);
  }
  const explicitSourceDocId = input.sourceDocId !== undefined
    ? optionalText(input.sourceDocId, IMPORTANT_MEMORY_MAX_SCOPE_ID_CHARS)
    : undefined;
  const resolvedSnap = explicitSourceDocId
    ? await resolveAccessibleCloudDocSnapshot(db, actorUserId, explicitSourceDocId)
    : null;

  const supersededIds: string[] = [];

  const txResult = await db.transaction(async (tx) => {
    // Lock and re-read target row inside the transaction so concurrent PATCHes
    // (e.g. lock toggle + content edit) never clobber each other's fields.
    const lockedRow = await tx.queryOne<RawImportantMemoryRow>(
      `SELECT * FROM important_memories WHERE user_id = $1 AND id = $2 FOR UPDATE`,
      [input.userId, input.id],
    );
    if (!lockedRow) {
      throw new ImportantMemoryValidationError('important_memory_not_found', `Memory not found: ${input.id}`, 404);
    }
    const existing = mapRow(lockedRow);
    if (input.sharedSession && existing.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.USER) {
      throw new ImportantMemoryValidationError(
        'important_memory_private_scope_forbidden',
        'Private user-scope memories cannot be modified from a shared session',
        403,
      );
    }

    let nextScopeType = existing.scopeType;
    let nextScopeId = existing.scopeId;
    if (input.scopeType !== undefined || input.scopeId !== undefined) {
      const validated = validateScope(
        input.scopeType ?? existing.scopeType,
        input.scopeId !== undefined ? input.scopeId : existing.scopeId,
      );
      if (input.sharedSession && validated.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.USER) {
        throw new ImportantMemoryValidationError(
          'important_memory_private_scope_forbidden',
          'Cannot move a memory to private user scope from a shared session',
          403,
        );
      }
      nextScopeType = validated.scopeType;
      nextScopeId = validated.scopeId;
    }

    const nextTitle = explicitTitle !== undefined ? explicitTitle : existing.title;
    const nextContent = explicitContent !== undefined ? explicitContent : existing.content;
    const nextCategory = explicitCategory !== undefined ? explicitCategory : existing.category;
    const nextTopicKey = explicitTopicKey !== undefined ? explicitTopicKey : existing.topicKey;
    const nextExpiresAt = parsedExpires !== undefined ? parsedExpires : existing.expiresAt;
    let nextTier = input.tier !== undefined ? (input.tier as ImportantMemoryTier) : existing.tier;
    if (nextExpiresAt !== null && nextExpiresAt <= now && nextTier === IMPORTANT_MEMORY_TIERS.ALWAYS) {
      nextTier = IMPORTANT_MEMORY_TIERS.ON_DEMAND;
    }
    const nextLocked = input.locked !== undefined ? Boolean(input.locked) : existing.locked;
    let nextAuthority = input.authority !== undefined
      ? (input.authority as ImportantMemoryAuthority)
      : existing.authority;
    if (nextLocked) {
      nextAuthority = IMPORTANT_MEMORY_AUTHORITIES.USER_LOCKED;
    } else if (existing.locked && nextAuthority === IMPORTANT_MEMORY_AUTHORITIES.USER_LOCKED) {
      nextAuthority = IMPORTANT_MEMORY_AUTHORITIES.USER_EXPLICIT;
    }

    const nextSourceDocId = explicitSourceDocId !== undefined ? explicitSourceDocId : existing.sourceDocId;
    let nextSourceDocVersion = input.sourceDocVersion !== undefined
      ? (typeof input.sourceDocVersion === 'number' && Number.isFinite(input.sourceDocVersion) ? Math.trunc(input.sourceDocVersion) : null)
      : existing.sourceDocVersion;
    let nextSourceDocSha256 = input.sourceDocSha256 !== undefined
      ? optionalText(input.sourceDocSha256, 128)
      : existing.sourceDocSha256;
    if (explicitSourceDocId && explicitSourceDocId !== existing.sourceDocId && resolvedSnap) {
      nextSourceDocVersion = resolvedSnap.version;
      nextSourceDocSha256 = resolvedSnap.sha256;
    }

    const touchedScopes: Array<{ scopeType: ImportantMemoryScopeType; scopeId: string }> = [
      { scopeType: nextScopeType, scopeId: nextScopeId },
    ];
    if (nextScopeType !== existing.scopeType || nextScopeId !== existing.scopeId) {
      touchedScopes.push({ scopeType: existing.scopeType, scopeId: existing.scopeId });
    }

    if (existing.status === IMPORTANT_MEMORY_STATUSES.ACTIVE && nextTopicKey) {
      await lockScopeTopic(tx, input.userId, nextScopeType, nextScopeId, nextTopicKey);
      const conflicts = await tx.query<{ id: string }>(
        `UPDATE important_memories
            SET status = 'superseded',
                superseded_by_id = $5,
                updated_at = GREATEST(updated_at, $6)
          WHERE user_id = $1
            AND scope_type = $2
            AND scope_id = $3
            AND topic_key = $4
            AND status = 'active'
            AND id <> $5
          RETURNING id`,
        [input.userId, nextScopeType, nextScopeId, nextTopicKey, existing.id, now],
      );
      for (const r of conflicts) supersededIds.push(r.id);
    }

    const updated = await tx.queryOne<RawImportantMemoryRow>(
      `UPDATE important_memories
          SET scope_type = $3,
              scope_id = $4,
              title = $5,
              content = $6,
              category = $7,
              topic_key = $8,
              tier = $9,
              locked = $10,
              authority = $11,
              expires_at = $12,
              source_doc_id = $13,
              source_doc_version = $14,
              source_doc_sha256 = $15,
              updated_at = GREATEST(updated_at, $16)
        WHERE user_id = $1 AND id = $2
        RETURNING *`,
      [
        input.userId,
        existing.id,
        nextScopeType,
        nextScopeId,
        nextTitle,
        nextContent,
        nextCategory,
        nextTopicKey,
        nextTier,
        nextLocked,
        nextAuthority,
        nextExpiresAt,
        nextSourceDocId,
        nextSourceDocVersion,
        nextSourceDocSha256,
        now,
      ],
    );
    if (!updated) {
      throw new ImportantMemoryValidationError('important_memory_not_found', `Memory not found: ${input.id}`, 404);
    }
    const affectedScopes = await bumpMultipleScopeRevisions(tx, input.userId, touchedScopes, now, 1);
    const primary = affectedScopes.find((s) => s.scopeType === nextScopeType && s.scopeId === nextScopeId);
    return { memory: mapRow(updated), revision: primary?.revision ?? 1, affectedScopes };
  });

  await annotateSourceDocUpdates(db, actorUserId, [txResult.memory]);
  return {
    memory: txResult.memory,
    revision: txResult.revision,
    supersededIds,
    affectedScopes: txResult.affectedScopes,
  };
}

export async function deleteImportantMemory(
  db: Database,
  input: {
    userId: string;
    id: string;
    permanent?: boolean;
    sharedSession?: boolean;
    now?: number;
  },
): Promise<{
  memory: ImportantMemoryRecord | null;
  deletedId: string;
  permanent: boolean;
  revision: number;
  affectedScopes: ImportantMemoryAffectedScope[];
}> {
  const now = input.now ?? Date.now();
  const permanent = input.permanent === true;
  const txResult = await db.transaction(async (tx) => {
    const lockedRow = await tx.queryOne<RawImportantMemoryRow>(
      `SELECT * FROM important_memories WHERE user_id = $1 AND id = $2 FOR UPDATE`,
      [input.userId, input.id],
    );
    if (!lockedRow) {
      throw new ImportantMemoryValidationError('important_memory_not_found', `Memory not found: ${input.id}`, 404);
    }
    const existing = mapRow(lockedRow);
    if (input.sharedSession && existing.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.USER) {
      throw new ImportantMemoryValidationError(
        'important_memory_private_scope_forbidden',
        'Private user-scope memories cannot be deleted from a shared session',
        403,
      );
    }
    if (permanent) {
      await tx.execute(`DELETE FROM important_memories WHERE user_id = $1 AND id = $2`, [input.userId, existing.id]);
      const affectedScopes = await bumpMultipleScopeRevisions(
        tx,
        input.userId,
        [{ scopeType: existing.scopeType, scopeId: existing.scopeId }],
        now,
        1,
      );
      return { memory: null, deletedId: existing.id, revision: affectedScopes[0]?.revision ?? 1, affectedScopes };
    }
    const trashed = await tx.queryOne<RawImportantMemoryRow>(
      `UPDATE important_memories
          SET status = 'trashed',
              trashed_at = $3,
              updated_at = GREATEST(updated_at, $3)
        WHERE user_id = $1 AND id = $2
        RETURNING *`,
      [input.userId, existing.id, now],
    );
    const affectedScopes = await bumpMultipleScopeRevisions(
      tx,
      input.userId,
      [{ scopeType: existing.scopeType, scopeId: existing.scopeId }],
      now,
      1,
    );
    return {
      memory: trashed ? mapRow(trashed) : null,
      deletedId: existing.id,
      revision: affectedScopes[0]?.revision ?? 1,
      affectedScopes,
    };
  });
  return {
    memory: txResult.memory,
    deletedId: txResult.deletedId,
    permanent,
    revision: txResult.revision,
    affectedScopes: txResult.affectedScopes,
  };
}

export async function restoreImportantMemory(
  db: Database,
  input: {
    userId: string;
    actorUserId?: string;
    id: string;
    sharedSession?: boolean;
    now?: number;
  },
): Promise<{
  memory: ImportantMemoryRecord;
  revision: number;
  supersededIds: string[];
  affectedScopes: ImportantMemoryAffectedScope[];
}> {
  const now = input.now ?? Date.now();
  const actorUserId = input.actorUserId ?? input.userId;
  const supersededIds: string[] = [];
  const txResult = await db.transaction(async (tx) => {
    const lockedRow = await tx.queryOne<RawImportantMemoryRow>(
      `SELECT * FROM important_memories WHERE user_id = $1 AND id = $2 FOR UPDATE`,
      [input.userId, input.id],
    );
    if (!lockedRow) {
      throw new ImportantMemoryValidationError('important_memory_not_found', `Memory not found: ${input.id}`, 404);
    }
    const existing = mapRow(lockedRow);
    if (input.sharedSession && existing.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.USER) {
      throw new ImportantMemoryValidationError(
        'important_memory_private_scope_forbidden',
        'Private user-scope memories cannot be restored from a shared session',
        403,
      );
    }
    if (existing.topicKey) {
      await lockScopeTopic(tx, input.userId, existing.scopeType, existing.scopeId, existing.topicKey);
      const conflicts = await tx.query<{ id: string }>(
        `UPDATE important_memories
            SET status = 'superseded',
                superseded_by_id = $5,
                updated_at = GREATEST(updated_at, $6)
          WHERE user_id = $1
            AND scope_type = $2
            AND scope_id = $3
            AND topic_key = $4
            AND status = 'active'
            AND id <> $5
          RETURNING id`,
        [input.userId, existing.scopeType, existing.scopeId, existing.topicKey, existing.id, now],
      );
      for (const r of conflicts) supersededIds.push(r.id);
    }
    const restored = await tx.queryOne<RawImportantMemoryRow>(
      `UPDATE important_memories
          SET status = 'active',
              trashed_at = NULL,
              superseded_by_id = NULL,
              updated_at = GREATEST(updated_at, $3)
        WHERE user_id = $1 AND id = $2
        RETURNING *`,
      [input.userId, existing.id, now],
    );
    if (!restored) {
      throw new ImportantMemoryValidationError('important_memory_not_found', `Memory not found: ${input.id}`, 404);
    }
    const affectedScopes = await bumpMultipleScopeRevisions(
      tx,
      input.userId,
      [{ scopeType: existing.scopeType, scopeId: existing.scopeId }],
      now,
      1,
    );
    return { memory: mapRow(restored), revision: affectedScopes[0]?.revision ?? 1, affectedScopes };
  });
  await annotateSourceDocUpdates(db, actorUserId, [txResult.memory]);
  return {
    memory: txResult.memory,
    revision: txResult.revision,
    supersededIds,
    affectedScopes: txResult.affectedScopes,
  };
}

export type LegacyObservationImportItem = LegacyObservationImportItemDto;

/**
 * Batch idempotent lossless import of legacy local `context_observations` into
 * `project + on_demand` Important Memories keyed by `legacy_source_id`.
 * Uses the shared DTO (`projectKey`) and distinguishes real conflicts
 * (`duplicates`) from malformed/missing-field rows (`rejected`).
 */
export async function importLegacyObservations(
  db: Database,
  input: {
    userId: string;
    items: readonly LegacyObservationImportItem[];
    now?: number;
  },
): Promise<ImportantMemoryImportResponse> {
  const now = input.now ?? Date.now();
  if (input.items.length > IMPORTANT_MEMORY_MAX_IMPORT_BATCH) {
    throw new ImportantMemoryValidationError(
      'important_memory_batch_too_large',
      `Batch exceeds ${IMPORTANT_MEMORY_MAX_IMPORT_BATCH} items`,
      400,
    );
  }
  let imported = 0;
  let duplicates = 0;
  let rejected = 0;
  const rejectedItems: ImportantMemoryImportRejectedItem[] = [];
  const touchedProjects = new Set<string>();

  await db.transaction(async (tx) => {
    for (const raw of input.items) {
      const legacySourceId = optionalText(raw?.legacySourceId, 256);
      const projectKey = optionalText(raw?.projectKey, IMPORTANT_MEMORY_MAX_SCOPE_ID_CHARS);
      const title = optionalText(raw?.title, IMPORTANT_MEMORY_MAX_TITLE_CHARS);
      // Preserve long legacy observation bodies losslessly up to the dedicated legacy cap.
      const content = optionalText(raw?.content, IMPORTANT_MEMORY_MAX_LEGACY_CONTENT_CHARS);
      if (!legacySourceId || !projectKey || !title || !content) {
        rejected += 1;
        rejectedItems.push({
          ...(legacySourceId ? { legacySourceId } : {}),
          reason: !legacySourceId
            ? 'missing_legacySourceId'
            : !projectKey
              ? 'missing_projectKey'
              : !title
                ? 'missing_title'
                : 'missing_content',
        });
        continue;
      }
      const category = normalizeImportantMemoryCategory(raw.category ?? 'other').slice(0, IMPORTANT_MEMORY_MAX_CATEGORY_CHARS);
      const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) && raw.createdAt > 0
        ? Math.trunc(raw.createdAt)
        : now;
      const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0
        ? Math.trunc(raw.updatedAt)
        : createdAt;
      const newId = `imem_${randomUUID().replace(/-/gu, '')}`;
      const inserted = await tx.queryOne<{ id: string }>(
        `INSERT INTO important_memories (
           id, user_id, scope_type, scope_id, title, content, category, topic_key,
           tier, status, locked, authority, legacy_source_id, hit_count, created_at, updated_at
         ) VALUES (
           $1, $2, 'project', $3, $4, $5, $6, NULL,
           'on_demand', 'active', FALSE, 'agent_inferred', $7, 0, $8, $9
         )
         ON CONFLICT (user_id, scope_type, scope_id, legacy_source_id)
           WHERE legacy_source_id IS NOT NULL
         DO NOTHING
         RETURNING id`,
        [newId, input.userId, projectKey, title, content, category, legacySourceId, createdAt, updatedAt],
      );
      if (inserted) {
        imported += 1;
        touchedProjects.add(projectKey);
      } else {
        duplicates += 1;
      }
    }
    for (const proj of touchedProjects) {
      await bumpScopeRevision(tx, input.userId, IMPORTANT_MEMORY_SCOPE_TYPES.PROJECT, proj, now, 0);
    }
  });

  return {
    imported,
    duplicates,
    rejected,
    skipped: duplicates + rejected,
    ...(rejectedItems.length > 0 ? { rejectedItems: rejectedItems.slice(0, 50) } : {}),
    affectedScopes: [...touchedProjects],
  };
}
