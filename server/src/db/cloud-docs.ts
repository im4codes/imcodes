import { createHash, randomUUID } from 'node:crypto';
import type { Database } from './client.js';
import { clampIntLimit } from '../util/clamp-int-limit.js';
import type {
  CloudDocAiIndexMode,
  CloudDocAiSummarySource,
  CloudDocFolder,
  CloudDocItem,
  CloudDocShareMode,
  CloudDocShareRecord,
  CloudDocShareRole,
  CloudDocShareTargetKind,
  CloudDocTeamOption,
  CloudSkillDocIndexFolderSummary,
  CloudSkillDocIndexItem,
  CloudSkillDocIndexResponse,
  RecentDocumentItem,
  RecentDocumentSourceKind,
  SharedCloudDocItem,
  SharedCloudFolderItem,
} from '../../../shared/cloud-docs.js';
import {
  CLOUD_DOC_AI_AUTO_SUMMARY_MAX_CHARS,
  CLOUD_DOC_EDITOR_ACTIVE_TTL_MS,
  CLOUD_DOC_EDITOR_RECONNECT_GRACE_MS,
  CLOUD_DOC_AUTO_SUMMARY_CLAIM_LEASE_MS,
  CLOUD_DOC_AUTO_SUMMARY_V2_CLAIM_PREFIX,
  CLOUD_DOCS_RECENT_DEFAULT_LIMIT,
  CLOUD_DOCS_RECENT_MAX_LIMIT,
  buildRecentDocumentSourceKey,
  evaluateCloudDocFolderSkillChain,
  isCloudDocSkillDocIncluded,
  isMarkdownFilePath,
  normalizeCloudDocAiIndexMode,
  normalizeCloudDocAiSummarySource,
  normalizeRecentFilePath,
  sanitizeCloudDocAiSummary,
  sanitizeCloudDocAutoAiSummary,
} from '../../../shared/cloud-docs.js';
import { packCloudSkillDocsIndex } from '../../../shared/memory-recall-format.js';
import {
  isEffectiveTeamMembershipPluginActive,
  resolveEffectiveTeamMemberships,
} from '../security/effective-team-membership.js';
import { getLoadedEnterpriseServerPlugin } from '../enterprise-host.js';
import type {
  EnterpriseCloudDocExtraGrant,
  EnterpriseCloudDocExtraGrantSingle,
} from '../enterprise-contract.js';

/** Maximum ancestor folder hops walked when resolving folder-inherited share ACLs. */
const CLOUD_DOC_SHARE_ANCESTOR_MAX_DEPTH = 64;

export interface CloudDocFolderRow {
  id: string;
  user_id: string;
  parent_id: string | null;
  name: string;
  ai_index_mode?: CloudDocAiIndexMode;
  created_at: number | string;
  updated_at: number | string;
}

export interface CloudDocRow {
  id: string;
  user_id: string;
  folder_id: string | null;
  name: string;
  ext: string;
  mime_type: string;
  size_bytes: number | string;
  content_sha256: string;
  storage_key: string;
  doc_version: number | string;
  save_seq?: number | string;
  write_lease_token?: string | null;
  write_lease_epoch?: number | string;
  write_lease_expires_at?: number | string;
  ai_index_mode?: CloudDocAiIndexMode;
  ai_summary?: string;
  ai_summary_source?: CloudDocAiSummarySource;
  ai_summary_content_sha256?: string | null;
  ai_summary_claimed_sha256?: string | null;
  ai_summary_claimed_at?: number | string;
  ai_summary_claim_token?: string | null;
  ai_summary_error?: string | null;
  created_at: number | string;
  updated_at: number | string;
  last_opened_at: number | string | null;
}

export function isCloudDocSummaryClaimActive(
  doc: {
    content_sha256?: string | null;
    ai_summary_claimed_sha256?: string | null;
    ai_summary_claimed_at?: number | string | null;
    ai_summary_claim_token?: string | null;
  },
  now = Date.now(),
  leaseMs = CLOUD_DOC_AUTO_SUMMARY_CLAIM_LEASE_MS,
): boolean {
  const contentSha = typeof doc.content_sha256 === 'string' ? doc.content_sha256.trim() : '';
  const claimedSha = typeof doc.ai_summary_claimed_sha256 === 'string' ? doc.ai_summary_claimed_sha256.trim() : '';
  const claimToken = typeof doc.ai_summary_claim_token === 'string' ? doc.ai_summary_claim_token.trim() : '';
  if (!contentSha || !claimedSha || claimedSha !== contentSha || !claimToken) return false;
  const claimedAt = toNum(doc.ai_summary_claimed_at);
  return claimedAt >= now - Math.max(1_000, leaseMs);
}

/**
 * Returns true iff the document already has a non-empty AI summary bound to
 * its exact current `content_sha256`. Heuristic fallbacks and summaries from
 * older content hashes leave `ai_summary_content_sha256` null/mismatched so
 * they remain eligible for compression-model generation or regeneration.
 */
export function isCloudDocSummaryUpToDate(doc: {
  ai_summary?: string | null;
  content_sha256?: string | null;
  ai_summary_content_sha256?: string | null;
}): boolean {
  const summary = typeof doc.ai_summary === 'string' ? doc.ai_summary.trim() : '';
  const contentSha = typeof doc.content_sha256 === 'string' ? doc.content_sha256.trim() : '';
  const summarySha = typeof doc.ai_summary_content_sha256 === 'string' ? doc.ai_summary_content_sha256.trim() : '';
  return Boolean(summary && contentSha && summarySha && summarySha === contentSha);
}

export interface DbWopiLockRow {
  file_id: string;
  doc_id: string | null;
  lock_id: string;
  lock_instance_id?: string | null;
  base_version: number | string | null;
  put_file_version?: number | null;
  put_file_storage_key?: string | null;
  put_file_at?: number | string | null;
  put_file_seq?: number | string | null;
  expires_at: number | string;
  updated_at: number | string;
}

export interface DbCloudDocEditorSessionRow {
  doc_id: string;
  user_id?: string | null;
  session_key: string;
  session_id: string;
  engine: 'onlyoffice' | 'collabora';
  status: 'admitted' | 'room_active' | 'closed';
  room_id?: string | null;
  policy_v: number | string;
  expires_at: number | string;
  last_seen_at: number | string;
  closed_at?: number | string | null;
  closed_seq?: number | string | null;
  put_file_at?: number | string | null;
  put_file_seq?: number | string | null;
  final_committed_version?: number | null;
  final_storage_key?: string | null;
}

export interface DbCloudDocLiveSocketRow {
  doc_id: string;
  pod_id: string;
  conn_id: string;
  user_id: string;
  role: string;
  editor_generation: number | string;
  editor_session_key: string | null;
  editor_room_id?: string | null;
  editor_session_id?: string | null;
  engine: string | null;
  mode: string | null;
  expires_at: number | string;
  last_seen_at: number | string;
}

export interface DbCloudDocLiveOpRow {
  doc_id: string;
  actor_user_id: string;
  idempotency_key: string;
  expected_version: number | string;
  request_digest: string;
  op_id: string;
  status: string;
  target_pod_id: string | null;
  target_conn_id: string | null;
  editor_session_key: string | null;
  editor_room_id?: string | null;
  editor_generation: number | string | null;
  created_seq?: number | string | null;
  dispatch_deadline_at: number | string;
  dispatched_ack_deadline_at: number | string | null;
  fallback_lease_token: string | null;
  fallback_lease_expires_at: number | string | null;
  staged_storage_key: string | null;
  client_ack_at: number | string | null;
  server_save_confirmed_at: number | string | null;
  room_put_file_version: number | null;
  final_committed_version: number | null;
  final_storage_key?: string | null;
  room_closed_at: number | string | null;
  result_json: string | null;
  created_at: number | string;
  updated_at: number | string;
}

export interface RecentDocumentRow {
  id: string;
  user_id: string;
  source_kind: RecentDocumentSourceKind;
  source_key: string;
  server_id: string | null;
  server_name: string | null;
  session_name: string | null;
  file_path: string | null;
  cloud_doc_id: string | null;
  title: string;
  mime_type: string;
  open_mode: 'view' | 'edit';
  open_count: number | string;
  opened_with_onlyoffice?: boolean;
  last_opened_at: number | string;
  created_at: number | string;
}

function toNum(v: number | string | null | undefined, fallback = 0): number {
  if (v === null || v === undefined) return fallback;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function parseCloudDocVersion(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 1 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
  }
  return null;
}

export function rowToCloudDocFolder(row: CloudDocFolderRow): CloudDocFolder {
  return {
    id: row.id,
    userId: row.user_id,
    parentId: row.parent_id,
    name: row.name,
    aiIndexMode: normalizeCloudDocAiIndexMode(row.ai_index_mode),
    createdAt: toNum(row.created_at),
    updatedAt: toNum(row.updated_at),
  };
}

export function rowToCloudDocItem(row: CloudDocRow, now = Date.now()): CloudDocItem {
  const upToDate = isCloudDocSummaryUpToDate(row);
  const pending = !upToDate && isCloudDocSummaryClaimActive(row, now);
  const rawErr = row.ai_summary_error === 'timeout' || row.ai_summary_error === 'failed'
    ? row.ai_summary_error
    : null;
  return {
    id: row.id,
    userId: row.user_id,
    folderId: row.folder_id,
    name: row.name,
    ext: row.ext,
    mimeType: row.mime_type,
    sizeBytes: toNum(row.size_bytes),
    docVersion: parseCloudDocVersion(row.doc_version) ?? 1,
    aiIndexMode: normalizeCloudDocAiIndexMode(row.ai_index_mode),
    aiSummary: typeof row.ai_summary === 'string' ? row.ai_summary : '',
    aiSummarySource: normalizeCloudDocAiSummarySource(row.ai_summary_source),
    aiSummaryUpToDate: upToDate,
    aiSummaryPending: pending,
    aiSummaryError: !upToDate && !pending ? rawErr : null,
    createdAt: toNum(row.created_at),
    updatedAt: toNum(row.updated_at),
    lastOpenedAt: row.last_opened_at !== null && row.last_opened_at !== undefined
      ? toNum(row.last_opened_at)
      : null,
  };
}

export function rowToRecentDocumentBase(row: RecentDocumentRow): Omit<RecentDocumentItem, 'accessible' | 'serverOnline' | 'accessReason'> {
  return {
    id: row.id,
    userId: row.user_id,
    sourceKind: row.source_kind,
    sourceKey: row.source_key,
    serverId: row.server_id,
    serverName: row.server_name,
    sessionName: row.session_name,
    filePath: row.file_path,
    cloudDocId: row.cloud_doc_id,
    title: row.title,
    mimeType: row.mime_type,
    openMode: row.open_mode === 'view' ? 'view' : 'edit',
    openCount: toNum(row.open_count, 1),
    lastOpenedAt: toNum(row.last_opened_at),
    createdAt: toNum(row.created_at),
  };
}

async function runInTx<T>(db: Database, fn: (tx: Database) => Promise<T>): Promise<T> {
  if (typeof db.transaction === 'function') {
    return db.transaction(fn);
  }
  return fn(db);
}

// ── Folders ───────────────────────────────────────────────────────────────────

export async function listCloudDocFolders(db: Database, userId: string): Promise<CloudDocFolder[]> {
  const rows = await db.query<CloudDocFolderRow>(
    `SELECT id, user_id, parent_id, name, ai_index_mode, created_at, updated_at
     FROM cloud_doc_folders
     WHERE user_id = $1
     ORDER BY name ASC`,
    [userId],
  );
  return rows.map(rowToCloudDocFolder);
}

export async function getCloudDocFolderById(
  db: Database,
  userId: string,
  folderId: string,
): Promise<CloudDocFolderRow | null> {
  return db.queryOne<CloudDocFolderRow>(
    `SELECT id, user_id, parent_id, name, ai_index_mode, created_at, updated_at
     FROM cloud_doc_folders
     WHERE id = $1 AND user_id = $2`,
    [folderId, userId],
  );
}

export async function getCloudDocFolderByIdAnyOwner(
  db: Database,
  folderId: string,
): Promise<CloudDocFolderRow | null> {
  return db.queryOne<CloudDocFolderRow>(
    `SELECT id, user_id, parent_id, name, ai_index_mode, created_at, updated_at
     FROM cloud_doc_folders
     WHERE id = $1`,
    [folderId],
  );
}

export async function getCloudDocFolderByIdForUpdate(
  tx: Database,
  folderId: string,
): Promise<CloudDocFolderRow | null> {
  return tx.queryOne<CloudDocFolderRow>(
    `SELECT id, user_id, parent_id, name, ai_index_mode, created_at, updated_at
     FROM cloud_doc_folders
     WHERE id = $1
     FOR UPDATE`,
    [folderId],
  );
}

export async function createCloudDocFolder(
  db: Database,
  params: { userId: string; name: string; parentId?: string | null; aiIndexMode?: CloudDocAiIndexMode },
): Promise<CloudDocFolder> {
  const id = `cdf_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const now = Date.now();
  const parentId = params.parentId ?? null;
  const aiIndexMode = normalizeCloudDocAiIndexMode(params.aiIndexMode);
  await db.execute(
    `INSERT INTO cloud_doc_folders (id, user_id, parent_id, name, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [id, params.userId, parentId, params.name, now, now],
  );
  if (aiIndexMode !== 'auto') {
    await db.execute(
      `UPDATE cloud_doc_folders
       SET ai_index_mode = $1, updated_at = $2
       WHERE id = $3 AND user_id = $4`,
      [aiIndexMode, now, id, params.userId],
    );
  }
  return {
    id,
    userId: params.userId,
    parentId,
    name: params.name,
    aiIndexMode,
    createdAt: now,
    updatedAt: now,
  };
}

export async function updateCloudDocFolder(
  db: Database,
  params: {
    userId: string;
    folderId: string;
    name?: string;
    parentId?: string | null;
    hasParentId?: boolean;
    aiIndexMode?: CloudDocAiIndexMode;
  },
): Promise<CloudDocFolder | null> {
  const now = Date.now();
  const assignments: string[] = [];
  const values: unknown[] = [];
  if (params.name !== undefined) {
    values.push(params.name);
    assignments.push(`name = $${values.length}`);
  }
  if (params.hasParentId) {
    values.push(params.parentId ?? null);
    assignments.push(`parent_id = $${values.length}`);
  }
  if (params.aiIndexMode !== undefined) {
    values.push(normalizeCloudDocAiIndexMode(params.aiIndexMode));
    assignments.push(`ai_index_mode = $${values.length}`);
  }
  values.push(now);
  assignments.push(`updated_at = $${values.length}`);
  values.push(params.folderId);
  const idIdx = values.length;
  values.push(params.userId);
  const userIdx = values.length;

  const updated = await db.queryOne<CloudDocFolderRow>(
    `UPDATE cloud_doc_folders
     SET ${assignments.join(', ')}
     WHERE id = $${idIdx} AND user_id = $${userIdx}
     RETURNING id, user_id, parent_id, name, ai_index_mode, created_at, updated_at`,
    values,
  );
  return updated ? rowToCloudDocFolder(updated) : null;
}

export async function isDescendantFolder(
  db: Database,
  userId: string,
  candidateChildId: string,
  ancestorId: string,
): Promise<boolean> {
  if (candidateChildId === ancestorId) return true;
  const all = await listCloudDocFolders(db, userId);
  const byId = new Map(all.map((f) => [f.id, f]));
  let cur: CloudDocFolder | undefined = byId.get(candidateChildId);
  const seen = new Set<string>();
  while (cur && cur.parentId && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (cur.parentId === ancestorId) return true;
    cur = byId.get(cur.parentId);
  }
  return false;
}

export interface DeletedCloudDocFolderTreeResult {
  deletedFolderIds: string[];
  storageKeys: string[];
  activeShares: CloudDocShareRow[];
}

export async function deleteCloudDocFolderTreeInTx(
  tx: Database,
  userId: string,
  folderId: string,
): Promise<DeletedCloudDocFolderTreeResult | null> {
  const lockedRoot = await getCloudDocFolderByIdForUpdate(tx, folderId);
  if (!lockedRoot || lockedRoot.user_id !== userId) return null;

  const lockedFolderIds = new Set<string>([folderId]);
  const orderedFolderIds: string[] = [folderId];
  const lockedDocIds = new Set<string>();
  let docsInTree: Array<{ id: string; folder_id: string | null; storage_key: string }> = [];
  let frontier: string[] = [folderId];

  // Acquire FOR UPDATE locks on all descendant folders (top-down, sorted by id within depth)
  // and all docs inside them (sorted by id) before reading activeShares or mutating rows.
  for (;;) {
    let lockedMore = false;
    while (frontier.length > 0) {
      const childRows = await tx.query<{ id: string }>(
        `SELECT id
         FROM cloud_doc_folders
         WHERE user_id = $1 AND parent_id = ANY($2::text[])
         ORDER BY id ASC
         FOR UPDATE`,
        [userId, frontier],
      );
      const nextFrontier: string[] = [];
      for (const row of childRows) {
        if (!lockedFolderIds.has(row.id)) {
          lockedFolderIds.add(row.id);
          orderedFolderIds.push(row.id);
          nextFrontier.push(row.id);
          lockedMore = true;
        }
      }
      frontier = nextFrontier;
    }

    docsInTree = await tx.query<{ id: string; folder_id: string | null; storage_key: string }>(
      `SELECT id, folder_id, storage_key
       FROM cloud_docs
       WHERE user_id = $1 AND folder_id = ANY($2::text[])
       ORDER BY id ASC
       FOR UPDATE`,
      [userId, orderedFolderIds],
    );
    for (const d of docsInTree) {
      if (!lockedDocIds.has(d.id)) {
        lockedDocIds.add(d.id);
        lockedMore = true;
      }
    }

    if (!lockedMore) break;
    frontier = orderedFolderIds;
  }

  const storageKeys = docsInTree.map((d) => d.storage_key);
  const activeShares: CloudDocShareRow[] = [];

  for (const d of docsInTree) {
    activeShares.push(...await getActiveSharesByTarget(tx, 'doc', d.id));
    await tx.execute(`DELETE FROM recent_documents WHERE cloud_doc_id = $1`, [d.id]);
    await tx.execute(`DELETE FROM cloud_doc_shares WHERE target_kind = 'doc' AND target_id = $1`, [d.id]);
    await tx.execute(`DELETE FROM cloud_docs WHERE id = $1 AND user_id = $2`, [d.id, userId]);
  }
  for (const fid of orderedFolderIds) {
    activeShares.push(...await getActiveSharesByTarget(tx, 'folder', fid));
    await tx.execute(`DELETE FROM cloud_doc_shares WHERE target_kind = 'folder' AND target_id = $1`, [fid]);
    await tx.execute(`DELETE FROM cloud_doc_folders WHERE id = $1 AND user_id = $2`, [fid, userId]);
  }

  return { deletedFolderIds: orderedFolderIds, storageKeys, activeShares };
}

export async function deleteCloudDocFolderTree(
  db: Database,
  userId: string,
  folderId: string,
): Promise<{ deletedFolderIds: string[]; storageKeys: string[] } | null> {
  const res = await runInTx(db, (tx) => deleteCloudDocFolderTreeInTx(tx, userId, folderId));
  return res ? { deletedFolderIds: res.deletedFolderIds, storageKeys: res.storageKeys } : null;
}

// ── Cloud Docs ────────────────────────────────────────────────────────────────

export interface CloudDocSummaryBatchPlan {
  total: number;
  skippedUnchanged: number;
  candidates: CloudDocRow[];
  truncated: boolean;
  nextCursor: string | null;
}

export async function listCloudDocSummaryBatchPlan(
  db: Database,
  params: {
    userId: string;
    folderId: string | null;
    cursor?: string | null;
    limit: number;
  },
): Promise<CloudDocSummaryBatchPlan> {
  const boundedLimit = clampIntLimit(params.limit, 100, 1, 500);
  const cleanCursor = typeof params.cursor === 'string' && params.cursor.trim() ? params.cursor.trim() : null;
  const fetchLimit = boundedLimit + 1;

  if (params.folderId !== null) {
    const counts = await db.queryOne<{ total: number; skipped_unchanged: number }>(
      `WITH RECURSIVE subtree(id) AS (
         SELECT id FROM cloud_doc_folders WHERE id = $2 AND user_id = $1
         UNION
         SELECT f.id FROM cloud_doc_folders f INNER JOIN subtree s ON f.parent_id = s.id WHERE f.user_id = $1
       )
       SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (
                WHERE COALESCE(BTRIM(d.ai_summary), '') <> ''
                  AND d.ai_summary_content_sha256 = d.content_sha256
              )::int AS skipped_unchanged
         FROM cloud_docs d
        WHERE d.user_id = $1
          AND d.folder_id IN (SELECT id FROM subtree)`,
      [params.userId, params.folderId],
    );
    const rows = await db.query<CloudDocRow>(
      `WITH RECURSIVE subtree(id) AS (
         SELECT id FROM cloud_doc_folders WHERE id = $2 AND user_id = $1
         UNION
         SELECT f.id FROM cloud_doc_folders f INNER JOIN subtree s ON f.parent_id = s.id WHERE f.user_id = $1
       )
       SELECT d.id, d.user_id, d.folder_id, d.name, d.ext, d.mime_type, d.size_bytes, d.content_sha256,
              d.storage_key, d.doc_version, d.ai_index_mode, d.ai_summary, d.ai_summary_source, d.ai_summary_content_sha256,
              d.created_at, d.updated_at, d.last_opened_at
         FROM cloud_docs d
        WHERE d.user_id = $1
          AND d.folder_id IN (SELECT id FROM subtree)
          AND (
            COALESCE(BTRIM(d.ai_summary), '') = ''
            OR d.ai_summary_content_sha256 IS DISTINCT FROM d.content_sha256
          )
          AND ($3::text IS NULL OR d.id > $3)
        ORDER BY d.id ASC
        LIMIT $4`,
      [params.userId, params.folderId, cleanCursor, fetchLimit],
    );
    const truncated = rows.length > boundedLimit;
    const candidates = truncated ? rows.slice(0, boundedLimit) : rows;
    return {
      total: Number(counts?.total ?? 0),
      skippedUnchanged: Number(counts?.skipped_unchanged ?? 0),
      candidates,
      truncated,
      nextCursor: truncated ? candidates[candidates.length - 1]?.id ?? null : null,
    };
  }

  const counts = await db.queryOne<{ total: number; skipped_unchanged: number }>(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (
              WHERE COALESCE(BTRIM(d.ai_summary), '') <> ''
                AND d.ai_summary_content_sha256 = d.content_sha256
            )::int AS skipped_unchanged
       FROM cloud_docs d
      WHERE d.user_id = $1`,
    [params.userId],
  );
  const rows = await db.query<CloudDocRow>(
    `SELECT d.id, d.user_id, d.folder_id, d.name, d.ext, d.mime_type, d.size_bytes, d.content_sha256,
            d.storage_key, d.doc_version, d.ai_index_mode, d.ai_summary, d.ai_summary_source, d.ai_summary_content_sha256,
            d.created_at, d.updated_at, d.last_opened_at
       FROM cloud_docs d
      WHERE d.user_id = $1
        AND (
          COALESCE(BTRIM(d.ai_summary), '') = ''
          OR d.ai_summary_content_sha256 IS DISTINCT FROM d.content_sha256
        )
        AND ($2::text IS NULL OR d.id > $2)
      ORDER BY d.id ASC
      LIMIT $3`,
    [params.userId, cleanCursor, fetchLimit],
  );
  const truncated = rows.length > boundedLimit;
  const candidates = truncated ? rows.slice(0, boundedLimit) : rows;
  return {
    total: Number(counts?.total ?? 0),
    skippedUnchanged: Number(counts?.skipped_unchanged ?? 0),
    candidates,
    truncated,
    nextCursor: truncated ? candidates[candidates.length - 1]?.id ?? null : null,
  };
}

export async function listCloudDocRows(
  db: Database,
  userId: string,
): Promise<CloudDocRow[]> {
  return db.query<CloudDocRow>(
    `SELECT id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
            storage_key, doc_version, ai_index_mode, ai_summary, ai_summary_source, ai_summary_content_sha256,
            ai_summary_claimed_sha256, ai_summary_claimed_at, ai_summary_claim_token, ai_summary_error,
            created_at, updated_at, last_opened_at
     FROM cloud_docs
     WHERE user_id = $1
     ORDER BY updated_at DESC, created_at DESC`,
    [userId],
  );
}

export async function listCloudDocs(
  db: Database,
  userId: string,
  options?: { folderId?: string | null; allFolders?: boolean; search?: string },
): Promise<CloudDocItem[]> {
  const rows = await listCloudDocRows(db, userId);
  const search = options?.search?.trim().toLowerCase() ?? '';
  return rows
    .filter((row) => {
      if (!options?.allFolders && options?.folderId !== undefined) {
        if ((row.folder_id ?? null) !== (options.folderId ?? null)) return false;
      }
      if (search && !row.name.toLowerCase().includes(search)) {
        return false;
      }
      return true;
    })
    .map(rowToCloudDocItem);
}

export async function getCloudDocById(
  db: Database,
  docId: string,
  userId?: string,
): Promise<CloudDocRow | null> {
  if (userId) {
    return db.queryOne<CloudDocRow>(
      `SELECT id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
              storage_key, doc_version, save_seq, write_lease_token, write_lease_epoch, write_lease_expires_at,
              ai_index_mode, ai_summary, ai_summary_source, ai_summary_content_sha256,
              ai_summary_claimed_sha256, ai_summary_claimed_at, ai_summary_claim_token, ai_summary_error,
              created_at, updated_at, last_opened_at
       FROM cloud_docs
       WHERE id = $1 AND user_id = $2`,
      [docId, userId],
    );
  }
  return db.queryOne<CloudDocRow>(
    `SELECT id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
            storage_key, doc_version, save_seq, write_lease_token, write_lease_epoch, write_lease_expires_at,
            ai_index_mode, ai_summary, ai_summary_source, ai_summary_content_sha256,
            ai_summary_claimed_sha256, ai_summary_claimed_at, ai_summary_claim_token, ai_summary_error,
            created_at, updated_at, last_opened_at
     FROM cloud_docs
     WHERE id = $1`,
    [docId],
  );
}

export async function getCloudDocByIdForUpdate(
  tx: Database,
  docId: string,
): Promise<CloudDocRow | null> {
  return tx.queryOne<CloudDocRow>(
    `SELECT id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
            storage_key, doc_version, save_seq, write_lease_token, write_lease_epoch, write_lease_expires_at,
            ai_index_mode, ai_summary, ai_summary_source, ai_summary_content_sha256, created_at, updated_at, last_opened_at
     FROM cloud_docs
     WHERE id = $1
     FOR UPDATE`,
    [docId],
  );
}

const PRE_COMMIT_PG_ERROR_CODES = new Set([
  '22P02', // invalid_text_representation
  '23502', // not_null_violation
  '23503', // foreign_key_violation
  '23505', // unique_violation
  '23514', // check_violation
  '40001', // serialization_failure
  '40P01', // deadlock_detected
  '42703', // undefined_column
  '42P01', // undefined_table
  'PRE_COMMIT_FAILURE',
]);

/**
 * Returns true only when a thrown DB error proves the statement aborted before
 * committing. Ambiguous/network/post-statement errors return false so callers do
 * not delete newly written blobs that the committed row may already reference.
 */
export function isDefinitelyUncommittedDbError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && PRE_COMMIT_PG_ERROR_CODES.has(code);
}

export async function insertCloudDoc(
  db: Database,
  params: {
    id: string;
    userId: string;
    folderId: string | null;
    name: string;
    ext: string;
    mimeType: string;
    sizeBytes: number;
    contentSha256: string;
    storageKey: string;
    aiIndexMode?: CloudDocAiIndexMode;
    aiSummary?: string;
    aiSummarySource?: CloudDocAiSummarySource;
    aiSummaryContentSha256?: string | null;
  },
): Promise<CloudDocRow> {
  const now = Date.now();
  const aiIndexMode = normalizeCloudDocAiIndexMode(params.aiIndexMode);
  const aiSummarySource = normalizeCloudDocAiSummarySource(params.aiSummarySource);
  const aiSummary = aiSummarySource === 'auto'
    ? sanitizeCloudDocAutoAiSummary(params.aiSummary)
    : sanitizeCloudDocAiSummary(params.aiSummary);
  const baseValues = [
    params.id,
    params.userId,
    params.folderId,
    params.name,
    params.ext,
    params.mimeType,
    params.sizeBytes,
    params.contentSha256,
    params.storageKey,
    1,
    aiIndexMode,
    aiSummary,
    aiSummarySource,
    now,
    now,
    null,
  ];
  const hasExplicitSummarySha = params.aiSummaryContentSha256 !== undefined;
  const row = await db.queryOne<CloudDocRow>(
    hasExplicitSummarySha
      ? `INSERT INTO cloud_docs (
           id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
           storage_key, doc_version, ai_index_mode, ai_summary, ai_summary_source,
           created_at, updated_at, last_opened_at, ai_summary_content_sha256
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
         RETURNING id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
           storage_key, doc_version, ai_index_mode, ai_summary, ai_summary_source, ai_summary_content_sha256, created_at, updated_at, last_opened_at`
      : `INSERT INTO cloud_docs (
           id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
           storage_key, doc_version, ai_index_mode, ai_summary, ai_summary_source,
           created_at, updated_at, last_opened_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         RETURNING id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
           storage_key, doc_version, ai_index_mode, ai_summary, ai_summary_source, ai_summary_content_sha256, created_at, updated_at, last_opened_at`,
    hasExplicitSummarySha ? [...baseValues, params.aiSummaryContentSha256] : baseValues,
  );
  if (!row) {
    throw new Error('cloud_doc_insert_missing_returning_row');
  }
  return row;
}

export async function updateCloudDocMetadata(
  db: Database,
  params: {
    userId: string;
    nextOwnerUserId?: string;
    docId: string;
    name?: string;
    ext?: string;
    mimeType?: string;
    folderId?: string | null;
    hasFolderId?: boolean;
    expectedVersion?: number;
    aiIndexMode?: CloudDocAiIndexMode;
    aiSummary?: string;
    aiSummarySource?: CloudDocAiSummarySource;
  },
): Promise<CloudDocRow | null> {
  if (
    params.expectedVersion !== undefined
    && (!Number.isSafeInteger(params.expectedVersion) || params.expectedVersion < 1)
  ) {
    return null;
  }

  const now = Date.now();
  const assignments: string[] = [];
  const values: unknown[] = [];
  const pushSet = (col: string, val: unknown): void => {
    values.push(val);
    assignments.push(`${col} = $${values.length}`);
  };

  if (params.nextOwnerUserId !== undefined) pushSet('user_id', params.nextOwnerUserId);
  if (params.name !== undefined) pushSet('name', params.name);
  if (params.ext !== undefined) pushSet('ext', params.ext);
  if (params.mimeType !== undefined) pushSet('mime_type', params.mimeType);
  if (params.hasFolderId) pushSet('folder_id', params.folderId ?? null);
  if (params.aiIndexMode !== undefined) pushSet('ai_index_mode', normalizeCloudDocAiIndexMode(params.aiIndexMode));
  if (params.aiSummary !== undefined) {
    const cleanSummary = sanitizeCloudDocAiSummary(params.aiSummary);
    pushSet('ai_summary', cleanSummary);
    const summaryIdx = values.length;
    pushSet('ai_summary_source', normalizeCloudDocAiSummarySource(params.aiSummarySource ?? 'manual'));
    assignments.push(
      `ai_summary_content_sha256 = CASE WHEN $${summaryIdx} <> '' THEN content_sha256 ELSE NULL END`,
      cleanSummary ? 'ai_summary_error = NULL' : "ai_summary_error = 'cleared'",
    );
  }
  if (params.aiSummary !== undefined || params.aiSummarySource !== undefined) {
    // Fence off any in-flight auto/on-demand summary claim so a concurrent completion cannot clobber user edits.
    assignments.push(
      'ai_summary_claimed_sha256 = NULL',
      'ai_summary_claimed_at = 0',
      'ai_summary_claim_token = NULL',
    );
  }
  pushSet('updated_at', now);

  values.push(params.docId);
  const idIdx = values.length;
  values.push(params.userId);
  const userIdx = values.length;

  let whereClause = `id = $${idIdx} AND user_id = $${userIdx}`;
  if (params.expectedVersion !== undefined) {
    values.push(params.expectedVersion);
    whereClause += ` AND doc_version = $${values.length}`;
  }

  return db.queryOne<CloudDocRow>(
    `UPDATE cloud_docs
     SET ${assignments.join(', ')}
     WHERE ${whereClause}
     RETURNING id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
       storage_key, doc_version, ai_index_mode, ai_summary, ai_summary_source, ai_summary_content_sha256,
       ai_summary_claimed_sha256, ai_summary_claimed_at, ai_summary_claim_token, ai_summary_error,
       created_at, updated_at, last_opened_at`,
    values,
  );
}

function appendCommitAutoAiSummaryAssignments(
  assignments: string[],
  values: unknown[],
  autoAiSummary: string | undefined,
): void {
  if (autoAiSummary === undefined) return;
  values.push(sanitizeCloudDocAutoAiSummary(autoAiSummary));
  const summaryIdx = values.length;
  // Preserve verified model summaries when content SHA ($3) is unchanged; refresh heuristic fallback only on content change or missing verified summary.
  assignments.push(
    `ai_summary = CASE WHEN ai_summary_source = 'auto' AND (content_sha256 IS DISTINCT FROM $3 OR ai_summary_content_sha256 IS DISTINCT FROM $3 OR COALESCE(BTRIM(ai_summary), '') = '') THEN $${summaryIdx} ELSE ai_summary END`,
  );
  assignments.push(
    `ai_summary_content_sha256 = CASE WHEN ai_summary_source = 'auto' AND content_sha256 IS DISTINCT FROM $3 THEN NULL ELSE ai_summary_content_sha256 END`,
    `ai_summary_error = CASE WHEN content_sha256 IS DISTINCT FROM $3 THEN NULL ELSE ai_summary_error END`,
  );
}

export type CommitCloudDocResult =
  | { status: 'committed'; doc: CloudDocRow }
  | { status: 'conflict' };

export async function commitCloudDocContent(
  db: Database,
  params: {
    docId: string;
    userId: string;
    expectedVersion: number;
    bumpVersion: boolean;
    newStorageKey: string;
    sizeBytes: number;
    contentSha256: string;
    name?: string;
    ext?: string;
    mimeType?: string;
    folderId?: string | null;
    hasFolderId?: boolean;
    autoAiSummary?: string;
  },
): Promise<CommitCloudDocResult> {
  const nextVersion = params.bumpVersion ? params.expectedVersion + 1 : params.expectedVersion;
  const now = Date.now();
  const values: unknown[] = [
    params.newStorageKey,
    params.sizeBytes,
    params.contentSha256,
    nextVersion,
    now,
    params.docId,
    params.userId,
    params.expectedVersion,
  ];
  const assignments = [
    'storage_key = $1',
    'size_bytes = $2',
    'content_sha256 = $3',
    'doc_version = $4',
    'updated_at = $5',
  ];
  if (params.name !== undefined) {
    values.push(params.name);
    assignments.push(`name = $${values.length}`);
  }
  if (params.ext !== undefined) {
    values.push(params.ext);
    assignments.push(`ext = $${values.length}`);
  }
  if (params.mimeType !== undefined) {
    values.push(params.mimeType);
    assignments.push(`mime_type = $${values.length}`);
  }
  if (params.hasFolderId === true) {
    values.push(params.folderId ?? null);
    assignments.push(`folder_id = $${values.length}`);
  }
  appendCommitAutoAiSummaryAssignments(assignments, values, params.autoAiSummary);

  const row = await db.queryOne<CloudDocRow>(
    `UPDATE cloud_docs
     SET ${assignments.join(', ')}
     WHERE id = $6 AND user_id = $7 AND doc_version = $8
     RETURNING id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
       storage_key, doc_version, ai_index_mode, ai_summary, ai_summary_source, ai_summary_content_sha256, created_at, updated_at, last_opened_at`,
    values,
  );
  if (!row) return { status: 'conflict' };
  return { status: 'committed', doc: row };
}

export async function touchCloudDocOpened(
  db: Database,
  docId: string,
): Promise<void> {
  const now = Date.now();
  await db.execute(
    `UPDATE cloud_docs SET last_opened_at = $1 WHERE id = $2`,
    [now, docId],
  );
}

export interface DeletedCloudDocRecordResult {
  doc: CloudDocRow;
  activeShares: CloudDocShareRow[];
}

export async function deleteCloudDocRecordInTx(
  tx: Database,
  docId: string,
  userId: string,
): Promise<DeletedCloudDocRecordResult | null> {
  const existing = await getCloudDocByIdForUpdate(tx, docId);
  if (!existing || existing.user_id !== userId) return null;
  const activeShares = await getActiveSharesByTarget(tx, 'doc', docId);
  await tx.execute(`DELETE FROM recent_documents WHERE cloud_doc_id = $1`, [docId]);
  await tx.execute(`DELETE FROM cloud_doc_shares WHERE target_kind = 'doc' AND target_id = $1`, [docId]);
  await tx.execute(`DELETE FROM cloud_docs WHERE id = $1 AND user_id = $2`, [docId, userId]);
  return { doc: existing, activeShares };
}

export async function deleteCloudDocRecord(
  db: Database,
  docId: string,
  userId: string,
): Promise<CloudDocRow | null> {
  const res = await runInTx(db, (tx) => deleteCloudDocRecordInTx(tx, docId, userId));
  return res?.doc ?? null;
}

// ── Recent Documents ──────────────────────────────────────────────────────────

export interface UpsertRecentDocumentParams {
  userId: string;
  sourceKind: RecentDocumentSourceKind;
  serverId?: string | null;
  serverName?: string | null;
  sessionName?: string | null;
  filePath?: string | null;
  cloudDocId?: string | null;
  title: string;
  mimeType: string;
  openMode?: 'view' | 'edit';
  openedWithOnlyOffice?: boolean;
}

export async function upsertRecentDocument(
  db: Database,
  params: UpsertRecentDocumentParams,
): Promise<RecentDocumentRow | null> {
  const normFilePath = params.sourceKind === 'server_file'
    ? normalizeRecentFilePath(params.filePath)
    : null;
  const isMarkdown = isMarkdownFilePath(normFilePath, params.mimeType)
    || isMarkdownFilePath(params.title, params.mimeType);
  if (isMarkdown && !params.openedWithOnlyOffice) {
    return null;
  }
  const sourceKey = buildRecentDocumentSourceKey({
    sourceKind: params.sourceKind,
    serverId: params.serverId,
    filePath: normFilePath,
    cloudDocId: params.cloudDocId,
  });
  if (!sourceKey) return null;

  const now = Date.now();
  const id = `rdoc_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const openMode: 'view' | 'edit' = params.openMode === 'view' ? 'view' : 'edit';
  const openedWithOnlyOffice = params.openedWithOnlyOffice === true;

  await db.execute(
    `INSERT INTO recent_documents (
       id, user_id, source_kind, source_key, server_id, server_name, session_name,
       file_path, cloud_doc_id, title, mime_type, open_mode, open_count, last_opened_at, created_at, opened_with_onlyoffice
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 1, $13, $14, $15)
     ON CONFLICT (user_id, source_key) DO UPDATE SET
       server_name = COALESCE(EXCLUDED.server_name, recent_documents.server_name),
       session_name = COALESCE(EXCLUDED.session_name, recent_documents.session_name),
       title = EXCLUDED.title,
       mime_type = EXCLUDED.mime_type,
       open_mode = EXCLUDED.open_mode,
       open_count = recent_documents.open_count + 1,
       last_opened_at = EXCLUDED.last_opened_at,
       opened_with_onlyoffice = recent_documents.opened_with_onlyoffice OR EXCLUDED.opened_with_onlyoffice`,
    [
      id,
      params.userId,
      params.sourceKind,
      sourceKey,
      params.sourceKind === 'server_file' ? (params.serverId ?? null) : null,
      params.serverName ?? null,
      params.sessionName ?? null,
      normFilePath,
      params.sourceKind === 'cloud_doc' ? (params.cloudDocId ?? null) : null,
      params.title,
      params.mimeType,
      openMode,
      now,
      now,
      openedWithOnlyOffice,
    ],
  );

  return db.queryOne<RecentDocumentRow>(
    `SELECT id, user_id, source_kind, source_key, server_id, server_name, session_name,
            file_path, cloud_doc_id, title, mime_type, open_mode, open_count, opened_with_onlyoffice, last_opened_at, created_at
     FROM recent_documents
     WHERE user_id = $1 AND source_key = $2`,
    [params.userId, sourceKey],
  );
}

export async function listRecentDocumentsRaw(
  db: Database,
  userId: string,
  limit = CLOUD_DOCS_RECENT_DEFAULT_LIMIT,
): Promise<RecentDocumentRow[]> {
  const clamped = clampIntLimit(limit, CLOUD_DOCS_RECENT_DEFAULT_LIMIT, 1, CLOUD_DOCS_RECENT_MAX_LIMIT);
  // Read-side eligibility guard (before ORDER BY / LIMIT): if an older server pod
  // writes an unverified Markdown entry (opened_with_onlyoffice = FALSE) after
  // migration 108 ran, exclude it here so it never resurfaces or consumes slots.
  return db.query<RecentDocumentRow>(
    `SELECT id, user_id, source_kind, source_key, server_id, server_name, session_name,
            file_path, cloud_doc_id, title, mime_type, open_mode, open_count, opened_with_onlyoffice, last_opened_at, created_at
     FROM recent_documents
     WHERE user_id = $1
       AND (
         opened_with_onlyoffice = TRUE
         OR NOT (
           LOWER(TRIM(COALESCE(file_path, ''))) LIKE '%.md'
           OR LOWER(TRIM(COALESCE(title, ''))) LIKE '%.md'
           OR LOWER(TRIM(COALESCE(mime_type, ''))) = 'text/markdown'
           OR LOWER(TRIM(COALESCE(mime_type, ''))) LIKE 'text/markdown;%'
           OR LOWER(TRIM(COALESCE(mime_type, ''))) LIKE 'text/markdown %'
         )
       )
     ORDER BY last_opened_at DESC, created_at DESC
     LIMIT $2`,
    [userId, clamped],
  );
}

export async function deleteRecentDocument(
  db: Database,
  userId: string,
  recentId: string,
): Promise<boolean> {
  const res = await db.execute(
    `DELETE FROM recent_documents WHERE id = $1 AND user_id = $2`,
    [recentId, userId],
  );
  return res.changes > 0;
}

// ── Cloud Doc Sharing & Real-Time Permission Resolution ───────────────────────

export interface CloudDocShareRow {
  id: string;
  target_kind: CloudDocShareTargetKind;
  target_id: string;
  share_mode: CloudDocShareMode;
  target_team_id: string | null;
  target_user_id: string | null;
  role: CloudDocShareRole;
  allow_download: boolean | number;
  created_by: string;
  created_at: number | string;
  updated_at: number | string;
  revoked_at: number | string | null;
}

interface UserStatusRow {
  id: string;
  status: string;
  username: string | null;
  display_name: string | null;
}

export type CloudDocAccessResult =
  | {
      allowed: true;
      isOwner: boolean;
      canManageShare: boolean;
      role: CloudDocShareRole;
      allowDownload: boolean;
      sharedVia: 'owner' | 'doc' | 'folder';
      sharedTeamName: string | null;
      ownerName: string | null;
      doc: CloudDocRow;
    }
  | {
      allowed: false;
      reason: 'not_found' | 'access_denied';
    };

export type CloudDocFolderAccessResult =
  | {
      allowed: true;
      isOwner: boolean;
      canManageShare: boolean;
      role: CloudDocShareRole;
      allowDownload: boolean;
      sharedTeamName: string | null;
      folder: CloudDocFolderRow;
    }
  | {
      allowed: false;
      reason: 'not_found' | 'access_denied';
    };

function pickGrantFromShares(
  shares: CloudDocShareRow[],
  userId: string,
  userTeamMap: ReadonlyMap<string, string>,
): { role: CloudDocShareRole; allowDownload: boolean; sharedTeamName: string | null } | null {
  const directUserShares = shares.filter(
    (s) => s.revoked_at === null && s.share_mode === 'user' && s.target_user_id === userId,
  );
  if (directUserShares.length > 0) {
    const role: CloudDocShareRole = directUserShares.some((s) => s.role === 'editor') ? 'editor' : 'viewer';
    const allowDownload = directUserShares.some((s) => Boolean(s.allow_download));
    return { role, allowDownload, sharedTeamName: null };
  }

  const teamShares = shares.filter(
    (s) => s.revoked_at === null && s.share_mode === 'team' && s.target_team_id && userTeamMap.has(s.target_team_id),
  );
  if (teamShares.length > 0) {
    const role: CloudDocShareRole = teamShares.some((s) => s.role === 'editor') ? 'editor' : 'viewer';
    const allowDownload = teamShares.some((s) => Boolean(s.allow_download));
    const firstTeamId = teamShares[0]?.target_team_id ?? null;
    const sharedTeamName = firstTeamId ? (userTeamMap.get(firstTeamId) ?? null) : null;
    return { role, allowDownload, sharedTeamName };
  }

  return null;
}

async function getUserTeamMap(db: Database, userId: string): Promise<Map<string, string>> {
  if (!isEffectiveTeamMembershipPluginActive()) {
    const teams = await listUserTeamsForCloudDocs(db, userId);
    return new Map(teams.map((t) => [t.id, t.name]));
  }
  const memberships = await resolveEffectiveTeamMemberships(db, userId);
  const map = new Map<string, string>();
  const missingNameIds: string[] = [];
  for (const membership of memberships) {
    if (membership.teamName) {
      map.set(membership.teamId, membership.teamName);
    } else {
      missingNameIds.push(membership.teamId);
    }
  }
  if (missingNameIds.length > 0) {
    const teamRows = await db.query<{ id: string; name: string }>(
      'SELECT id, name FROM teams WHERE id = ANY($1::text[])',
      [missingNameIds],
    );
    for (const row of teamRows) {
      if (row?.id) map.set(row.id, row.name ?? row.id);
    }
    for (const id of missingNameIds) {
      if (!map.has(id)) map.set(id, id);
    }
  }
  return map;
}

export async function listUserTeamsForCloudDocs(
  db: Database,
  userId: string,
): Promise<CloudDocTeamOption[]> {
  return db.query<CloudDocTeamOption>(
    `SELECT t.id, t.name, tm.role
     FROM teams t
     JOIN team_members tm ON tm.team_id = t.id
     WHERE tm.user_id = $1
     ORDER BY t.name ASC`,
    [userId],
  );
}

async function getActiveSharesByTarget(
  db: Database,
  targetKind: CloudDocShareTargetKind,
  targetId: string,
): Promise<CloudDocShareRow[]> {
  return db.query<CloudDocShareRow>(
    `SELECT id, target_kind, target_id, share_mode, target_team_id, target_user_id,
            role, allow_download, created_by, created_at, updated_at, revoked_at
     FROM cloud_doc_shares
     WHERE target_kind = $1 AND target_id = $2 AND revoked_at IS NULL
     ORDER BY created_at DESC`,
    [targetKind, targetId],
  );
}

export async function listCloudDocSharesForTarget(
  db: Database,
  targetKind: CloudDocShareTargetKind,
  targetId: string,
): Promise<CloudDocShareRecord[]> {
  const rows = await getActiveSharesByTarget(db, targetKind, targetId);
  const teamNameCache = new Map<string, string | null>();
  const userInfoCache = new Map<string, { name: string | null; username: string | null }>();

  const records: CloudDocShareRecord[] = [];
  for (const row of rows) {
    let targetTeamName: string | null = null;
    if (row.target_team_id) {
      if (!teamNameCache.has(row.target_team_id)) {
        const teamRow = await db.queryOne<{ name: string }>('SELECT name FROM teams WHERE id = $1', [row.target_team_id]);
        teamNameCache.set(row.target_team_id, teamRow?.name ?? null);
      }
      targetTeamName = teamNameCache.get(row.target_team_id) ?? null;
    }

    let targetUserName: string | null = null;
    let targetUserUsername: string | null = null;
    if (row.target_user_id) {
      if (!userInfoCache.has(row.target_user_id)) {
        const userRow = await db.queryOne<UserStatusRow>(
          'SELECT id, status, username, display_name FROM users WHERE id = $1',
          [row.target_user_id],
        );
        userInfoCache.set(row.target_user_id, {
          name: userRow?.display_name ?? userRow?.username ?? null,
          username: userRow?.username ?? null,
        });
      }
      const info = userInfoCache.get(row.target_user_id);
      targetUserName = info?.name ?? null;
      targetUserUsername = info?.username ?? null;
    }

    records.push({
      id: row.id,
      targetKind: row.target_kind,
      targetId: row.target_id,
      shareMode: row.share_mode,
      targetTeamId: row.target_team_id,
      targetTeamName,
      targetUserId: row.target_user_id,
      targetUserName,
      targetUserUsername,
      role: row.role,
      allowDownload: Boolean(row.allow_download),
      createdBy: row.created_by,
      createdAt: toNum(row.created_at),
      updatedAt: toNum(row.updated_at),
    });
  }
  return records;
}

export interface CloudDocShareUpsertMutationResult {
  share: CloudDocShareRecord;
  changeKind: 'grant' | 'update' | null;
  previousRole: CloudDocShareRole | null;
  previousAllowDownload: boolean | null;
}

export async function upsertCloudDocShareWithChange(
  db: Database,
  params: {
    targetKind: CloudDocShareTargetKind;
    targetId: string;
    shareMode: CloudDocShareMode;
    targetTeamId?: string | null;
    targetUserId?: string | null;
    role: CloudDocShareRole;
    allowDownload: boolean;
    createdBy: string;
  },
): Promise<CloudDocShareUpsertMutationResult> {
  const now = Date.now();
  const targetTeamId = params.shareMode === 'team' ? (params.targetTeamId ?? null) : null;
  const targetUserId = params.shareMode === 'user' ? (params.targetUserId ?? null) : null;

  const existing = params.shareMode === 'team'
    ? await db.queryOne<CloudDocShareRow>(
        `SELECT id, target_kind, target_id, share_mode, target_team_id, target_user_id,
                role, allow_download, created_by, created_at, updated_at, revoked_at
         FROM cloud_doc_shares
         WHERE target_kind = $1 AND target_id = $2 AND share_mode = 'team' AND target_team_id = $3 AND revoked_at IS NULL`,
        [params.targetKind, params.targetId, targetTeamId],
      )
    : await db.queryOne<CloudDocShareRow>(
        `SELECT id, target_kind, target_id, share_mode, target_team_id, target_user_id,
                role, allow_download, created_by, created_at, updated_at, revoked_at
         FROM cloud_doc_shares
         WHERE target_kind = $1 AND target_id = $2 AND share_mode = 'user' AND target_user_id = $3 AND revoked_at IS NULL`,
        [params.targetKind, params.targetId, targetUserId],
      );

  let shareId: string;
  let changeKind: 'grant' | 'update' | null;
  let previousRole: CloudDocShareRole | null = null;
  let previousAllowDownload: boolean | null = null;

  if (existing) {
    shareId = existing.id;
    previousRole = existing.role;
    previousAllowDownload = Boolean(existing.allow_download);
    // Preserve OSS upsert semantics (always refresh updated_at on repeat POST) while
    // suppressing onCloudDocShareChangedInTx when role and allowDownload are both unchanged.
    changeKind =
      previousRole === params.role && previousAllowDownload === params.allowDownload
        ? null
        : 'update';
    await db.execute(
      `UPDATE cloud_doc_shares
       SET role = $1, allow_download = $2, updated_at = $3
       WHERE id = $4`,
      [params.role, params.allowDownload, now, shareId],
    );
  } else {
    changeKind = 'grant';
    shareId = `cds_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    await db.execute(
      `INSERT INTO cloud_doc_shares (
         id, target_kind, target_id, share_mode, target_team_id, target_user_id,
         role, allow_download, created_by, created_at, updated_at, revoked_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NULL)`,
      [
        shareId,
        params.targetKind,
        params.targetId,
        params.shareMode,
        targetTeamId,
        targetUserId,
        params.role,
        params.allowDownload,
        params.createdBy,
        now,
        now,
      ],
    );
  }

  const all = await listCloudDocSharesForTarget(db, params.targetKind, params.targetId);
  const found = all.find((s) => s.id === shareId);
  if (!found) {
    throw new Error('Failed to load saved cloud_doc_share');
  }
  return {
    share: found,
    changeKind,
    previousRole,
    previousAllowDownload,
  };
}

export async function upsertCloudDocShare(
  db: Database,
  params: {
    targetKind: CloudDocShareTargetKind;
    targetId: string;
    shareMode: CloudDocShareMode;
    targetTeamId?: string | null;
    targetUserId?: string | null;
    role: CloudDocShareRole;
    allowDownload: boolean;
    createdBy: string;
  },
): Promise<CloudDocShareRecord> {
  return runInTx(db, async (tx) => {
    // Parent-before-share lock ordering: matches DELETE/POST share routes and subscribe FOR SHARE chain.
    if (params.targetKind === 'doc') {
      await getCloudDocByIdForUpdate(tx, params.targetId);
    } else {
      await getCloudDocFolderByIdForUpdate(tx, params.targetId);
    }
    const result = await upsertCloudDocShareWithChange(tx, params);
    return result.share;
  });
}

export async function getCloudDocShareById(
  db: Database,
  shareId: string,
): Promise<CloudDocShareRow | null> {
  return db.queryOne<CloudDocShareRow>(
    `SELECT id, target_kind, target_id, share_mode, target_team_id, target_user_id,
            role, allow_download, created_by, created_at, updated_at, revoked_at
     FROM cloud_doc_shares
     WHERE id = $1`,
    [shareId],
  );
}

export async function revokeCloudDocShare(
  db: Database,
  params: { shareId: string; ownerUserId?: string; createdBy?: string },
): Promise<boolean> {
  const actorOwnerId = params.ownerUserId ?? params.createdBy;
  if (!actorOwnerId) {
    return false;
  }
  return runInTx(db, async (tx) => {
    const existing = await getCloudDocShareById(tx, params.shareId);
    if (!existing || existing.revoked_at !== null) {
      return false;
    }
    // Parent-before-share lock ordering: serializes revoke with concurrent subscribe FOR SHARE chain,
    // and authorizes against the locked target's current owner (keeping created_by strictly historical).
    let currentTargetOwnerId: string | null = null;
    if (existing.target_kind === 'doc') {
      const doc = await getCloudDocByIdForUpdate(tx, existing.target_id);
      currentTargetOwnerId = doc?.user_id ?? null;
    } else {
      const folder = await getCloudDocFolderByIdForUpdate(tx, existing.target_id);
      currentTargetOwnerId = folder?.user_id ?? null;
    }
    if (!currentTargetOwnerId || currentTargetOwnerId !== actorOwnerId) {
      return false;
    }
    const now = Date.now();
    const res = await tx.execute(
      `UPDATE cloud_doc_shares
       SET revoked_at = $1, updated_at = $2
       WHERE id = $3 AND revoked_at IS NULL`,
      [now, now, params.shareId],
    );
    return res.changes > 0;
  });
}

export async function listCloudDocIdsForShareTarget(
  db: Database,
  targetKind: CloudDocShareTargetKind,
  targetId: string,
): Promise<string[]> {
  if (targetKind === 'doc') {
    return [targetId];
  }
  const ownerRow = await db.queryOne<{ user_id: string }>(
    `SELECT user_id FROM cloud_doc_folders WHERE id = $1`,
    [targetId],
  );
  if (!ownerRow) return [];
  const allFolders = await db.query<{ id: string; parent_id: string | null }>(
    `SELECT id, parent_id FROM cloud_doc_folders WHERE user_id = $1`,
    [ownerRow.user_id],
  );
  const childrenByParent = new Map<string, string[]>();
  for (const row of allFolders) {
    if (!row.parent_id) continue;
    const list = childrenByParent.get(row.parent_id) ?? [];
    list.push(row.id);
    childrenByParent.set(row.parent_id, list);
  }
  const subtreeIds = new Set<string>([targetId]);
  const queue = [targetId];
  for (let qIdx = 0; qIdx < queue.length; qIdx += 1) {
    const cur = queue[qIdx]!;
    for (const childId of childrenByParent.get(cur) ?? []) {
      if (!subtreeIds.has(childId)) {
        subtreeIds.add(childId);
        queue.push(childId);
      }
    }
  }
  const docIds: string[] = [];
  const subtreeList = [...subtreeIds];
  for (let i = 0; i < subtreeList.length; i += 1000) {
    const chunk = subtreeList.slice(i, i + 1000);
    const docRows = await db.query<{ id: string }>(
      `SELECT id FROM cloud_docs WHERE user_id = $1 AND folder_id = ANY($2::text[])`,
      [ownerRow.user_id, chunk],
    );
    for (const d of docRows) docIds.push(d.id);
  }
  return docIds;
}

/**
 * Collect the owner, optional actor, and any active direct/ancestor/team share
 * recipients whose `/api/cloud-docs/skill-index` output may be affected by a
 * Cloud Doc or folder mutation.
 */
export async function listCloudDocSkillIndexRecipientUserIds(
  db: Database,
  params: {
    ownerUserId: string;
    actorUserId?: string | null;
    docIds?: readonly string[];
    folderIds?: readonly string[];
    extraUserIds?: readonly string[];
    extraTeamIds?: readonly string[];
  },
): Promise<string[]> {
  const userIds = new Set<string>();
  const addUser = (uid: string | null | undefined) => {
    const clean = uid?.trim();
    if (clean) userIds.add(clean);
  };
  addUser(params.ownerUserId);
  addUser(params.actorUserId);
  for (const uid of params.extraUserIds ?? []) addUser(uid);

  const teamIds = new Set<string>();
  for (const tid of params.extraTeamIds ?? []) {
    const clean = tid?.trim();
    if (clean) teamIds.add(clean);
  }

  const cleanDocIds = [...new Set((params.docIds ?? []).map((id) => id.trim()).filter(Boolean))];
  const seedFolderIds = [...new Set((params.folderIds ?? []).map((id) => id.trim()).filter(Boolean))];
  const expandedFolderIds = new Set<string>(seedFolderIds);
  const descendantFolderIds = new Set<string>(seedFolderIds);

  if (seedFolderIds.length > 0 && params.ownerUserId.trim()) {
    const allFolders = await listCloudDocFolders(db, params.ownerUserId.trim()).catch(() => []);
    const parentById = new Map<string, string | null>();
    const childrenByParent = new Map<string, string[]>();
    for (const f of allFolders) {
      parentById.set(f.id, f.parentId);
      if (f.parentId) {
        const list = childrenByParent.get(f.parentId) ?? [];
        list.push(f.id);
        childrenByParent.set(f.parentId, list);
      }
    }
    // Walk ancestors (inherited shares) and descendants (folder subtree skill inheritance & direct descendant doc shares).
    for (const startId of seedFolderIds) {
      let cur: string | null | undefined = startId;
      let hops = 0;
      while (cur && hops < 64) {
        expandedFolderIds.add(cur);
        cur = parentById.get(cur) ?? null;
        hops += 1;
      }
      const queue = [startId];
      for (let qIdx = 0; qIdx < queue.length; qIdx += 1) {
        const next = queue[qIdx]!;
        for (const childId of childrenByParent.get(next) ?? []) {
          if (!descendantFolderIds.has(childId)) {
            descendantFolderIds.add(childId);
          }
          if (!expandedFolderIds.has(childId)) {
            expandedFolderIds.add(childId);
            queue.push(childId);
          }
        }
      }
    }
  }

  const docIdSet = new Set<string>(cleanDocIds);
  if (descendantFolderIds.size > 0 && params.ownerUserId.trim()) {
    const descList = [...descendantFolderIds];
    for (let i = 0; i < descList.length; i += 1000) {
      const chunk = descList.slice(i, i + 1000);
      const descDocRows = await db.query<{ id: string }>(
        `SELECT id FROM cloud_docs WHERE user_id = $1 AND folder_id = ANY($2::text[])`,
        [params.ownerUserId.trim(), chunk],
      ).catch(() => []);
      for (const row of descDocRows) {
        if (typeof row?.id === 'string' && row.id) docIdSet.add(row.id);
      }
    }
  }

  const folderIdList = [...expandedFolderIds];
  const docIdList = [...docIdSet];
  const shareRows: Array<{
    share_mode: CloudDocShareMode;
    target_team_id: string | null;
    target_user_id: string | null;
  }> = [];
  for (let i = 0; i < Math.max(docIdList.length, folderIdList.length); i += 1000) {
    const docChunk = docIdList.slice(i, i + 1000);
    const folderChunk = folderIdList.slice(i, i + 1000);
    if (docChunk.length === 0 && folderChunk.length === 0) break;
    const rows = await db.query<{
      share_mode: CloudDocShareMode;
      target_team_id: string | null;
      target_user_id: string | null;
    }>(
      `SELECT share_mode, target_team_id, target_user_id
       FROM cloud_doc_shares
       WHERE revoked_at IS NULL
         AND (
           (target_kind = 'doc' AND target_id = ANY($1::text[]))
           OR (target_kind = 'folder' AND target_id = ANY($2::text[]))
         )`,
      [docChunk, folderChunk],
    ).catch(() => []);
    for (const row of rows) shareRows.push(row);
  }

  for (const share of shareRows) {
    if (share.share_mode === 'user' && share.target_user_id) {
      addUser(share.target_user_id);
    } else if (share.share_mode === 'team' && share.target_team_id) {
      teamIds.add(share.target_team_id);
    }
  }

  if (teamIds.size > 0) {
    const teamMemberRows = await db.query<{ user_id: string }>(
      `SELECT DISTINCT user_id FROM team_members WHERE team_id = ANY($1::text[])`,
      [[...teamIds]],
    ).catch(() => []);
    for (const row of teamMemberRows) {
      addUser(row.user_id);
    }
  }

  return [...userIds];
}

export function formatCloudDocOwnerName(
  user: Pick<UserStatusRow, 'id' | 'username' | 'display_name'>,
): string {
  return user.display_name || user.username || user.id;
}

function pickHighestRole(a: CloudDocShareRole, b: CloudDocShareRole): CloudDocShareRole {
  return a === 'editor' || b === 'editor' ? 'editor' : 'viewer';
}

function mergeExplicitAndExtraGrant(
  explicit: { role: CloudDocShareRole; allowDownload: boolean; sharedTeamName: string | null } | null,
  extra: EnterpriseCloudDocExtraGrantSingle | null,
  explicitVia: 'doc' | 'folder',
): {
  role: CloudDocShareRole;
  allowDownload: boolean;
  sharedTeamName: string | null;
  sharedVia: 'doc' | 'folder';
} | null {
  if (!explicit && !extra) return null;
  if (explicit && !extra) {
    return { ...explicit, sharedVia: explicitVia };
  }
  if (!explicit && extra) {
    return {
      role: extra.role,
      allowDownload: extra.allowDownload ?? true,
      sharedTeamName: extra.sharedTeamName ?? null,
      sharedVia: 'doc',
    };
  }
  return {
    role: pickHighestRole(explicit!.role, extra!.role),
    allowDownload: explicit!.allowDownload || extra!.allowDownload === true,
    sharedTeamName: explicit!.sharedTeamName ?? extra!.sharedTeamName ?? null,
    sharedVia: explicitVia,
  };
}

/**
 * Acquire FOR SHARE row locks in strict top-down parent-before-child-before-doc order
 * (`topmost ancestor folder -> ... -> immediate parent folder -> doc`) matching Unit D's
 * parent-first share/delete lock hierarchy. Returns `'retry'` if the doc's folder or any
 * ancestor link mutated while locking so the caller rolls back and retries cleanly.
 */
export async function lockCloudDocReadAclChainInTx(
  tx: Database,
  docId: string,
): Promise<'locked' | 'missing' | 'retry'> {
  const initialDoc = await getCloudDocById(tx, docId);
  if (!initialDoc) return 'missing';

  const bottomUp: Array<{ id: string; parentId: string | null }> = [];
  let curFolderId = initialDoc.folder_id;
  const visited = new Set<string>();
  while (curFolderId && !visited.has(curFolderId) && visited.size < CLOUD_DOC_SHARE_ANCESTOR_MAX_DEPTH) {
    visited.add(curFolderId);
    const folder = await getCloudDocFolderById(tx, initialDoc.user_id, curFolderId);
    if (!folder) break;
    bottomUp.push({ id: folder.id, parentId: folder.parent_id });
    curFolderId = folder.parent_id;
  }

  for (let i = bottomUp.length - 1; i >= 0; i -= 1) {
    const expected = bottomUp[i]!;
    const lockedFolder = await tx.queryOne<{ id: string; user_id: string; parent_id: string | null }>(
      `SELECT id, user_id, parent_id
       FROM cloud_doc_folders
       WHERE id = $1
       FOR SHARE`,
      [expected.id],
    );
    if (
      !lockedFolder
      || lockedFolder.user_id !== initialDoc.user_id
      || lockedFolder.parent_id !== expected.parentId
    ) {
      return 'retry';
    }
  }

  const lockedDoc = await tx.queryOne<{ id: string; user_id: string; folder_id: string | null }>(
    `SELECT id, user_id, folder_id
     FROM cloud_docs
     WHERE id = $1
     FOR SHARE`,
    [docId],
  );
  if (!lockedDoc) return 'missing';
  if (lockedDoc.user_id !== initialDoc.user_id || lockedDoc.folder_id !== initialDoc.folder_id) {
    return 'retry';
  }
  return 'locked';
}

interface CloudDocBatchAccessCaches {
  actingUser: UserStatusRow | null | undefined;
  userTeamMap: Map<string, string>;
  ownersById: Map<string, UserStatusRow | null>;
  foldersByKey: Map<string, CloudDocFolderRow | null>;
  folderSharesById: Map<string, CloudDocShareRow[]>;
}

async function evaluateCloudDocAccessWithCaches(
  db: Database,
  docId: string,
  userId: string,
  caches?: CloudDocBatchAccessCaches,
): Promise<CloudDocAccessResult> {
  const doc = await getCloudDocById(db, docId);
  if (!doc) return { allowed: false, reason: 'not_found' };

  const actingUser = caches
    ? caches.actingUser
    : await db.queryOne<UserStatusRow>(
        'SELECT id, status, username, display_name FROM users WHERE id = $1',
        [userId],
      );
  if (!actingUser || actingUser.status !== 'active') {
    return { allowed: false, reason: 'access_denied' };
  }

  if (doc.user_id === userId) {
    return {
      allowed: true,
      isOwner: true,
      canManageShare: true,
      role: 'editor',
      allowDownload: true,
      sharedVia: 'owner',
      sharedTeamName: null,
      ownerName: formatCloudDocOwnerName(actingUser),
      doc,
    };
  }

  let ownerUser: UserStatusRow | null | undefined;
  if (caches?.ownersById.has(doc.user_id)) {
    ownerUser = caches.ownersById.get(doc.user_id);
  } else {
    ownerUser = await db.queryOne<UserStatusRow>(
      'SELECT id, status, username, display_name FROM users WHERE id = $1',
      [doc.user_id],
    );
    caches?.ownersById.set(doc.user_id, ownerUser ?? null);
  }
  if (!ownerUser || ownerUser.status !== 'active') {
    return { allowed: false, reason: 'access_denied' };
  }
  const ownerName = formatCloudDocOwnerName(ownerUser);

  const userTeamMap = caches ? caches.userTeamMap : await getUserTeamMap(db, userId);

  let explicitGrant: { role: CloudDocShareRole; allowDownload: boolean; sharedTeamName: string | null } | null = null;
  let explicitVia: 'doc' | 'folder' = 'doc';

  // 1. Doc-level share strictly overrides any ancestor folder share
  const docShares = await getActiveSharesByTarget(db, 'doc', doc.id);
  const docGrant = pickGrantFromShares(docShares, userId, userTeamMap);
  if (docGrant) {
    explicitGrant = docGrant;
    explicitVia = 'doc';
  } else {
    // 2. Walk ancestor folders (nearest folder wins, bounded by shared ACL depth cap)
    let curFolderId = doc.folder_id;
    const visited = new Set<string>();
    while (curFolderId && !visited.has(curFolderId) && visited.size < CLOUD_DOC_SHARE_ANCESTOR_MAX_DEPTH) {
      visited.add(curFolderId);
      const folderCacheKey = `${doc.user_id}:${curFolderId}`;
      let folder: CloudDocFolderRow | null | undefined;
      if (caches?.foldersByKey.has(folderCacheKey)) {
        folder = caches.foldersByKey.get(folderCacheKey);
      } else {
        folder = await getCloudDocFolderById(db, doc.user_id, curFolderId);
        caches?.foldersByKey.set(folderCacheKey, folder ?? null);
      }
      if (!folder) break;
      let folderShares: CloudDocShareRow[];
      if (caches?.folderSharesById.has(folder.id)) {
        folderShares = caches.folderSharesById.get(folder.id) ?? [];
      } else {
        folderShares = await getActiveSharesByTarget(db, 'folder', folder.id);
        caches?.folderSharesById.set(folder.id, folderShares);
      }
      const folderGrant = pickGrantFromShares(folderShares, userId, userTeamMap);
      if (folderGrant) {
        explicitGrant = folderGrant;
        explicitVia = 'folder';
        break;
      }
      curFolderId = folder.parent_id;
    }
  }

  const plugin = getLoadedEnterpriseServerPlugin();
  const extraGrant = plugin?.resolveCloudDocExtraGrant
    ? await plugin.resolveCloudDocExtraGrant(db, {
        docId: doc.id,
        ownerUserId: doc.user_id,
        userId,
      })
    : null;

  const merged = mergeExplicitAndExtraGrant(explicitGrant, extraGrant, explicitVia);
  if (!merged) {
    return { allowed: false, reason: 'access_denied' };
  }

  return {
    allowed: true,
    isOwner: false,
    canManageShare: false,
    role: merged.role,
    allowDownload: merged.allowDownload,
    sharedVia: merged.sharedVia,
    sharedTeamName: merged.sharedTeamName,
    ownerName,
    doc,
  };
}

export async function resolveCloudDocAccess(
  db: Database,
  docId: string,
  userId: string,
): Promise<CloudDocAccessResult> {
  return evaluateCloudDocAccessWithCaches(db, docId, userId);
}

/**
 * Evaluate exact CloudDoc read eligibility across a batch of candidate docIds
 * using the canonical `resolveCloudDocAccess` rules (not skill-index display truncation).
 */
export async function resolveCloudDocsBatchAccess(
  db: Database,
  docIds: readonly string[],
  userId: string,
): Promise<Set<string>> {
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const raw of docIds) {
    const clean = typeof raw === 'string' ? raw.trim() : '';
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    uniqueIds.push(clean);
  }
  const allowed = new Set<string>();
  if (uniqueIds.length === 0) return allowed;

  const actingUser = await db.queryOne<UserStatusRow>(
    'SELECT id, status, username, display_name FROM users WHERE id = $1',
    [userId],
  );
  if (!actingUser || actingUser.status !== 'active') {
    return allowed;
  }
  const userTeamMap = await getUserTeamMap(db, userId);
  const caches: CloudDocBatchAccessCaches = {
    actingUser,
    userTeamMap,
    ownersById: new Map(),
    foldersByKey: new Map(),
    folderSharesById: new Map(),
  };

  for (const docId of uniqueIds) {
    const access = await evaluateCloudDocAccessWithCaches(db, docId, userId, caches);
    if (access.allowed) {
      allowed.add(docId);
    }
  }
  return allowed;
}

export async function resolveCloudDocFolderAccess(
  db: Database,
  folderId: string,
  userId: string,
): Promise<CloudDocFolderAccessResult> {
  const targetFolder = await getCloudDocFolderByIdAnyOwner(db, folderId);
  if (!targetFolder) return { allowed: false, reason: 'not_found' };

  const actingUser = await db.queryOne<UserStatusRow>(
    'SELECT id, status, username, display_name FROM users WHERE id = $1',
    [userId],
  );
  if (!actingUser || actingUser.status !== 'active') {
    return { allowed: false, reason: 'access_denied' };
  }

  if (targetFolder.user_id === userId) {
    return {
      allowed: true,
      isOwner: true,
      canManageShare: true,
      role: 'editor',
      allowDownload: true,
      sharedTeamName: null,
      folder: targetFolder,
    };
  }

  const ownerUser = await db.queryOne<UserStatusRow>(
    'SELECT id, status, username, display_name FROM users WHERE id = $1',
    [targetFolder.user_id],
  );
  if (!ownerUser || ownerUser.status !== 'active') {
    return { allowed: false, reason: 'access_denied' };
  }

  const userTeamMap = await getUserTeamMap(db, userId);

  let curId: string | null = targetFolder.id;
  const visited = new Set<string>();
  while (curId && !visited.has(curId) && visited.size < CLOUD_DOC_SHARE_ANCESTOR_MAX_DEPTH) {
    visited.add(curId);
    const folder: CloudDocFolderRow | null = curId === targetFolder.id
      ? targetFolder
      : await getCloudDocFolderById(db, targetFolder.user_id, curId);
    if (!folder) break;
    const shares = await getActiveSharesByTarget(db, 'folder', folder.id);
    const grant = pickGrantFromShares(shares, userId, userTeamMap);
    if (grant) {
      return {
        allowed: true,
        isOwner: false,
        canManageShare: false,
        role: grant.role,
        allowDownload: grant.allowDownload,
        sharedTeamName: grant.sharedTeamName,
        folder: targetFolder,
      };
    }
    curId = folder.parent_id;
  }

  return { allowed: false, reason: 'access_denied' };
}

async function listSharedCloudItemsInternal(
  db: Database,
  userId: string,
  options?: { folderId?: string | null; allFolders?: boolean; search?: string },
): Promise<{
  sharedFolders: SharedCloudFolderItem[];
  sharedDocs: SharedCloudDocItem[];
  ownerFolderMapsByOwner: Map<string, Map<string, CloudDocFolder>>;
}> {
  const actingUser = await db.queryOne<UserStatusRow>(
    'SELECT id, status, username, display_name FROM users WHERE id = $1',
    [userId],
  );
  if (!actingUser || actingUser.status !== 'active') {
    return { sharedFolders: [], sharedDocs: [], ownerFolderMapsByOwner: new Map() };
  }

  const userTeamMap = await getUserTeamMap(db, userId);
  const teamIds = [...userTeamMap.keys()];
  const plugin = getLoadedEnterpriseServerPlugin();
  const [directUserShares, teamShares, extraGrants] = await Promise.all([
    db.query<CloudDocShareRow>(
      `SELECT id, target_kind, target_id, share_mode, target_team_id, target_user_id,
              role, allow_download, created_by, created_at, updated_at, revoked_at
       FROM cloud_doc_shares
       WHERE revoked_at IS NULL AND share_mode = 'user' AND target_user_id = $1`,
      [userId],
    ),
    teamIds.length > 0
      ? db.query<CloudDocShareRow>(
          `SELECT id, target_kind, target_id, share_mode, target_team_id, target_user_id,
                  role, allow_download, created_by, created_at, updated_at, revoked_at
           FROM cloud_doc_shares
           WHERE revoked_at IS NULL AND share_mode = 'team' AND target_team_id = ANY($1::text[])`,
          [teamIds],
        )
      : Promise.resolve([] as CloudDocShareRow[]),
    plugin?.listCloudDocExtraGrants
      ? plugin.listCloudDocExtraGrants(db, userId)
      : Promise.resolve([] as EnterpriseCloudDocExtraGrant[]),
  ]);

  const extraGrantByDocId = new Map<string, EnterpriseCloudDocExtraGrantSingle>();
  for (const eg of extraGrants) {
    if (!eg || !eg.docId) continue;
    const prev = extraGrantByDocId.get(eg.docId);
    if (!prev) {
      extraGrantByDocId.set(eg.docId, {
        role: eg.role,
        allowDownload: eg.allowDownload,
        sharedTeamName: eg.sharedTeamName,
      });
    } else {
      extraGrantByDocId.set(eg.docId, {
        role: pickHighestRole(prev.role, eg.role),
        allowDownload: (prev.allowDownload ?? true) || (eg.allowDownload ?? true),
        sharedTeamName: prev.sharedTeamName ?? eg.sharedTeamName ?? null,
      });
    }
  }

  const relevantShares = [...directUserShares, ...teamShares];
  if (relevantShares.length === 0 && extraGrantByDocId.size === 0) {
    return { sharedFolders: [], sharedDocs: [], ownerFolderMapsByOwner: new Map() };
  }

  const sharesByTargetKey = new Map<string, CloudDocShareRow[]>();
  const directFolderIds = new Set<string>();
  const directDocIds = new Set<string>(extraGrantByDocId.keys());
  for (const s of relevantShares) {
    const key = `${s.target_kind}:${s.target_id}`;
    const list = sharesByTargetKey.get(key) ?? [];
    list.push(s);
    sharesByTargetKey.set(key, list);
    if (s.target_kind === 'folder') directFolderIds.add(s.target_id);
    if (s.target_kind === 'doc') directDocIds.add(s.target_id);
  }

  // Batch owner discovery across all directly shared folders and docs (no N+1 lookups)
  const [directFolderOwnerRows, directDocOwnerRows] = await Promise.all([
    directFolderIds.size > 0
      ? db.query<{ user_id: string }>(
          `SELECT DISTINCT user_id FROM cloud_doc_folders WHERE id = ANY($1::text[])`,
          [[...directFolderIds]],
        )
      : Promise.resolve([] as Array<{ user_id: string }>),
    directDocIds.size > 0
      ? db.query<{ user_id: string }>(
          `SELECT DISTINCT user_id FROM cloud_docs WHERE id = ANY($1::text[])`,
          [[...directDocIds]],
        )
      : Promise.resolve([] as Array<{ user_id: string }>),
  ]);

  const candidateOwnerIds = [...new Set([
    ...directFolderOwnerRows.map((r) => r.user_id),
    ...directDocOwnerRows.map((r) => r.user_id),
  ])].filter((ownerId) => ownerId !== userId); // Never return user's own items in Shared With Me

  if (candidateOwnerIds.length === 0) {
    return { sharedFolders: [], sharedDocs: [], ownerFolderMapsByOwner: new Map() };
  }

  const ownerRows = await db.query<UserStatusRow>(
    `SELECT id, status, username, display_name FROM users WHERE id = ANY($1::text[])`,
    [candidateOwnerIds],
  );
  const activeOwnerMap = new Map<string, UserStatusRow>();
  for (const owner of ownerRows) {
    if (owner.status === 'active') activeOwnerMap.set(owner.id, owner);
  }
  const activeOwnerIds = [...activeOwnerMap.keys()];
  if (activeOwnerIds.length === 0) {
    return { sharedFolders: [], sharedDocs: [], ownerFolderMapsByOwner: new Map() };
  }

  const [allOwnerFolders, allOwnerDocs] = await Promise.all([
    db.query<CloudDocFolderRow>(
      `SELECT id, user_id, parent_id, name, ai_index_mode, created_at, updated_at
       FROM cloud_doc_folders
       WHERE user_id = ANY($1::text[])
       ORDER BY name ASC`,
      [activeOwnerIds],
    ),
    db.query<CloudDocRow>(
      `SELECT id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
              storage_key, doc_version, ai_index_mode, ai_summary, ai_summary_source, ai_summary_content_sha256,
              created_at, updated_at, last_opened_at
       FROM cloud_docs
       WHERE user_id = ANY($1::text[])
       ORDER BY updated_at DESC, created_at DESC`,
      [activeOwnerIds],
    ),
  ]);

  const ownerFoldersCache = new Map<string, CloudDocFolderRow[]>();
  const ownerFolderMapsByOwner = new Map<string, Map<string, CloudDocFolder>>();
  for (const f of allOwnerFolders) {
    const list = ownerFoldersCache.get(f.user_id) ?? [];
    list.push(f);
    ownerFoldersCache.set(f.user_id, list);
    let ownerMap = ownerFolderMapsByOwner.get(f.user_id);
    if (!ownerMap) {
      ownerMap = new Map();
      ownerFolderMapsByOwner.set(f.user_id, ownerMap);
    }
    ownerMap.set(f.id, rowToCloudDocFolder(f));
  }
  const ownerDocsCache = new Map<string, CloudDocRow[]>();
  for (const d of allOwnerDocs) {
    const list = ownerDocsCache.get(d.user_id) ?? [];
    list.push(d);
    ownerDocsCache.set(d.user_id, list);
  }

  const allAccessibleFolders: SharedCloudFolderItem[] = [];
  const allAccessibleDocs: SharedCloudDocItem[] = [];

  for (const ownerId of activeOwnerIds) {
    const owner = activeOwnerMap.get(ownerId);
    if (!owner) continue;
    const ownerName = formatCloudDocOwnerName(owner);
    const ownerUsername = owner.username ?? null;
    const fRows = ownerFoldersCache.get(ownerId) ?? [];
    const dRows = ownerDocsCache.get(ownerId) ?? [];
    const fById = new Map(fRows.map((f) => [f.id, f]));

    const ownerFolderMap = ownerFolderMapsByOwner.get(ownerId) ?? new Map<string, CloudDocFolder>();
    const ownerEvalMemo = new Map<string, ReturnType<typeof evaluateCloudDocFolderSkillChain>>();

    const resolveFolderGrantFromLoaded = (folderId: string) => {
      let curId: string | null = folderId;
      const visited = new Set<string>();
      while (curId && !visited.has(curId) && visited.size < CLOUD_DOC_SHARE_ANCESTOR_MAX_DEPTH) {
        visited.add(curId);
        const shares = sharesByTargetKey.get(`folder:${curId}`) ?? [];
        const grant = pickGrantFromShares(shares, userId, userTeamMap);
        if (grant) return grant;
        curId = fById.get(curId)?.parent_id ?? null;
      }
      return null;
    };

    for (const f of fRows) {
      const grant = resolveFolderGrantFromLoaded(f.id);
      if (!grant) continue;
      const ancestorExcluded = f.parent_id
        ? evaluateCloudDocFolderSkillChain(f.parent_id, ownerFolderMap, (of) => of.parentId === null, ownerEvalMemo).excluded
        : false;
      allAccessibleFolders.push({
        ...rowToCloudDocFolder(f),
        role: grant.role,
        allowDownload: grant.allowDownload,
        ownerName,
        ownerUsername,
        sharedTeamName: grant.sharedTeamName,
        aiAncestorExcluded: ancestorExcluded,
      });
    }

    for (const d of dRows) {
      const docGrant = pickGrantFromShares(sharesByTargetKey.get(`doc:${d.id}`) ?? [], userId, userTeamMap);
      const folderGrant = d.folder_id ? resolveFolderGrantFromLoaded(d.folder_id) : null;
      const extraGrant = extraGrantByDocId.get(d.id) ?? null;
      const effectiveGrant = mergeExplicitAndExtraGrant(
        docGrant ?? folderGrant,
        extraGrant,
        docGrant ? 'doc' : 'folder',
      );
      if (!effectiveGrant) continue;
      const folderName = d.folder_id ? (fById.get(d.folder_id)?.name ?? null) : null;
      const ancestorExcluded = d.folder_id
        ? evaluateCloudDocFolderSkillChain(d.folder_id, ownerFolderMap, (of) => of.parentId === null, ownerEvalMemo).excluded
        : false;
      allAccessibleDocs.push({
        ...rowToCloudDocItem(d),
        role: effectiveGrant.role,
        allowDownload: effectiveGrant.allowDownload,
        ownerName,
        ownerUsername,
        sharedVia: effectiveGrant.sharedVia,
        sharedTeamName: effectiveGrant.sharedTeamName,
        folderName,
        aiAncestorExcluded: ancestorExcluded,
      });
    }
  }

  const accessibleFolderIds = new Set(allAccessibleFolders.map((f) => f.id));
  const search = options?.search?.trim().toLowerCase() ?? '';
  const filterByFolder = !options?.allFolders && options?.folderId !== undefined;
  const targetFolderId = options?.folderId ?? null;

  const sharedFolders = allAccessibleFolders.filter((f) => {
    if (filterByFolder) {
      if (targetFolderId === null) {
        if (f.parentId && accessibleFolderIds.has(f.parentId)) return false;
      } else if (f.parentId !== targetFolderId) {
        return false;
      }
    }
    if (search && !f.name.toLowerCase().includes(search)) return false;
    return true;
  });

  const sharedDocs = allAccessibleDocs.filter((d) => {
    if (filterByFolder) {
      if (targetFolderId === null) {
        if (d.folderId && accessibleFolderIds.has(d.folderId)) return false;
      } else if (d.folderId !== targetFolderId) {
        return false;
      }
    }
    if (search && !d.name.toLowerCase().includes(search)) return false;
    return true;
  });

  return { sharedFolders, sharedDocs, ownerFolderMapsByOwner };
}

export async function listSharedCloudItemsForUser(
  db: Database,
  userId: string,
  options?: { folderId?: string | null; allFolders?: boolean; search?: string },
): Promise<{ sharedFolders: SharedCloudFolderItem[]; sharedDocs: SharedCloudDocItem[] }> {
  const { sharedFolders, sharedDocs } = await listSharedCloudItemsInternal(db, userId, options);
  return { sharedFolders, sharedDocs };
}

export type MatchedSkillCandidate = CloudSkillDocIndexItem & {
  folderName: string | null;
  /** Internal mutually-accessible folder ID used for scoping even when display path is hidden. */
  internalFolderId?: string | null;
  /** True when the candidate matched via a personally-pinned ancestor folder. */
  includedByPinnedFolder?: boolean;
};

function isFolderChainPinned(
  folderId: string | null | undefined,
  folderMap: ReadonlyMap<string, { parentId: string | null; aiIndexMode?: CloudDocAiIndexMode }> | undefined,
): boolean {
  if (!folderId || !folderMap) return false;
  let cur: string | null = folderId;
  const visited = new Set<string>();
  while (cur && !visited.has(cur)) {
    visited.add(cur);
    const node = folderMap.get(cur);
    if (!node) break;
    if (normalizeCloudDocAiIndexMode(node.aiIndexMode) === 'pin') return true;
    cur = node.parentId ?? null;
  }
  return false;
}

export async function collectMatchedCloudSkillDocsForUser(
  db: Database,
  userId: string,
): Promise<MatchedSkillCandidate[]> {
  const actingUser = await db.queryOne<UserStatusRow>(
    'SELECT id, status, username, display_name FROM users WHERE id = $1',
    [userId],
  );
  if (!actingUser || actingUser.status !== 'active') {
    return [];
  }

  const [ownFolders, ownDocs, shared] = await Promise.all([
    listCloudDocFolders(db, userId),
    listCloudDocs(db, userId, { allFolders: true }),
    listSharedCloudItemsInternal(db, userId, { allFolders: true }),
  ]);

  const ownFolderMap = new Map(ownFolders.map((f) => [f.id, f]));
  const ownFolderEvalCache = new Map<string, ReturnType<typeof evaluateCloudDocFolderSkillChain>>();
  const getOwnFolderEval = (folderId: string) => evaluateCloudDocFolderSkillChain(
    folderId,
    ownFolderMap,
    (f) => f.parentId === null,
    ownFolderEvalCache,
  );

  const sharedFolderMap = new Map(shared.sharedFolders.map((f) => [f.id, f]));
  const sharedFolderEvalCache = new Map<string, ReturnType<typeof evaluateCloudDocFolderSkillChain>>();
  const getSharedFolderEval = (folderId: string) => evaluateCloudDocFolderSkillChain(
    folderId,
    sharedFolderMap,
    (f) => !f.parentId || !sharedFolderMap.has(f.parentId),
    sharedFolderEvalCache,
  );

  // Full owner folder-chain exclude check so unshared excluded ancestors block descendant pins / direct shares
  const ownerChainExcludedCache = new Map<string, boolean>();
  const isOwnerFolderChainExcluded = (ownerId: string, folderId: string | null): boolean => {
    if (!folderId) return false;
    const cacheKey = `${ownerId}:${folderId}`;
    const existing = ownerChainExcludedCache.get(cacheKey);
    if (existing !== undefined) return existing;
    const ownerFolderMap = shared.ownerFolderMapsByOwner.get(ownerId);
    const excluded = ownerFolderMap
      ? evaluateCloudDocFolderSkillChain(folderId, ownerFolderMap, (f) => f.parentId === null).excluded
      : false;
    ownerChainExcludedCache.set(cacheKey, excluded);
    return excluded;
  };

  const seenDocIds = new Set<string>();
  const matched: MatchedSkillCandidate[] = [];

  for (const doc of ownDocs) {
    if (seenDocIds.has(doc.id)) continue;
    const folderEval = doc.folderId ? getOwnFolderEval(doc.folderId) : null;
    if (!isCloudDocSkillDocIncluded(doc, folderEval)) continue;
    seenDocIds.add(doc.id);
    const docMode = normalizeCloudDocAiIndexMode(doc.aiIndexMode);
    const folder = doc.folderId ? ownFolderMap.get(doc.folderId) : undefined;
    matched.push({
      id: doc.id,
      name: doc.name,
      folderId: doc.folderId,
      internalFolderId: doc.folderId,
      folderPath: folderEval?.folderPath || null,
      folderName: folder?.name ?? null,
      summary: sanitizeCloudDocAiSummary(doc.aiSummary ?? ''),
      aiIndexMode: docMode,
      includedByPinnedFolder: isFolderChainPinned(doc.folderId, ownFolderMap),
      shared: false,
      ownerName: null,
      updatedAt: doc.updatedAt,
    });
  }

  for (const doc of shared.sharedDocs) {
    if (seenDocIds.has(doc.id)) continue;
    if (isOwnerFolderChainExcluded(doc.userId, doc.folderId)) continue;
    const folderEval = doc.folderId && sharedFolderMap.has(doc.folderId)
      ? getSharedFolderEval(doc.folderId)
      : null;
    if (!isCloudDocSkillDocIncluded(doc, folderEval)) continue;
    seenDocIds.add(doc.id);
    const docMode = normalizeCloudDocAiIndexMode(doc.aiIndexMode);
    const visibleFolder = doc.folderId ? sharedFolderMap.get(doc.folderId) : undefined;
    const ownerFolderMap = shared.ownerFolderMapsByOwner.get(doc.userId);
    matched.push({
      id: doc.id,
      name: doc.name,
      folderId: visibleFolder ? visibleFolder.id : null,
      internalFolderId: visibleFolder ? visibleFolder.id : null,
      // Display paths use only authorized/visible shared folders (never leak private ancestor names)
      folderPath: folderEval?.folderPath || null,
      folderName: visibleFolder?.name ?? null,
      summary: sanitizeCloudDocAiSummary(doc.aiSummary ?? ''),
      aiIndexMode: docMode,
      includedByPinnedFolder: isFolderChainPinned(doc.folderId, sharedFolderMap)
        || isFolderChainPinned(doc.folderId, ownerFolderMap),
      shared: true,
      ownerName: doc.ownerName,
      updatedAt: doc.updatedAt,
    });
  }

  matched.sort((a, b) => (
    (a.aiIndexMode === 'pin' ? 0 : 1) - (b.aiIndexMode === 'pin' ? 0 : 1)
    || (b.updatedAt - a.updatedAt)
    || a.name.localeCompare(b.name)
  ));

  return matched;
}

export function packMatchedSkillCandidates(matched: MatchedSkillCandidate[]): CloudSkillDocIndexResponse {
  return packCloudSkillDocsIndex({
    candidates: matched,
    stripCandidate: ({ folderName: _fn, internalFolderId: _ifid, includedByPinnedFolder: _ipf, ...rest }) => rest,
    buildOverflowFolders: (overflow) => {
      const byFolder = new Map<string, CloudSkillDocIndexFolderSummary>();
      for (const doc of overflow) {
        if (!doc.folderId) continue;
        const existing = byFolder.get(doc.folderId);
        if (existing) {
          existing.docCount += 1;
        } else {
          byFolder.set(doc.folderId, {
            id: doc.folderId,
            name: doc.folderName ?? doc.folderPath ?? doc.folderId,
            docCount: 1,
            shared: doc.shared,
            ownerName: doc.ownerName ?? null,
          });
        }
      }
      return [...byFolder.values()].sort((a, b) => (b.docCount - a.docCount) || a.name.localeCompare(b.name));
    },
  });
}

export function computeCloudSkillAudienceDigest(
  scope: 'private' | 'shared',
  userIds: readonly string[],
): string {
  const normalized = [...new Set(userIds.map((id) => id.trim()).filter(Boolean))].sort();
  const digest = createHash('sha256')
    .update(`${scope}\0${normalized.join(',')}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
  return `${scope}:${digest}`;
}

export async function listCloudSkillDocsIndex(
  db: Database,
  userId: string,
): Promise<CloudSkillDocIndexResponse> {
  const matched = await collectMatchedCloudSkillDocsForUser(db, userId);
  return packMatchedSkillCandidates(matched);
}

/**
 * Compute the mutually authorized skill-doc index shared by EVERY active user in a
 * shared session/host (`ownerUserId`, `actingUserId`, and all `collaboratorUserIds`).
 * Used for shared persistent threads so actor-private summaries or private folder names
 * never enter shared conversation history.
 */
export async function collectCommonCloudSkillDocsCandidates(
  db: Database,
  params: {
    ownerUserId: string;
    actingUserId: string;
    collaboratorUserIds: readonly string[];
  },
): Promise<{
  candidates: MatchedSkillCandidate[];
  visibility: 'actor_private' | 'shared_common';
  audienceDigest?: string;
  tooLarge?: boolean;
}> {
  const audience = [...new Set(
    [params.ownerUserId, params.actingUserId, ...params.collaboratorUserIds]
      .map((id) => id.trim())
      .filter(Boolean),
  )];
  if (audience.length <= 1) {
    const candidates = await collectMatchedCloudSkillDocsForUser(db, params.actingUserId);
    return { candidates, visibility: 'actor_private' };
  }
  if (audience.length > 20) {
    return { candidates: [], visibility: 'shared_common', tooLarge: true };
  }

  const perUserLists = await Promise.all(
    audience.map((uid) => collectMatchedCloudSkillDocsForUser(db, uid)),
  );
  const perUserMaps = perUserLists.map((list) => new Map(list.map((item) => [item.id, item])));
  const baseList = perUserLists[0] ?? [];
  const commonCandidates: MatchedSkillCandidate[] = [];

  for (const baseItem of baseList) {
    const views = perUserMaps.map((m) => m.get(baseItem.id));
    if (views.some((v) => !v)) continue;
    const validViews = views as MatchedSkillCandidate[];
    const allShareFolderId = validViews.every(
      (v) => (v.internalFolderId ?? v.folderId) !== null
        && (v.internalFolderId ?? v.folderId) === (baseItem.internalFolderId ?? baseItem.folderId),
    );
    const allShareFolder = allShareFolderId && validViews.every(
      (v) => v.folderId !== null && v.folderId === baseItem.folderId && v.folderPath === baseItem.folderPath,
    );
    const actingView = perUserMaps[audience.indexOf(params.actingUserId)]?.get(baseItem.id) ?? baseItem;
    commonCandidates.push({
      ...actingView,
      folderId: allShareFolder ? actingView.folderId : null,
      internalFolderId: allShareFolderId ? (actingView.internalFolderId ?? actingView.folderId) : null,
      folderPath: allShareFolder ? actingView.folderPath : null,
      folderName: allShareFolder ? actingView.folderName : null,
      includedByPinnedFolder: validViews.some((v) => v.includedByPinnedFolder === true),
      shared: true,
    });
  }

  commonCandidates.sort((a, b) => (
    (a.aiIndexMode === 'pin' ? 0 : 1) - (b.aiIndexMode === 'pin' ? 0 : 1)
    || (b.updatedAt - a.updatedAt)
    || a.name.localeCompare(b.name)
  ));

  return {
    candidates: commonCandidates,
    visibility: 'shared_common',
    audienceDigest: computeCloudSkillAudienceDigest('shared', audience),
  };
}

export async function listCommonCloudSkillDocsIndex(
  db: Database,
  params: {
    ownerUserId: string;
    actingUserId: string;
    collaboratorUserIds: readonly string[];
  },
): Promise<CloudSkillDocIndexResponse> {
  const collected = await collectCommonCloudSkillDocsCandidates(db, params);
  if (collected.tooLarge) {
    return { docs: [], foldedFolders: [], totalMatched: 0, truncated: false, visibility: 'shared_common' };
  }
  return {
    ...packMatchedSkillCandidates(collected.candidates),
    visibility: collected.visibility,
    ...(collected.audienceDigest ? { audienceDigest: collected.audienceDigest } : {}),
  };
}

// ── Concurrency Fence, Rollout State, Editor Sessions, DB WOPI Locks & Live Sockets ──

export async function isCloudDocWopiDbLocksReady(db: Database): Promise<boolean> {
  const row = await db.queryOne<{ wopi_db_locks_ready: boolean; updated_at: number | string }>(
    `SELECT wopi_db_locks_ready, updated_at FROM cloud_doc_rollout_state WHERE id = 1`,
  );
  // Migration 124 uses zero for the untouched rollout row. A recorded rollback keeps draining.
  return row?.wopi_db_locks_ready === true
    || (row?.wopi_db_locks_ready === false && (row.updated_at === 0 || row.updated_at === '0'));
}

export async function setCloudDocWopiDbLocksReady(
  db: Database,
  ready: boolean,
  now = Date.now(),
): Promise<void> {
  await db.execute(
    `INSERT INTO cloud_doc_rollout_state (id, wopi_db_locks_ready, updated_at)
     VALUES (1, $1, $2)
     ON CONFLICT (id) DO UPDATE SET wopi_db_locks_ready = EXCLUDED.wopi_db_locks_ready, updated_at = EXCLUDED.updated_at`,
    [ready, now],
  );
}

export async function queryCloudDocStorageKey(
  db: Database,
  docId: string,
): Promise<string | null> {
  const row = await db.queryOne<{ storage_key: string }>(
    `SELECT storage_key FROM cloud_docs WHERE id = $1`,
    [docId],
  );
  return row?.storage_key ?? null;
}

export async function acquireCloudDocWriteLeaseInTx(
  tx: Database,
  params: {
    docId: string;
    leaseToken: string;
    nextLeaseEpoch: number;
    leaseExpiresAt: number;
  },
): Promise<void> {
  await tx.execute(
    `UPDATE cloud_docs
     SET write_lease_token = $1,
         write_lease_epoch = $2,
         write_lease_expires_at = $3
     WHERE id = $4`,
    [params.leaseToken, params.nextLeaseEpoch, params.leaseExpiresAt, params.docId],
  );
}

export async function releaseCloudDocWriteLease(
  db: Database,
  params: { docId: string; leaseToken: string; leaseEpoch: number },
): Promise<void> {
  await db.execute(
    `UPDATE cloud_docs
     SET write_lease_token = NULL,
         write_lease_expires_at = 0
     WHERE id = $1 AND write_lease_token = $2 AND write_lease_epoch = $3`,
    [params.docId, params.leaseToken, params.leaseEpoch],
  );
}

export async function commitCloudDocContentWithLeaseInTx(
  tx: Database,
  params: {
    docId: string;
    userId: string;
    expectedVersion: number;
    bumpVersion: boolean;
    bumpSaveSeq: boolean;
    retainWriteLease?: boolean;
    currentSaveSeq: number;
    leaseToken: string;
    leaseEpoch: number;
    now: number;
    newStorageKey: string;
    sizeBytes: number;
    contentSha256: string;
    name?: string;
    ext?: string;
    mimeType?: string;
    folderId?: string | null;
    hasFolderId?: boolean;
    autoAiSummary?: string;
  },
): Promise<CommitCloudDocResult> {
  const nextVersion = params.bumpVersion ? params.expectedVersion + 1 : params.expectedVersion;
  const nextSaveSeq = params.bumpSaveSeq ? params.currentSaveSeq + 1 : params.currentSaveSeq;
  const values: unknown[] = [
    params.newStorageKey,
    params.sizeBytes,
    params.contentSha256,
    nextVersion,
    params.now,
    params.docId,
    params.userId,
    params.expectedVersion,
    nextSaveSeq,
    params.leaseToken,
    params.leaseEpoch,
  ];
  const assignments = [
    'storage_key = $1',
    'size_bytes = $2',
    'content_sha256 = $3',
    'doc_version = $4',
    'updated_at = $5',
    'save_seq = $9',
    ...(params.retainWriteLease ? [] : ['write_lease_token = NULL', 'write_lease_expires_at = 0']),
  ];
  if (params.name !== undefined) {
    values.push(params.name);
    assignments.push(`name = $${values.length}`);
  }
  if (params.ext !== undefined) {
    values.push(params.ext);
    assignments.push(`ext = $${values.length}`);
  }
  if (params.mimeType !== undefined) {
    values.push(params.mimeType);
    assignments.push(`mime_type = $${values.length}`);
  }
  if (params.hasFolderId === true) {
    values.push(params.folderId ?? null);
    assignments.push(`folder_id = $${values.length}`);
  }
  appendCommitAutoAiSummaryAssignments(assignments, values, params.autoAiSummary);

  const row = await tx.queryOne<CloudDocRow>(
    `UPDATE cloud_docs
     SET ${assignments.join(', ')}
     WHERE id = $6
       AND user_id = $7
       AND doc_version = $8
       AND write_lease_token = $10
       AND write_lease_epoch = $11
       AND write_lease_expires_at >= $5
     RETURNING id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
       storage_key, doc_version, save_seq, write_lease_token, write_lease_epoch, write_lease_expires_at,
       ai_index_mode, ai_summary, ai_summary_source, ai_summary_content_sha256, created_at, updated_at, last_opened_at`,
    values,
  );
  if (!row) return { status: 'conflict' };
  return { status: 'committed', doc: row };
}

export async function claimCloudDocAutoSummaryDispatch(
  db: Database,
  params: {
    docId: string;
    userId: string;
    contentSha256: string;
    claimToken: string;
    expectedClaimToken?: string;
    leaseMs?: number;
    now?: number;
    allowManualOverride?: boolean;
    ignoreClearedError?: boolean;
  },
): Promise<CloudDocRow | null> {
  const now = params.now ?? Date.now();
  const expireBefore = now - Math.max(1_000, params.leaseMs ?? CLOUD_DOC_AUTO_SUMMARY_CLAIM_LEASE_MS);
  const sourceClause = params.allowManualOverride ? '' : "\n        AND ai_summary_source = 'auto'";
  const clearedClause = params.ignoreClearedError ? '' : "\n        AND ai_summary_error IS DISTINCT FROM 'cleared'";
  if (params.expectedClaimToken) {
    // Handoff CAS: atomically rotate expectedClaimToken -> claimToken so exactly one pod wins and revoked/expired generations fail closed.
    return db.queryOne<CloudDocRow>(
      `UPDATE cloud_docs
          SET ai_summary_claimed_at = $4,
              ai_summary_claim_token = $7,
              ai_summary_error = NULL
        WHERE id = $1
          AND user_id = $2
          AND content_sha256 = $3${sourceClause}${clearedClause}
          AND (
            COALESCE(BTRIM(ai_summary), '') = ''
            OR ai_summary_content_sha256 IS DISTINCT FROM $3
          )
          AND ai_summary_claimed_sha256 = $3
          AND ai_summary_claim_token = $6
          AND ai_summary_claimed_at >= $5
        RETURNING id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
          storage_key, doc_version, save_seq, write_lease_token, write_lease_epoch, write_lease_expires_at,
          ai_index_mode, ai_summary, ai_summary_source, ai_summary_content_sha256,
          ai_summary_claimed_sha256, ai_summary_claimed_at, ai_summary_claim_token, ai_summary_error,
          created_at, updated_at, last_opened_at`,
      [params.docId, params.userId, params.contentSha256, now, expireBefore, params.expectedClaimToken, params.claimToken],
    );
  }
  return db.queryOne<CloudDocRow>(
    `UPDATE cloud_docs
        SET ai_summary_claimed_sha256 = $3,
            ai_summary_claimed_at = $4,
            ai_summary_claim_token = $6,
            ai_summary_error = NULL
      WHERE id = $1
        AND user_id = $2
        AND content_sha256 = $3${sourceClause}${clearedClause}
        AND (
          COALESCE(BTRIM(ai_summary), '') = ''
          OR ai_summary_content_sha256 IS DISTINCT FROM $3
        )
        AND (
          ai_summary_claimed_sha256 IS DISTINCT FROM $3
          OR ai_summary_claimed_at < $5
        )
      RETURNING id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
        storage_key, doc_version, save_seq, write_lease_token, write_lease_epoch, write_lease_expires_at,
        ai_index_mode, ai_summary, ai_summary_source, ai_summary_content_sha256,
        ai_summary_claimed_sha256, ai_summary_claimed_at, ai_summary_claim_token, ai_summary_error,
        created_at, updated_at, last_opened_at`,
    [params.docId, params.userId, params.contentSha256, now, expireBefore, params.claimToken],
  );
}

async function queryRefreshOrStartCloudDocSummaryClaim(
  db: Database,
  params: {
    docId: string;
    userId: string;
    contentSha256: string;
    claimToken: string;
    leaseMs?: number;
    now?: number;
    allowManualOverride?: boolean;
  },
): Promise<CloudDocRow | null> {
  const now = params.now ?? Date.now();
  const validSince = now - Math.max(1_000, params.leaseMs ?? CLOUD_DOC_AUTO_SUMMARY_CLAIM_LEASE_MS);
  const sourceClause = params.allowManualOverride ? '' : "\n        AND ai_summary_source = 'auto'";
  return db.queryOne<CloudDocRow>(
    `UPDATE cloud_docs
        SET ai_summary_claimed_at = $4
      WHERE id = $1
        AND user_id = $2
        AND content_sha256 = $3${sourceClause}
        AND (
          COALESCE(BTRIM(ai_summary), '') = ''
          OR ai_summary_content_sha256 IS DISTINCT FROM $3
        )
        AND ai_summary_claimed_sha256 = $3
        AND ai_summary_claim_token = $5
        AND ai_summary_claimed_at >= $6
      RETURNING id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
        storage_key, doc_version, save_seq, write_lease_token, write_lease_epoch, write_lease_expires_at,
        ai_index_mode, ai_summary, ai_summary_source, ai_summary_content_sha256,
        ai_summary_claimed_sha256, ai_summary_claimed_at, ai_summary_claim_token, ai_summary_error,
        created_at, updated_at, last_opened_at`,
    [params.docId, params.userId, params.contentSha256, now, params.claimToken, validSince],
  );
}

export async function refreshCloudDocAutoSummaryDispatchClaim(
  db: Database,
  params: {
    docId: string;
    userId: string;
    contentSha256: string;
    claimToken: string;
    leaseMs?: number;
    now?: number;
    allowManualOverride?: boolean;
  },
): Promise<boolean> {
  const row = await queryRefreshOrStartCloudDocSummaryClaim(db, params);
  return Boolean(row?.id);
}

/** Atomically verifies active claim + current SHA + unverified state when a queued daemon slot begins model execution. */
export async function startCloudDocAutoSummaryExecution(
  db: Database,
  params: {
    docId: string;
    userId: string;
    contentSha256: string;
    claimToken: string;
    leaseMs?: number;
    now?: number;
    allowManualOverride?: boolean;
  },
): Promise<CloudDocRow | null> {
  return queryRefreshOrStartCloudDocSummaryClaim(db, params);
}

export async function failCloudDocAutoSummaryDispatchClaim(
  db: Database,
  params: {
    docId: string;
    userId: string;
    contentSha256: string;
    claimToken: string;
    reason: 'timeout' | 'failed';
  },
): Promise<boolean> {
  const row = await db.queryOne<{ id: string }>(
    `UPDATE cloud_docs
        SET ai_summary_claimed_sha256 = NULL,
            ai_summary_claimed_at = 0,
            ai_summary_claim_token = NULL,
            ai_summary_error = $4
      WHERE id = $1
        AND user_id = $2
        AND content_sha256 = $3
        AND ai_summary_claimed_sha256 = $3
        AND ai_summary_claim_token = $5
      RETURNING id`,
    [params.docId, params.userId, params.contentSha256, params.reason, params.claimToken],
  );
  return Boolean(row?.id);
}

export async function releaseCloudDocAutoSummaryDispatchClaim(
  db: Database,
  params: {
    docId: string;
    contentSha256: string;
    claimToken: string;
    claimGenerationPrefix?: string;
  },
): Promise<boolean> {
  if (params.claimGenerationPrefix) {
    const row = await db.queryOne<{ id: string }>(
      `UPDATE cloud_docs
          SET ai_summary_claimed_sha256 = NULL,
              ai_summary_claimed_at = 0,
              ai_summary_claim_token = NULL
        WHERE id = $1
          AND ai_summary_claimed_sha256 = $2
          AND (ai_summary_claim_token = $3 OR ai_summary_claim_token LIKE $4)
        RETURNING id`,
      [params.docId, params.contentSha256, params.claimToken, `${params.claimGenerationPrefix}%`],
    );
    return Boolean(row?.id);
  }
  const row = await db.queryOne<{ id: string }>(
    `UPDATE cloud_docs
        SET ai_summary_claimed_sha256 = NULL,
            ai_summary_claimed_at = 0,
            ai_summary_claim_token = NULL
      WHERE id = $1
        AND ai_summary_claimed_sha256 = $2
        AND ai_summary_claim_token = $3
      RETURNING id`,
    [params.docId, params.contentSha256, params.claimToken],
  );
  return Boolean(row?.id);
}

export async function applyCloudDocAutoAiSummaryIfUnchanged(
  db: Database,
  params: {
    docId: string;
    userId: string;
    expectedContentSha256: string;
    aiSummary: string;
    allowManualOverride?: boolean;
    claimToken?: string;
    hasLegacySignedSummaryToken?: boolean;
    now?: number;
    leaseMs?: number;
  },
): Promise<CloudDocRow | null> {
  const normalized = sanitizeCloudDocAutoAiSummary(params.aiSummary, CLOUD_DOC_AI_AUTO_SUMMARY_MAX_CHARS);
  if (!normalized) return null;
  const values: unknown[] = [normalized, params.docId, params.userId, params.expectedContentSha256];
  const conditions = [
    'id = $2',
    'user_id = $3',
    'content_sha256 = $4',
  ];
  if (params.claimToken) {
    if (!params.allowManualOverride) {
      conditions.push("ai_summary_source = 'auto'");
    }
    values.push(params.claimToken);
    conditions.push('ai_summary_claimed_sha256 = $4', `ai_summary_claim_token = $${values.length}`);
  } else if (params.hasLegacySignedSummaryToken) {
    // Baseline-pod signed callback (without claimToken): allow legacy baseline claims (plain UUID) or non-cleared unverified rows while protecting active v2 claims and same-SHA verified summaries.
    conditions.push(
      "ai_summary_source = 'auto'",
      "(COALESCE(BTRIM(ai_summary), '') = '' OR ai_summary_content_sha256 IS DISTINCT FROM $4)",
      `((ai_summary_claim_token IS NULL AND ai_summary_error IS DISTINCT FROM 'cleared') OR (ai_summary_claimed_sha256 = $4 AND ai_summary_claim_token NOT LIKE '${CLOUD_DOC_AUTO_SUMMARY_V2_CLAIM_PREFIX}%'))`,
    );
  } else {
    // Claimless callback without summaryToken: only allow non-cleared unverified 'auto' rows with no active unexpired claim.
    const now = params.now ?? Date.now();
    const expireBefore = now - Math.max(1_000, params.leaseMs ?? CLOUD_DOC_AUTO_SUMMARY_CLAIM_LEASE_MS);
    values.push(expireBefore);
    const expireIdx = values.length;
    conditions.push(
      "ai_summary_source = 'auto'",
      "ai_summary_error IS DISTINCT FROM 'cleared'",
      `(ai_summary_claim_token IS NULL OR ai_summary_claimed_sha256 IS DISTINCT FROM $4 OR ai_summary_claimed_at < $${expireIdx})`,
      "(COALESCE(BTRIM(ai_summary), '') = '' OR ai_summary_content_sha256 IS DISTINCT FROM $4)",
    );
  }
  return db.queryOne<CloudDocRow>(
    `UPDATE cloud_docs
        SET ai_summary = $1,
            ai_summary_source = 'auto',
            ai_summary_content_sha256 = content_sha256,
            ai_summary_claimed_sha256 = NULL,
            ai_summary_claimed_at = 0,
            ai_summary_claim_token = NULL,
            ai_summary_error = NULL
      WHERE ${conditions.join('\n        AND ')}
      RETURNING id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
        storage_key, doc_version, save_seq, write_lease_token, write_lease_epoch, write_lease_expires_at,
        ai_index_mode, ai_summary, ai_summary_source, ai_summary_content_sha256,
        ai_summary_claimed_sha256, ai_summary_claimed_at, ai_summary_claim_token, ai_summary_error,
        created_at, updated_at, last_opened_at`,
    values,
  );
}

export async function updateCloudDocAutoAiSummaryIfUnchanged(
  db: Database,
  params: {
    docId: string;
    userId: string;
    expectedContentSha256: string;
    aiSummary: string;
  },
): Promise<boolean> {
  const row = await applyCloudDocAutoAiSummaryIfUnchanged(db, params);
  return Boolean(row?.id);
}

export async function listActiveWopiLocksForDoc(
  db: Database,
  docId: string,
  now = Date.now(),
): Promise<DbWopiLockRow[]> {
  return db.query<DbWopiLockRow>(
    `SELECT file_id, doc_id, lock_id, lock_instance_id, base_version,
            put_file_version, put_file_storage_key, put_file_at, put_file_seq,
            expires_at, updated_at
     FROM cloud_doc_wopi_locks
     WHERE doc_id = $1 AND expires_at > $2`,
    [docId, now],
  );
}

export async function getWopiLockRow(
  db: Database,
  fileId: string,
  now = Date.now(),
): Promise<DbWopiLockRow | null> {
  const row = await db.queryOne<DbWopiLockRow>(
    `SELECT file_id, doc_id, lock_id, lock_instance_id, base_version,
            put_file_version, put_file_storage_key, put_file_at, put_file_seq,
            expires_at, updated_at
     FROM cloud_doc_wopi_locks
     WHERE file_id = $1`,
    [fileId],
  );
  if (!row) return null;
  if (Number(row.expires_at) <= now) {
    await db.execute(`DELETE FROM cloud_doc_wopi_locks WHERE file_id = $1 AND expires_at <= $2`, [fileId, now]);
    return null;
  }
  return row;
}

export async function upsertWopiLockRow(
  db: Database,
  params: {
    fileId: string;
    docId: string | null;
    lockId: string;
    lockInstanceId?: string | null;
    preserveLockInstanceId?: boolean;
    baseVersion: number | null;
    preservePutFileState?: boolean;
    expiresAt: number;
    updatedAt: number;
  },
): Promise<void> {
  if (params.preservePutFileState || params.preserveLockInstanceId) {
    await db.execute(
      params.preservePutFileState
        ? `INSERT INTO cloud_doc_wopi_locks (file_id, doc_id, lock_id, lock_instance_id, base_version, expires_at, updated_at)
           VALUES ($1, $2, $3, $7, $4, $5, $6)
           ON CONFLICT (file_id) DO UPDATE SET
             doc_id = COALESCE(EXCLUDED.doc_id, cloud_doc_wopi_locks.doc_id),
             lock_id = EXCLUDED.lock_id,
             lock_instance_id = COALESCE(cloud_doc_wopi_locks.lock_instance_id, EXCLUDED.lock_instance_id),
             base_version = COALESCE(EXCLUDED.base_version, cloud_doc_wopi_locks.base_version),
             expires_at = EXCLUDED.expires_at,
             updated_at = EXCLUDED.updated_at`
        : `INSERT INTO cloud_doc_wopi_locks (file_id, doc_id, lock_id, lock_instance_id, base_version, expires_at, updated_at)
           VALUES ($1, $2, $3, $7, $4, $5, $6)
           ON CONFLICT (file_id) DO UPDATE SET
             doc_id = COALESCE(EXCLUDED.doc_id, cloud_doc_wopi_locks.doc_id),
             lock_id = EXCLUDED.lock_id,
             lock_instance_id = COALESCE(cloud_doc_wopi_locks.lock_instance_id, EXCLUDED.lock_instance_id),
             base_version = COALESCE(EXCLUDED.base_version, cloud_doc_wopi_locks.base_version),
             put_file_version = NULL,
             put_file_storage_key = NULL,
             put_file_at = NULL,
             put_file_seq = NULL,
             expires_at = EXCLUDED.expires_at,
             updated_at = EXCLUDED.updated_at`,
      [
        params.fileId,
        params.docId,
        params.lockId,
        params.baseVersion,
        params.expiresAt,
        params.updatedAt,
        params.lockInstanceId ?? null,
      ],
    );
    return;
  }
  await db.execute(
    `INSERT INTO cloud_doc_wopi_locks (file_id, doc_id, lock_id, lock_instance_id, base_version, expires_at, updated_at)
     VALUES ($1, $2, $3, $7, $4, $5, $6)
     ON CONFLICT (file_id) DO UPDATE SET
       doc_id = COALESCE(EXCLUDED.doc_id, cloud_doc_wopi_locks.doc_id),
       lock_id = EXCLUDED.lock_id,
       lock_instance_id = EXCLUDED.lock_instance_id,
       base_version = COALESCE(EXCLUDED.base_version, cloud_doc_wopi_locks.base_version),
       put_file_version = NULL,
       put_file_storage_key = NULL,
       put_file_at = NULL,
       put_file_seq = NULL,
       expires_at = EXCLUDED.expires_at,
       updated_at = EXCLUDED.updated_at`,
    [
      params.fileId,
      params.docId,
      params.lockId,
      params.baseVersion,
      params.expiresAt,
      params.updatedAt,
      params.lockInstanceId ?? null,
    ],
  );
}

export async function advanceWopiLockBaseVersion(
  db: Database,
  fileId: string,
  baseVersion: number,
  now = Date.now(),
  putFileStorageKey?: string | null,
): Promise<void> {
  if (putFileStorageKey) {
    await db.execute(
      `UPDATE cloud_doc_wopi_locks
       SET base_version = $2,
           put_file_version = $2,
           put_file_storage_key = $4,
           put_file_at = $3,
           put_file_seq = nextval('cloud_doc_live_room_seq'),
           updated_at = $3
       WHERE file_id = $1 AND expires_at > $3`,
      [fileId, baseVersion, now, putFileStorageKey],
    );
    return;
  }
  await db.execute(
    `UPDATE cloud_doc_wopi_locks
     SET base_version = $2, updated_at = $3
     WHERE file_id = $1 AND expires_at > $3`,
    [fileId, baseVersion, now],
  );
}

export async function deleteWopiLockRow(
  db: Database,
  fileId: string,
): Promise<void> {
  await db.execute(`DELETE FROM cloud_doc_wopi_locks WHERE file_id = $1`, [fileId]);
}

export async function listActiveCloudDocEditorSessions(
  db: Database,
  docId: string,
  now = Date.now(),
  sessionKey?: string,
): Promise<DbCloudDocEditorSessionRow[]> {
  if (sessionKey !== undefined) {
    return db.query<DbCloudDocEditorSessionRow>(
      `SELECT doc_id, session_key, session_id, engine, status, room_id, policy_v, expires_at, last_seen_at, user_id
       FROM cloud_doc_editor_sessions
       WHERE doc_id = $1 AND session_key = $2 AND status IN ('admitted', 'room_active') AND expires_at > $3`,
      [docId, sessionKey, now],
    );
  }
  return db.query<DbCloudDocEditorSessionRow>(
    `SELECT doc_id, session_key, session_id, engine, status, room_id, policy_v, expires_at, last_seen_at, user_id
     FROM cloud_doc_editor_sessions
     WHERE doc_id = $1 AND status IN ('admitted', 'room_active') AND expires_at > $2`,
    [docId, now],
  );
}

export async function getCloudDocEditorSessionById(
  db: Database,
  docId: string,
  sessionKey: string,
  sessionId: string,
): Promise<DbCloudDocEditorSessionRow | null> {
  return db.queryOne<DbCloudDocEditorSessionRow>(
    `SELECT doc_id, session_key, session_id, engine, status, room_id, policy_v, expires_at, last_seen_at,
            closed_at, closed_seq, put_file_at, put_file_seq, final_committed_version, final_storage_key, user_id
     FROM cloud_doc_editor_sessions
     WHERE doc_id = $1 AND session_key = $2 AND session_id = $3`,
    [docId, sessionKey, sessionId],
  );
}

export async function upsertCloudDocEditorSession(
  db: Database,
  params: {
    docId: string;
    userId?: string;
    sessionKey: string;
    sessionId: string;
    engine: 'onlyoffice' | 'collabora';
    status: 'admitted' | 'room_active';
    roomId?: string | null;
    policyV?: number;
    expiresAt: number;
    lastSeenAt: number;
  },
): Promise<{ roomId: string }> {
  let effectiveRoomId = params.roomId ?? null;
  if (!effectiveRoomId) {
    const openSession = await db.queryOne<{ room_id: string | null }>(
      `SELECT room_id
       FROM cloud_doc_editor_sessions
       WHERE doc_id = $1 AND session_key = $2 AND status IN ('admitted', 'room_active') AND room_id IS NOT NULL
       ORDER BY last_seen_at DESC
       LIMIT 1`,
      [params.docId, params.sessionKey],
    );
    effectiveRoomId = openSession?.room_id ?? randomUUID();
  }
  await db.execute(
    `INSERT INTO cloud_doc_editor_sessions (
       doc_id, session_key, session_id, engine, status, room_id, policy_v, expires_at, last_seen_at, user_id
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (doc_id, session_key, session_id) DO UPDATE SET
       status = CASE
         WHEN cloud_doc_editor_sessions.status = 'closed' THEN 'closed'
         WHEN cloud_doc_editor_sessions.status = 'room_active' THEN 'room_active'
         ELSE EXCLUDED.status
       END,
       room_id = CASE
         WHEN cloud_doc_editor_sessions.status = 'closed' THEN cloud_doc_editor_sessions.room_id
         ELSE COALESCE(cloud_doc_editor_sessions.room_id, EXCLUDED.room_id)
       END,
       expires_at = CASE
         WHEN cloud_doc_editor_sessions.status = 'closed' THEN cloud_doc_editor_sessions.expires_at
         ELSE GREATEST(cloud_doc_editor_sessions.expires_at, EXCLUDED.expires_at)
       END,
       last_seen_at = CASE
         WHEN cloud_doc_editor_sessions.status = 'closed' THEN cloud_doc_editor_sessions.last_seen_at
         ELSE GREATEST(cloud_doc_editor_sessions.last_seen_at, EXCLUDED.last_seen_at)
       END`,
    [
      params.docId,
      params.sessionKey,
      params.sessionId,
      params.engine,
      params.status,
      effectiveRoomId,
      params.policyV ?? 1,
      params.expiresAt,
      params.lastSeenAt,
      params.userId ?? null,
    ],
  );
  return { roomId: effectiveRoomId };
}

export async function verifyAndActivateCloudDocEditorSession(
  db: Database,
  params: {
    docId: string;
    sessionKey: string;
    sessionId: string;
    now: number;
  },
): Promise<boolean> {
  const row = await db.queryOne<DbCloudDocEditorSessionRow>(
    `UPDATE cloud_doc_editor_sessions
     SET status = 'room_active',
         expires_at = $4::bigint + $5::bigint,
         last_seen_at = GREATEST(last_seen_at + 1, $4)
     WHERE doc_id = $1
       AND session_key = $2
       AND session_id = $3
       AND status IN ('admitted', 'room_active')
       AND expires_at > $4
     RETURNING doc_id, session_key, session_id, engine, status, room_id, policy_v, expires_at, last_seen_at`,
    [params.docId, params.sessionKey, params.sessionId, params.now, CLOUD_DOC_EDITOR_ACTIVE_TTL_MS],
  );
  return row !== null;
}

export async function refreshCloudDocEditorSessionsByRoomId(
  db: Database,
  params: {
    docId: string;
    roomId: string;
    expiresAt: number;
    now: number;
  },
): Promise<void> {
  await db.execute(
    `UPDATE cloud_doc_editor_sessions
     SET status = 'room_active',
         expires_at = $3,
         last_seen_at = GREATEST(last_seen_at + 1, $4)
     WHERE doc_id = $1 AND room_id = $2 AND status = 'room_active' AND expires_at > $4`,
    [params.docId, params.roomId, params.expiresAt, params.now],
  );
}

export async function refreshLegacyNullRoomSessionsByKey(
  db: Database,
  params: {
    docId: string;
    sessionKey: string;
    expiresAt: number;
    now: number;
  },
): Promise<void> {
  await db.execute(
    `UPDATE cloud_doc_editor_sessions
     SET status = 'room_active',
         expires_at = $3,
         last_seen_at = GREATEST(last_seen_at + 1, $4)
     WHERE doc_id = $1
       AND session_key = $2
       AND room_id IS NULL
       AND status IN ('admitted', 'room_active')`,
    [params.docId, params.sessionKey, params.expiresAt, params.now],
  );
}

export async function deleteLegacyNullRoomSessionsByKeyInTx(
  tx: Database,
  params: {
    docId: string;
    sessionKey: string;
  },
): Promise<void> {
  await tx.execute(
    `DELETE FROM cloud_doc_editor_sessions
     WHERE doc_id = $1
       AND session_key = $2
       AND room_id IS NULL`,
    [params.docId, params.sessionKey],
  );
}

export async function deleteLegacyNullRoomSessionsByEngineInTx(
  tx: Database,
  params: {
    docId: string;
    engine: 'onlyoffice' | 'collabora';
  },
): Promise<void> {
  await tx.execute(
    `DELETE FROM cloud_doc_editor_sessions
     WHERE doc_id = $1
       AND engine = $2
       AND room_id IS NULL`,
    [params.docId, params.engine],
  );
}

export async function closeCloudDocEditorSessionsByRoomIdInTx(
  tx: Database,
  params: {
    docId: string;
    roomId: string;
    sessionKey?: string | null;
    engine?: 'onlyoffice' | 'collabora';
    fallbackSessionId?: string | null;
    createFallbackClosedRowIfMissing?: boolean;
    closedAt: number;
    putFileVersion?: number | null;
    putFileStorageKey?: string | null;
    putFileAt?: number | null;
    putFileSeq?: number | null;
    finalCommittedVersion?: number | null;
    finalStorageKey?: string | null;
  },
): Promise<DbCloudDocEditorSessionRow[]> {
  const putFileAt = params.putFileAt ?? null;
  const putFileSeq = params.putFileSeq ?? null;
  const finalVersion = params.finalCommittedVersion ?? params.putFileVersion ?? null;
  const finalStorageKey = params.finalStorageKey ?? params.putFileStorageKey ?? null;
  const updated = await tx.query<DbCloudDocEditorSessionRow>(
    `UPDATE cloud_doc_editor_sessions
     SET status = 'closed',
         closed_at = COALESCE(closed_at, $3),
         closed_seq = COALESCE(closed_seq, nextval('cloud_doc_live_room_seq')),
         put_file_at = COALESCE(put_file_at, $4),
         put_file_seq = COALESCE(put_file_seq, $5),
         final_committed_version = COALESCE(final_committed_version, $6),
         final_storage_key = COALESCE(final_storage_key, $7),
         last_seen_at = GREATEST(last_seen_at, $3)
     WHERE doc_id = $1
       AND room_id = $2
       AND (status IN ('admitted', 'room_active') OR (status = 'closed' AND closed_seq IS NULL))
     RETURNING doc_id, session_key, session_id, engine, status, room_id, policy_v, expires_at, last_seen_at,
               closed_at, closed_seq, put_file_at, put_file_seq, final_committed_version, final_storage_key`,
    [params.docId, params.roomId, params.closedAt, putFileAt, putFileSeq, finalVersion, finalStorageKey],
  );
  if (updated.length > 0) {
    await tx.execute('DELETE FROM cloud_doc_live_sockets WHERE doc_id = $1 AND editor_room_id = $2', [params.docId, params.roomId]);
    return updated;
  }
  if (!params.createFallbackClosedRowIfMissing || !params.sessionKey || !params.fallbackSessionId) {
    return [];
  }
  const existingForRoom = await tx.queryOne<{ exists_row: number }>(
    `SELECT 1 AS exists_row FROM cloud_doc_editor_sessions WHERE doc_id = $1 AND room_id = $2 LIMIT 1`,
    [params.docId, params.roomId],
  );
  if (existingForRoom) return [];
  const inserted = await tx.queryOne<DbCloudDocEditorSessionRow>(
    `INSERT INTO cloud_doc_editor_sessions (
       doc_id, session_key, session_id, engine, status, room_id, policy_v, expires_at, last_seen_at,
       closed_at, closed_seq, put_file_at, put_file_seq, final_committed_version, final_storage_key
     ) VALUES ($1, $2, $3, $4, 'closed', $5, 1, $6, $6, $6, nextval('cloud_doc_live_room_seq'), $7, $8, $9, $10)
     ON CONFLICT (doc_id, session_key, session_id) DO NOTHING
     RETURNING doc_id, session_key, session_id, engine, status, room_id, policy_v, expires_at, last_seen_at,
               closed_at, closed_seq, put_file_at, put_file_seq, final_committed_version, final_storage_key`,
    [
      params.docId,
      params.sessionKey,
      params.fallbackSessionId,
      params.engine ?? 'collabora',
      params.roomId,
      params.closedAt,
      putFileAt,
      putFileSeq,
      finalVersion,
      finalStorageKey,
    ],
  );
  return inserted ? [inserted] : [];
}

export async function listUnconfirmedCloudDocEditorSessionsByKey(
  db: Database,
  docId: string,
  sessionKey: string,
): Promise<DbCloudDocEditorSessionRow[]> {
  return db.query<DbCloudDocEditorSessionRow>(
    `SELECT doc_id, session_key, session_id, engine, status, room_id, policy_v, expires_at, last_seen_at, user_id, closed_at
     FROM cloud_doc_editor_sessions
     WHERE doc_id = $1 AND session_key = $2 AND closed_seq IS NULL
     ORDER BY last_seen_at DESC, session_id DESC`,
    [docId, sessionKey],
  );
}

export async function upsertCloudDocLiveSocket(
  db: Database,
  params: {
    docId: string;
    podId: string;
    connId: string;
    userId: string;
    role: string;
    editorGeneration?: number;
    editorSessionKey?: string | null;
    editorRoomId?: string | null;
    editorSessionId?: string | null;
    engine?: string | null;
    mode?: string | null;
    expiresAt: number;
    lastSeenAt: number;
  },
): Promise<void> {
  await db.execute(
    `INSERT INTO cloud_doc_live_sockets (
       doc_id, pod_id, conn_id, user_id, role, editor_generation, editor_session_key, editor_room_id, engine, mode, expires_at, last_seen_at, editor_session_id
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (pod_id, conn_id, doc_id) DO UPDATE SET
       user_id = EXCLUDED.user_id,
       role = EXCLUDED.role,
       editor_generation = EXCLUDED.editor_generation,
       editor_session_key = EXCLUDED.editor_session_key,
       editor_room_id = EXCLUDED.editor_room_id,
       editor_session_id = EXCLUDED.editor_session_id,
       engine = EXCLUDED.engine,
       mode = EXCLUDED.mode,
       expires_at = EXCLUDED.expires_at,
       last_seen_at = EXCLUDED.last_seen_at`,
    [
      params.docId,
      params.podId,
      params.connId,
      params.userId,
      params.role,
      params.editorGeneration ?? 0,
      params.editorSessionKey ?? null,
      params.editorRoomId ?? null,
      params.engine ?? null,
      params.mode ?? null,
      params.expiresAt,
      params.lastSeenAt,
      params.editorSessionId ?? null,
    ],
  );
}

export async function deleteCloudDocLiveSocketsForConn(
  db: Database,
  podId: string,
  connId: string,
): Promise<void> {
  await db.execute(
    `DELETE FROM cloud_doc_live_sockets WHERE pod_id = $1 AND conn_id = $2`,
    [podId, connId],
  );
}

export async function deleteCloudDocLiveSocket(
  db: Database,
  podId: string,
  connId: string,
  docId: string,
): Promise<void> {
  await db.execute(
    `DELETE FROM cloud_doc_live_sockets WHERE pod_id = $1 AND conn_id = $2 AND doc_id = $3`,
    [podId, connId, docId],
  );
}

export async function issueCloudDocWsTicket(
  db: Database,
  params: {
    tokenHash: string;
    claimsJson: string;
    expiresAt: number;
    now: number;
  },
): Promise<void> {
  await db.execute(`DELETE FROM cloud_doc_ws_tickets WHERE expires_at <= $1`, [params.now]).catch(() => {});
  await db.execute(
    `INSERT INTO cloud_doc_ws_tickets (token_hash, claims_json, expires_at)
     VALUES ($1, $2, $3)`,
    [params.tokenHash, params.claimsJson, params.expiresAt],
  );
}

export async function consumeCloudDocWsTicket(
  db: Database,
  params: {
    tokenHash: string;
    now: number;
  },
): Promise<string | null> {
  const row = await db.queryOne<{ claims_json: string }>(
    `DELETE FROM cloud_doc_ws_tickets
     WHERE token_hash = $1 AND expires_at > $2
     RETURNING claims_json`,
    [params.tokenHash, params.now],
  );
  return row?.claims_json ?? null;
}

// ── Phase 2: Live Ops & Live Socket Target Lookup ───────────────────────────

export async function listActiveCloudDocLiveSockets(
  db: Database,
  docId: string,
  now = Date.now(),
): Promise<DbCloudDocLiveSocketRow[]> {
  return db.query<DbCloudDocLiveSocketRow>(
    `SELECT doc_id, pod_id, conn_id, user_id, role, editor_generation, editor_session_key, editor_room_id, editor_session_id, engine, mode, expires_at, last_seen_at
     FROM cloud_doc_live_sockets
     WHERE doc_id = $1 AND expires_at > $2
     ORDER BY last_seen_at DESC`,
    [docId, now],
  );
}

export async function hasActiveCloudDocEditSockets(db: Database, docId: string, now: number): Promise<boolean> {
  return (await db.queryOne<{ active: number }>(
    `SELECT 1 AS active
     FROM cloud_doc_live_sockets socket
     JOIN cloud_doc_editor_sessions session
       ON session.doc_id = socket.doc_id AND session.session_id = socket.editor_session_id
       AND session.session_key = socket.editor_session_key AND session.room_id = socket.editor_room_id
     WHERE socket.doc_id = $1 AND socket.mode = 'edit' AND socket.role = 'editor'
       AND socket.expires_at > $2 AND session.status = 'room_active' AND session.expires_at > $2
     LIMIT 1`,
    [docId, now],
  )) !== null;
}

/** Called with the document row locked. A fresh WOPI exchange can be a join or reconnect. */
export async function clearAbandonedCloudDocWopiLocksInTx(
  tx: Database,
  docId: string,
  locks: readonly DbWopiLockRow[],
  now: number,
): Promise<boolean> {
  if (locks.some((lock) => Number(lock.updated_at) + CLOUD_DOC_EDITOR_RECONNECT_GRACE_MS > now)
    || await hasActiveCloudDocEditSockets(tx, docId, now)) return false;
  for (const lock of locks) {
    await deleteWopiLockRow(tx, lock.file_id);
    if (lock.lock_instance_id) {
      await closeCloudDocEditorSessionsByRoomIdInTx(tx, {
        docId, roomId: lock.lock_instance_id, engine: 'collabora', sessionKey: lock.file_id, closedAt: now,
        putFileVersion: lock.put_file_version != null ? Number(lock.put_file_version) : null,
        putFileStorageKey: lock.put_file_storage_key ?? null,
        putFileAt: lock.put_file_at != null ? Number(lock.put_file_at) : null,
        putFileSeq: lock.put_file_seq != null ? Number(lock.put_file_seq) : null,
      });
    } else {
      await deleteLegacyNullRoomSessionsByEngineInTx(tx, { docId, engine: 'collabora' });
    }
  }
  return true;
}

export async function findCloudDocLiveOpByIdempotencyKey(
  db: Database,
  docId: string,
  actorUserId: string,
  idempotencyKey: string,
): Promise<DbCloudDocLiveOpRow | null> {
  return db.queryOne<DbCloudDocLiveOpRow>(
    `SELECT * FROM cloud_doc_live_ops
     WHERE doc_id = $1 AND actor_user_id = $2 AND idempotency_key = $3`,
    [docId, actorUserId, idempotencyKey],
  );
}

export async function findCloudDocLiveOpByOpId(
  db: Database,
  docId: string,
  opId: string,
): Promise<DbCloudDocLiveOpRow | null> {
  return db.queryOne<DbCloudDocLiveOpRow>(
    `SELECT * FROM cloud_doc_live_ops WHERE doc_id = $1 AND op_id = $2`,
    [docId, opId],
  );
}

export async function findCloudDocLiveOpByOpIdGlobal(
  db: Database,
  opId: string,
): Promise<DbCloudDocLiveOpRow | null> {
  return db.queryOne<DbCloudDocLiveOpRow>(
    `SELECT * FROM cloud_doc_live_ops WHERE op_id = $1`,
    [opId],
  );
}

export async function getCloudDocLiveOpByOpIdForUpdate(
  tx: Database,
  opId: string,
): Promise<DbCloudDocLiveOpRow | null> {
  return tx.queryOne<DbCloudDocLiveOpRow>(
    `SELECT * FROM cloud_doc_live_ops WHERE op_id = $1 FOR UPDATE`,
    [opId],
  );
}

export async function listActiveCloudDocLiveOpsForDoc(
  db: Database,
  docId: string,
): Promise<DbCloudDocLiveOpRow[]> {
  return db.query<DbCloudDocLiveOpRow>(
    `SELECT * FROM cloud_doc_live_ops
     WHERE doc_id = $1
       AND status IN ('pending_dispatch', 'dispatched', 'fallback_in_progress', 'outcome_unknown')`,
    [docId],
  );
}

export async function listCandidateStaleCloudDocLiveOps(
  db: Database,
  limit = 100,
): Promise<DbCloudDocLiveOpRow[]> {
  return db.query<DbCloudDocLiveOpRow>(
    `SELECT * FROM cloud_doc_live_ops
     WHERE status IN ('pending_dispatch', 'dispatched', 'fallback_in_progress', 'outcome_unknown')
     ORDER BY updated_at ASC, op_id ASC
     LIMIT $1`,
    [limit],
  );
}

export async function listExpiredCloudDocLiveOpsBatch(
  db: Database,
  now: number,
  afterUpdatedAt = 0,
  afterOpId = '',
  limit = 100,
): Promise<DbCloudDocLiveOpRow[]> {
  return db.query<DbCloudDocLiveOpRow>(
    `SELECT * FROM cloud_doc_live_ops
     WHERE (
       (status = 'pending_dispatch' AND dispatch_deadline_at < $1)
       OR (status = 'dispatched' AND dispatched_ack_deadline_at IS NOT NULL AND dispatched_ack_deadline_at < $1)
       OR (status = 'fallback_in_progress' AND fallback_lease_expires_at IS NOT NULL AND fallback_lease_expires_at < $1)
     )
       AND (updated_at > $2 OR (updated_at = $2 AND op_id > $3))
     ORDER BY updated_at ASC, op_id ASC
     LIMIT $4`,
    [now, afterUpdatedAt, afterOpId, limit],
  );
}

export async function listOpenOutcomeUnknownOpsBatch(
  db: Database,
  afterUpdatedAt = 0,
  afterOpId = '',
  limit = 100,
): Promise<DbCloudDocLiveOpRow[]> {
  return db.query<DbCloudDocLiveOpRow>(
    `SELECT * FROM cloud_doc_live_ops
     WHERE status = 'outcome_unknown'
       AND (updated_at > $1 OR (updated_at = $1 AND op_id > $2))
     ORDER BY updated_at ASC, op_id ASC
     LIMIT $3`,
    [afterUpdatedAt, afterOpId, limit],
  );
}

export async function insertPendingCloudDocLiveOp(
  db: Database,
  params: {
    docId: string;
    actorUserId: string;
    idempotencyKey: string;
    expectedVersion: number;
    requestDigest: string;
    opId: string;
    status: 'pending_dispatch' | 'dispatched' | 'fallback_in_progress' | 'applied_live' | 'fallback_phase1' | 'rejected';
    targetPodId?: string | null;
    targetConnId?: string | null;
    editorSessionKey?: string | null;
    editorRoomId?: string | null;
    editorGeneration?: number | null;
    dispatchDeadlineAt: number;
    dispatchedAckDeadlineAt?: number | null;
    fallbackLeaseToken?: string | null;
    fallbackLeaseExpiresAt?: number | null;
    stagedStorageKey?: string | null;
    resultJson?: string | null;
    now: number;
  },
): Promise<DbCloudDocLiveOpRow> {
  const row = await db.queryOne<DbCloudDocLiveOpRow>(
    `INSERT INTO cloud_doc_live_ops (
       doc_id, actor_user_id, idempotency_key, expected_version, request_digest,
       op_id, status, target_pod_id, target_conn_id, editor_session_key, editor_room_id, editor_generation,
       dispatch_deadline_at, dispatched_ack_deadline_at,
       fallback_lease_token, fallback_lease_expires_at, staged_storage_key, result_json,
       created_at, updated_at
     ) VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8, $9, $10, $11, $12,
       $13, $14,
       $15, $16, $17, $18,
       $19, $19
     )
     RETURNING *`,
    [
      params.docId,
      params.actorUserId,
      params.idempotencyKey,
      params.expectedVersion,
      params.requestDigest,
      params.opId,
      params.status,
      params.targetPodId ?? null,
      params.targetConnId ?? null,
      params.editorSessionKey ?? null,
      params.editorRoomId ?? null,
      params.editorGeneration ?? null,
      params.dispatchDeadlineAt,
      params.dispatchedAckDeadlineAt ?? null,
      params.fallbackLeaseToken ?? null,
      params.fallbackLeaseExpiresAt ?? null,
      params.stagedStorageKey ?? null,
      params.resultJson ?? null,
      params.now,
    ],
  );
  if (!row) {
    throw new Error('Failed to insert cloud_doc_live_ops row');
  }
  return row;
}

export async function claimCloudDocLiveOpDispatchCas(
  db: Database,
  params: {
    opId: string;
    targetPodId: string;
    targetConnId: string;
    editorGeneration: number;
    ackDeadlineAt: number;
    now: number;
  },
): Promise<DbCloudDocLiveOpRow | null> {
  return db.queryOne<DbCloudDocLiveOpRow>(
    `UPDATE cloud_doc_live_ops
     SET status = 'dispatched',
         dispatched_ack_deadline_at = $2,
         updated_at = $3
     WHERE op_id = $1
       AND status = 'pending_dispatch'
       AND target_pod_id = $4
       AND target_conn_id = $5
       AND editor_generation = $6
       AND dispatch_deadline_at >= $3
     RETURNING *`,
    [
      params.opId,
      params.ackDeadlineAt,
      params.now,
      params.targetPodId,
      params.targetConnId,
      params.editorGeneration,
    ],
  );
}

export async function expirePendingCloudDocLiveOpCas(
  db: Database,
  params: { opId: string; now: number; resultJson: string },
): Promise<DbCloudDocLiveOpRow | null> {
  return db.queryOne<DbCloudDocLiveOpRow>(
    `UPDATE cloud_doc_live_ops
     SET status = 'expired_unexecuted',
         result_json = $2,
         updated_at = $3
     WHERE op_id = $1
       AND status = 'pending_dispatch'
       AND dispatch_deadline_at < $3
     RETURNING *`,
    [params.opId, params.resultJson, params.now],
  );
}

export async function markDispatchedCloudDocLiveOpTimedOutCas(
  db: Database,
  params: { opId: string; now: number },
): Promise<DbCloudDocLiveOpRow | null> {
  return db.queryOne<DbCloudDocLiveOpRow>(
    `UPDATE cloud_doc_live_ops
     SET status = 'outcome_unknown',
         updated_at = $2
     WHERE op_id = $1
       AND status = 'dispatched'
       AND dispatched_ack_deadline_at IS NOT NULL
       AND dispatched_ack_deadline_at < $2
     RETURNING *`,
    [params.opId, params.now],
  );
}

export async function markDispatchedCloudDocLiveOpOutcomeUnknownCas(
  db: Database,
  params: { opId: string; now: number },
): Promise<DbCloudDocLiveOpRow | null> {
  return db.queryOne<DbCloudDocLiveOpRow>(
    `UPDATE cloud_doc_live_ops
     SET status = 'outcome_unknown',
         updated_at = $2
     WHERE op_id = $1
       AND status = 'dispatched'
     RETURNING *`,
    [params.opId, params.now],
  );
}

export async function rejectCloudDocLiveOpCas(
  db: Database,
  params: {
    opId: string;
    allowedStatuses: readonly ('pending_dispatch' | 'dispatched' | 'outcome_unknown' | 'fallback_in_progress')[];
    expectedEditorGeneration?: number;
    resultJson: string;
    now: number;
  },
): Promise<DbCloudDocLiveOpRow | null> {
  if (params.expectedEditorGeneration !== undefined) {
    return db.queryOne<DbCloudDocLiveOpRow>(
      `UPDATE cloud_doc_live_ops
       SET status = 'rejected',
           result_json = $2,
           updated_at = $3
       WHERE op_id = $1
         AND editor_generation = $4
         AND status = ANY($5::text[])
       RETURNING *`,
      [
        params.opId,
        params.resultJson,
        params.now,
        params.expectedEditorGeneration,
        [...params.allowedStatuses],
      ],
    );
  }
  return db.queryOne<DbCloudDocLiveOpRow>(
    `UPDATE cloud_doc_live_ops
     SET status = 'rejected',
         result_json = $2,
         updated_at = $3
     WHERE op_id = $1
       AND status = ANY($4::text[])
     RETURNING *`,
    [params.opId, params.resultJson, params.now, [...params.allowedStatuses]],
  );
}

export async function commitCloudDocLiveOpFallbackPhase1WithLeaseInTx(
  tx: Database,
  params: {
    opId: string;
    leaseToken: string;
    resultJson: string;
    now: number;
  },
): Promise<DbCloudDocLiveOpRow | null> {
  return tx.queryOne<DbCloudDocLiveOpRow>(
    `UPDATE cloud_doc_live_ops
     SET status = 'fallback_phase1',
         result_json = $3,
         updated_at = $4
     WHERE op_id = $1
       AND status = 'fallback_in_progress'
       AND fallback_lease_token = $2
       AND fallback_lease_expires_at >= $4
     RETURNING *`,
    [params.opId, params.leaseToken, params.resultJson, params.now],
  );
}

export async function recoverCommittedFallbackPhase1InTx(
  tx: Database,
  params: {
    opId: string;
    leaseToken: string;
    resultJson: string;
    now: number;
  },
): Promise<DbCloudDocLiveOpRow | null> {
  return tx.queryOne<DbCloudDocLiveOpRow>(
    `UPDATE cloud_doc_live_ops
     SET status = 'fallback_phase1',
         result_json = $3,
         updated_at = $4
     WHERE op_id = $1
       AND status = 'fallback_in_progress'
       AND fallback_lease_token = $2
     RETURNING *`,
    [params.opId, params.leaseToken, params.resultJson, params.now],
  );
}

export async function revokeExpiredFallbackWriteLeaseInTx(
  tx: Database,
  docId: string,
  leaseToken: string,
): Promise<void> {
  await tx.execute(
    `UPDATE cloud_docs
     SET write_lease_token = NULL,
         write_lease_expires_at = 0
     WHERE id = $1 AND write_lease_token = $2`,
    [docId, leaseToken],
  );
}

export async function expireFallbackInProgressOpInTx(
  tx: Database,
  params: {
    opId: string;
    leaseToken: string;
    resultJson: string;
    now: number;
  },
): Promise<DbCloudDocLiveOpRow | null> {
  return tx.queryOne<DbCloudDocLiveOpRow>(
    `UPDATE cloud_doc_live_ops
     SET status = 'expired_unexecuted',
         result_json = $3,
         updated_at = $4
     WHERE op_id = $1
       AND status = 'fallback_in_progress'
       AND fallback_lease_token = $2
     RETURNING *`,
    [params.opId, params.leaseToken, params.resultJson, params.now],
  );
}

export async function finalizeCloudDocLiveOpSaveProofInTx(
  tx: Database,
  params: {
    opId: string;
    docId: string;
    editorSessionKey: string;
    resultJson: string;
    now: number;
  },
): Promise<DbCloudDocLiveOpRow | null> {
  return tx.queryOne<DbCloudDocLiveOpRow>(
    `UPDATE cloud_doc_live_ops
     SET status = CASE WHEN status = 'outcome_unknown' THEN 'reconciled_applied' ELSE 'applied_live' END,
         server_save_confirmed_at = COALESCE(server_save_confirmed_at, $5),
         result_json = $4,
         updated_at = $5
     WHERE op_id = $1
       AND doc_id = $2
       AND editor_session_key = $3
       AND status IN ('dispatched', 'outcome_unknown')
     RETURNING *`,
    [params.opId, params.docId, params.editorSessionKey, params.resultJson, params.now],
  );
}

export async function recordCloudDocLiveOpSaveProofPendingAckInTx(
  tx: Database,
  params: {
    opId: string;
    docId: string;
    editorSessionKey: string;
    resultJson: string;
    now: number;
  },
): Promise<DbCloudDocLiveOpRow | null> {
  return tx.queryOne<DbCloudDocLiveOpRow>(
    `UPDATE cloud_doc_live_ops
     SET server_save_confirmed_at = COALESCE(server_save_confirmed_at, $5),
         result_json = $4,
         updated_at = $5
     WHERE op_id = $1
       AND doc_id = $2
       AND editor_session_key = $3
       AND status IN ('dispatched', 'outcome_unknown')
     RETURNING *`,
    [params.opId, params.docId, params.editorSessionKey, params.resultJson, params.now],
  );
}

export async function recordCloudDocLiveOpClientAckInTx(
  tx: Database,
  params: {
    opId: string;
    docId: string;
    editorGeneration: number;
    editorSessionKey: string;
    editorRoomId?: string | null;
    now: number;
  },
): Promise<DbCloudDocLiveOpRow | null> {
  if (params.editorRoomId) {
    return tx.queryOne<DbCloudDocLiveOpRow>(
      `UPDATE cloud_doc_live_ops
       SET client_ack_at = COALESCE(client_ack_at, $5),
           updated_at = $5
       WHERE op_id = $1
         AND doc_id = $2
         AND editor_generation = $3
         AND editor_session_key = $4
         AND editor_room_id = $6
         AND status IN ('dispatched', 'outcome_unknown')
       RETURNING *`,
      [params.opId, params.docId, params.editorGeneration, params.editorSessionKey, params.now, params.editorRoomId],
    );
  }
  return tx.queryOne<DbCloudDocLiveOpRow>(
    `UPDATE cloud_doc_live_ops
     SET client_ack_at = COALESCE(client_ack_at, $5),
         updated_at = $5
     WHERE op_id = $1
       AND doc_id = $2
       AND editor_generation = $3
       AND editor_session_key = $4
       AND status IN ('dispatched', 'outcome_unknown')
     RETURNING *`,
    [params.opId, params.docId, params.editorGeneration, params.editorSessionKey, params.now],
  );
}

export async function recordCloudDocLiveOpPutFileVersionInTx(
  tx: Database,
  params: {
    docId: string;
    sessionKey: string;
    roomId: string;
    committedVersion: number;
    now: number;
  },
): Promise<void> {
  await tx.execute(
    `UPDATE cloud_doc_live_ops
     SET room_put_file_version = $4,
         updated_at = $5
     WHERE doc_id = $1
       AND editor_session_key = $2
       AND editor_room_id = $3
       AND status IN ('dispatched', 'outcome_unknown')
       AND room_closed_at IS NULL`,
    [params.docId, params.sessionKey, params.roomId, params.committedVersion, params.now],
  );
}

export async function markCloudDocLiveOpsRoomClosedInTx(
  tx: Database,
  params: {
    docId: string;
    sessionKey: string;
    roomId: string;
    finalCommittedVersion?: number | null;
    finalStorageKey?: string | null;
    requirePutFileProof?: boolean;
    now: number;
  },
): Promise<void> {
  if (params.requirePutFileProof) {
    await tx.execute(
      `UPDATE cloud_doc_live_ops
       SET room_closed_at = COALESCE(room_closed_at, $4),
           final_committed_version = COALESCE(final_committed_version, room_put_file_version),
           final_storage_key = COALESCE(final_storage_key, $5),
           updated_at = $4
       WHERE doc_id = $1
         AND editor_session_key = $2
         AND editor_room_id = $3
         AND status IN ('dispatched', 'outcome_unknown')
         AND room_closed_at IS NULL
         AND room_put_file_version IS NOT NULL`,
      [params.docId, params.sessionKey, params.roomId, params.now, params.finalStorageKey ?? null],
    );
    return;
  }
  await tx.execute(
    `UPDATE cloud_doc_live_ops
     SET room_closed_at = COALESCE(room_closed_at, $4),
         final_committed_version = COALESCE(final_committed_version, $5),
         final_storage_key = COALESCE(final_storage_key, $6),
         updated_at = $4
     WHERE doc_id = $1
       AND editor_session_key = $2
       AND editor_room_id = $3
       AND status IN ('dispatched', 'outcome_unknown')
       AND room_closed_at IS NULL`,
    [params.docId, params.sessionKey, params.roomId, params.now, params.finalCommittedVersion ?? null, params.finalStorageKey ?? null],
  );
}

export async function deletePreMutationFallbackLiveOpInTx(
  tx: Database,
  opId: string,
  leaseToken: string,
): Promise<void> {
  await tx.execute(
    `DELETE FROM cloud_doc_live_ops
     WHERE op_id = $1
       AND status = 'fallback_in_progress'
       AND fallback_lease_token = $2`,
    [opId, leaseToken],
  );
}

export async function reconcileCloudDocLiveOpOnRoomCloseInTx(
  tx: Database,
  params: {
    opId: string;
    docId: string;
    editorSessionKey: string;
    nextStatus: 'reconciled_applied' | 'applied_live' | 'expired_unknown';
    resultJson: string;
    finalCommittedVersion?: number | null;
    finalStorageKey?: string | null;
    roomClosedAt?: number | null;
    now: number;
  },
): Promise<DbCloudDocLiveOpRow | null> {
  return tx.queryOne<DbCloudDocLiveOpRow>(
    `UPDATE cloud_doc_live_ops
     SET status = $4,
         result_json = $5,
         room_closed_at = COALESCE(room_closed_at, $7),
         final_committed_version = COALESCE(final_committed_version, $8),
         final_storage_key = COALESCE(final_storage_key, $9),
         updated_at = $6
     WHERE op_id = $1
       AND doc_id = $2
       AND editor_session_key = $3
       AND status IN ('dispatched', 'outcome_unknown')
     RETURNING *`,
    [
      params.opId,
      params.docId,
      params.editorSessionKey,
      params.nextStatus,
      params.resultJson,
      params.now,
      params.roomClosedAt ?? null,
      params.finalCommittedVersion ?? null,
      params.finalStorageKey ?? null,
    ],
  );
}

export async function findMatchingClosedSessionProofForOp(
  db: Database,
  op: DbCloudDocLiveOpRow,
): Promise<DbCloudDocEditorSessionRow | null> {
  if (!op.editor_room_id) return null;
  if (op.created_seq != null) {
    const seq = Number(op.created_seq);
    return db.queryOne<DbCloudDocEditorSessionRow>(
      `SELECT doc_id, session_key, session_id, engine, status, room_id, policy_v, expires_at, last_seen_at,
              closed_at, closed_seq, put_file_at, put_file_seq, final_committed_version, final_storage_key
       FROM cloud_doc_editor_sessions
       WHERE doc_id = $1
         AND room_id = $2
         AND status = 'closed'
         AND closed_seq IS NOT NULL
         AND closed_seq > $3
         AND (engine <> 'collabora' OR (put_file_seq IS NOT NULL AND put_file_seq > $3))
       ORDER BY closed_seq ASC
       LIMIT 1`,
      [op.doc_id, op.editor_room_id, seq],
    );
  }
  const createdAt = Number(op.created_at);
  return db.queryOne<DbCloudDocEditorSessionRow>(
    `SELECT doc_id, session_key, session_id, engine, status, room_id, policy_v, expires_at, last_seen_at,
            closed_at, closed_seq, put_file_at, put_file_seq, final_committed_version, final_storage_key
     FROM cloud_doc_editor_sessions
     WHERE doc_id = $1
       AND room_id = $2
       AND status = 'closed'
       AND closed_at IS NOT NULL
       AND closed_at >= $3
       AND (engine <> 'collabora' OR (put_file_seq IS NOT NULL AND put_file_at IS NOT NULL AND put_file_at >= $3))
     ORDER BY closed_at ASC
     LIMIT 1`,
    [op.doc_id, op.editor_room_id, createdAt],
  );
}

export async function listClosedEditorSessionsWithStorageKeys(
  db: Database,
  docId: string,
  sessionKey: string,
): Promise<DbCloudDocEditorSessionRow[]> {
  return db.query<DbCloudDocEditorSessionRow>(
    `SELECT doc_id, session_key, session_id, engine, status, room_id, policy_v, expires_at, last_seen_at,
            closed_at, closed_seq, put_file_at, put_file_seq, final_committed_version, final_storage_key
     FROM cloud_doc_editor_sessions
     WHERE doc_id = $1 AND session_key = $2 AND status = 'closed'`,
    [docId, sessionKey],
  );
}

export async function deleteResolvedClosedEditorSessions(
  db: Database,
  docId: string,
  roomId: string,
): Promise<void> {
  await db.execute(
    `DELETE FROM cloud_doc_editor_sessions es
     WHERE es.doc_id = $1
       AND es.room_id = $2
       AND es.status = 'closed'
       AND es.closed_seq IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM cloud_doc_live_ops op
         WHERE op.doc_id = es.doc_id
           AND op.editor_room_id = es.room_id
           AND op.status IN ('pending_dispatch', 'dispatched', 'outcome_unknown')
       )`,
    [docId, roomId],
  );
}

export async function isStorageKeyPinnedByPendingLiveProof(
  db: Database,
  docId: string,
  storageKey: string,
  now = Date.now(),
): Promise<boolean> {
  const row = await db.queryOne<{ pinned: number }>(
    `SELECT 1 AS pinned
     WHERE EXISTS (
       SELECT 1 FROM cloud_doc_live_ops op
       WHERE op.doc_id = $1
         AND op.status IN ('pending_dispatch', 'dispatched', 'outcome_unknown')
         AND op.final_storage_key = $2
     )
     OR EXISTS (
       SELECT 1
       FROM cloud_doc_editor_sessions es
       JOIN cloud_doc_live_ops op
         ON op.doc_id = es.doc_id
        AND op.editor_room_id = es.room_id
       WHERE es.doc_id = $1
         AND es.status = 'closed'
         AND es.final_storage_key = $2
         AND op.status IN ('pending_dispatch', 'dispatched', 'outcome_unknown')
         AND (es.engine <> 'collabora' OR es.put_file_seq IS NOT NULL OR es.put_file_at IS NOT NULL)
     )
     OR EXISTS (
       SELECT 1
       FROM cloud_doc_wopi_locks wl
       JOIN cloud_doc_live_ops op
         ON op.doc_id = wl.doc_id
        AND op.editor_room_id = wl.lock_instance_id
       WHERE wl.doc_id = $1
         AND wl.put_file_storage_key = $2
         AND wl.expires_at > $3
         AND op.status IN ('pending_dispatch', 'dispatched', 'outcome_unknown')
     )`,
    [docId, storageKey, now],
  );
  return row !== null;
}
