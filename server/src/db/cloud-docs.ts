import { randomUUID } from 'node:crypto';
import type { Database } from './client.js';
import type {
  CloudDocAiIndexMode,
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
  CLOUD_DOCS_RECENT_DEFAULT_LIMIT,
  CLOUD_DOCS_RECENT_MAX_LIMIT,
  CLOUD_SKILL_DOCS_INDEX_FOLD_TOP_DOCS,
  CLOUD_SKILL_DOCS_INDEX_MAX_CHARS,
  CLOUD_SKILL_DOCS_INDEX_MAX_ITEMS,
  buildRecentDocumentSourceKey,
  isDefaultSkillDocName,
  isDefaultSkillFolderName,
  isMarkdownFilePath,
  normalizeCloudDocAiIndexMode,
  normalizeRecentFilePath,
  sanitizeCloudDocAiSummary,
} from '../../../shared/cloud-docs.js';
import { buildStartupCloudSkillDocsText } from '../../../shared/memory-recall-format.js';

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
  ai_index_mode?: CloudDocAiIndexMode;
  ai_summary?: string;
  created_at: number | string;
  updated_at: number | string;
  last_opened_at: number | string | null;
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

export function rowToCloudDocItem(row: CloudDocRow): CloudDocItem {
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
  const existing = await getCloudDocFolderById(db, params.userId, params.folderId);
  if (!existing) return null;

  const nextName = params.name ?? existing.name;
  const nextParentId = params.hasParentId ? (params.parentId ?? null) : existing.parent_id;
  const nextAiIndexMode = params.aiIndexMode !== undefined
    ? normalizeCloudDocAiIndexMode(params.aiIndexMode)
    : normalizeCloudDocAiIndexMode(existing.ai_index_mode);
  const now = Date.now();

  await db.execute(
    `UPDATE cloud_doc_folders
     SET name = $1, parent_id = $2, updated_at = $3
     WHERE id = $4 AND user_id = $5`,
    [nextName, nextParentId, now, params.folderId, params.userId],
  );
  if (params.aiIndexMode !== undefined) {
    await db.execute(
      `UPDATE cloud_doc_folders
       SET ai_index_mode = $1, updated_at = $2
       WHERE id = $3 AND user_id = $4`,
      [nextAiIndexMode, now, params.folderId, params.userId],
    );
  }

  return {
    id: existing.id,
    userId: existing.user_id,
    parentId: nextParentId,
    name: nextName,
    aiIndexMode: nextAiIndexMode,
    createdAt: toNum(existing.created_at),
    updatedAt: now,
  };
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

export async function deleteCloudDocFolderTree(
  db: Database,
  userId: string,
  folderId: string,
): Promise<{ deletedFolderIds: string[]; storageKeys: string[] } | null> {
  return runInTx(db, async (tx) => {
    const folders = await tx.query<CloudDocFolderRow>(
      `SELECT id, user_id, parent_id, name, created_at, updated_at
       FROM cloud_doc_folders
       WHERE user_id = $1`,
      [userId],
    );
    const root = folders.find((f) => f.id === folderId);
    if (!root) return null;

    const toDelete = new Set<string>([folderId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const f of folders) {
        if (f.parent_id && toDelete.has(f.parent_id) && !toDelete.has(f.id)) {
          toDelete.add(f.id);
          changed = true;
        }
      }
    }

    const folderIds = [...toDelete];
    const docs = await tx.query<{ id: string; folder_id: string | null; storage_key: string }>(
      `SELECT id, folder_id, storage_key FROM cloud_docs WHERE user_id = $1`,
      [userId],
    );
    const docsInTree = docs.filter((d) => d.folder_id && toDelete.has(d.folder_id));
    const storageKeys = docsInTree.map((d) => d.storage_key);

    for (const d of docsInTree) {
      await tx.execute(`DELETE FROM recent_documents WHERE cloud_doc_id = $1`, [d.id]);
      await tx.execute(`DELETE FROM cloud_doc_shares WHERE target_kind = 'doc' AND target_id = $1`, [d.id]);
      await tx.execute(`DELETE FROM cloud_docs WHERE id = $1 AND user_id = $2`, [d.id, userId]);
    }
    for (const fid of folderIds) {
      await tx.execute(`DELETE FROM cloud_doc_shares WHERE target_kind = 'folder' AND target_id = $1`, [fid]);
      await tx.execute(`DELETE FROM cloud_doc_folders WHERE id = $1 AND user_id = $2`, [fid, userId]);
    }

    return { deletedFolderIds: folderIds, storageKeys };
  });
}

// ── Cloud Docs ────────────────────────────────────────────────────────────────

export async function listCloudDocs(
  db: Database,
  userId: string,
  options?: { folderId?: string | null; allFolders?: boolean; search?: string },
): Promise<CloudDocItem[]> {
  const rows = await db.query<CloudDocRow>(
    `SELECT id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
            storage_key, doc_version, ai_index_mode, ai_summary, created_at, updated_at, last_opened_at
     FROM cloud_docs
     WHERE user_id = $1
     ORDER BY updated_at DESC, created_at DESC`,
    [userId],
  );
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
              storage_key, doc_version, ai_index_mode, ai_summary, created_at, updated_at, last_opened_at
       FROM cloud_docs
       WHERE id = $1 AND user_id = $2`,
      [docId, userId],
    );
  }
  return db.queryOne<CloudDocRow>(
    `SELECT id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
            storage_key, doc_version, ai_index_mode, ai_summary, created_at, updated_at, last_opened_at
     FROM cloud_docs
     WHERE id = $1`,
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
  },
): Promise<CloudDocRow> {
  const now = Date.now();
  const aiIndexMode = normalizeCloudDocAiIndexMode(params.aiIndexMode);
  const aiSummary = sanitizeCloudDocAiSummary(params.aiSummary);
  const row = await db.queryOne<CloudDocRow>(
    `INSERT INTO cloud_docs (
       id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
       storage_key, doc_version, created_at, updated_at, last_opened_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     RETURNING id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
       storage_key, doc_version, ai_index_mode, ai_summary, created_at, updated_at, last_opened_at`,
    [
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
      now,
      now,
      null,
    ],
  );
  if (!row) {
    throw new Error('cloud_doc_insert_missing_returning_row');
  }
  if (aiIndexMode !== 'auto' || aiSummary.length > 0) {
    await db.execute(
      `UPDATE cloud_docs
       SET ai_index_mode = $1, ai_summary = $2
       WHERE id = $3 AND user_id = $4`,
      [aiIndexMode, aiSummary, params.id, params.userId],
    );
    row.ai_index_mode = aiIndexMode;
    row.ai_summary = aiSummary;
  }
  return row;
}

export async function updateCloudDocMetadata(
  db: Database,
  params: {
    userId: string;
    docId: string;
    name?: string;
    ext?: string;
    mimeType?: string;
    folderId?: string | null;
    hasFolderId?: boolean;
    expectedVersion?: number;
    aiIndexMode?: CloudDocAiIndexMode;
    aiSummary?: string;
  },
): Promise<CloudDocRow | null> {
  const existing = await getCloudDocById(db, params.docId, params.userId);
  if (!existing) return null;
  const currentVersion = parseCloudDocVersion(existing.doc_version);
  if (currentVersion === null) return null;
  if (params.expectedVersion !== undefined && params.expectedVersion !== currentVersion) {
    return null;
  }

  const nextName = params.name ?? existing.name;
  const nextExt = params.ext ?? existing.ext;
  const nextMime = params.mimeType ?? existing.mime_type;
  const nextFolderId = params.hasFolderId ? (params.folderId ?? null) : existing.folder_id;
  const nextAiIndexMode = params.aiIndexMode !== undefined
    ? normalizeCloudDocAiIndexMode(params.aiIndexMode)
    : normalizeCloudDocAiIndexMode(existing.ai_index_mode);
  const nextAiSummary = params.aiSummary !== undefined
    ? sanitizeCloudDocAiSummary(params.aiSummary)
    : (typeof existing.ai_summary === 'string' ? existing.ai_summary : '');
  const hasAiFieldChange = params.aiIndexMode !== undefined || params.aiSummary !== undefined;
  const now = Date.now();

  if (params.expectedVersion !== undefined) {
    const row = await db.queryOne<CloudDocRow>(
      `UPDATE cloud_docs
       SET name = $1, ext = $2, mime_type = $3, folder_id = $4, updated_at = $5
       WHERE id = $6 AND user_id = $7 AND doc_version = $8
       RETURNING id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
         storage_key, doc_version, ai_index_mode, ai_summary, created_at, updated_at, last_opened_at`,
      [nextName, nextExt, nextMime, nextFolderId, now, params.docId, params.userId, params.expectedVersion],
    );
    if (!row) return null;
    if (hasAiFieldChange) {
      await db.execute(
        `UPDATE cloud_docs
         SET ai_index_mode = $1, ai_summary = $2
         WHERE id = $3 AND user_id = $4`,
        [nextAiIndexMode, nextAiSummary, params.docId, params.userId],
      );
      row.ai_index_mode = nextAiIndexMode;
      row.ai_summary = nextAiSummary;
    }
    return row;
  }

  await db.execute(
    `UPDATE cloud_docs
     SET name = $1, ext = $2, mime_type = $3, folder_id = $4, updated_at = $5
     WHERE id = $6 AND user_id = $7`,
    [nextName, nextExt, nextMime, nextFolderId, now, params.docId, params.userId],
  );
  if (hasAiFieldChange) {
    await db.execute(
      `UPDATE cloud_docs
       SET ai_index_mode = $1, ai_summary = $2
       WHERE id = $3 AND user_id = $4`,
      [nextAiIndexMode, nextAiSummary, params.docId, params.userId],
    );
  }

  return {
    ...existing,
    name: nextName,
    ext: nextExt,
    mime_type: nextMime,
    folder_id: nextFolderId,
    ai_index_mode: nextAiIndexMode,
    ai_summary: nextAiSummary,
    updated_at: now,
  };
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
    aiSummary?: string;
  },
): Promise<CommitCloudDocResult> {
  const nextVersion = params.bumpVersion ? params.expectedVersion + 1 : params.expectedVersion;
  const now = Date.now();
  const hasMetadataUpdate = params.name !== undefined || params.hasFolderId === true;
  const row = hasMetadataUpdate
    ? await db.queryOne<CloudDocRow>(
      `UPDATE cloud_docs
       SET storage_key = $1, size_bytes = $2, content_sha256 = $3, doc_version = $4, updated_at = $5,
           name = COALESCE($9, name),
           ext = COALESCE($10, ext),
           mime_type = COALESCE($11, mime_type),
           folder_id = CASE WHEN $12::boolean THEN $13 ELSE folder_id END
       WHERE id = $6 AND user_id = $7 AND doc_version = $8
       RETURNING id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
         storage_key, doc_version, ai_index_mode, ai_summary, created_at, updated_at, last_opened_at`,
      [
        params.newStorageKey,
        params.sizeBytes,
        params.contentSha256,
        nextVersion,
        now,
        params.docId,
        params.userId,
        params.expectedVersion,
        params.name ?? null,
        params.ext ?? null,
        params.mimeType ?? null,
        params.hasFolderId === true,
        params.folderId ?? null,
      ],
    )
    : await db.queryOne<CloudDocRow>(
      `UPDATE cloud_docs
       SET storage_key = $1, size_bytes = $2, content_sha256 = $3, doc_version = $4, updated_at = $5
       WHERE id = $6 AND user_id = $7 AND doc_version = $8
       RETURNING id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
         storage_key, doc_version, ai_index_mode, ai_summary, created_at, updated_at, last_opened_at`,
      [
        params.newStorageKey,
        params.sizeBytes,
        params.contentSha256,
        nextVersion,
        now,
        params.docId,
        params.userId,
        params.expectedVersion,
      ],
    );
  if (!row) return { status: 'conflict' };
  if (params.aiSummary !== undefined) {
    const cleanSummary = sanitizeCloudDocAiSummary(params.aiSummary);
    await db.execute(
      `UPDATE cloud_docs
       SET ai_index_mode = $1, ai_summary = $2
       WHERE id = $3 AND user_id = $4`,
      [normalizeCloudDocAiIndexMode(row.ai_index_mode), cleanSummary, params.docId, params.userId],
    );
    row.ai_summary = cleanSummary;
  }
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

export async function deleteCloudDocRecord(
  db: Database,
  docId: string,
  userId: string,
): Promise<CloudDocRow | null> {
  return runInTx(db, async (tx) => {
    const existing = await getCloudDocById(tx, docId, userId);
    if (!existing) return null;
    await tx.execute(`DELETE FROM recent_documents WHERE cloud_doc_id = $1`, [docId]);
    await tx.execute(`DELETE FROM cloud_doc_shares WHERE target_kind = 'doc' AND target_id = $1`, [docId]);
    await tx.execute(`DELETE FROM cloud_docs WHERE id = $1 AND user_id = $2`, [docId, userId]);
    return existing;
  });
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
  const clamped = Math.max(1, Math.min(CLOUD_DOCS_RECENT_MAX_LIMIT, Math.floor(limit || CLOUD_DOCS_RECENT_DEFAULT_LIMIT)));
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
  const teams = await listUserTeamsForCloudDocs(db, userId);
  return new Map(teams.map((t) => [t.id, t.name]));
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
  if (existing) {
    shareId = existing.id;
    await db.execute(
      `UPDATE cloud_doc_shares
       SET role = $1, allow_download = $2, updated_at = $3
       WHERE id = $4`,
      [params.role, params.allowDownload, now, shareId],
    );
  } else {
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
  return found;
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
  params: { shareId: string; createdBy: string },
): Promise<boolean> {
  const now = Date.now();
  const res = await db.execute(
    `UPDATE cloud_doc_shares
     SET revoked_at = $1, updated_at = $2
     WHERE id = $3 AND created_by = $4 AND revoked_at IS NULL`,
    [now, now, params.shareId, params.createdBy],
  );
  return res.changes > 0;
}

export function formatCloudDocOwnerName(
  user: Pick<UserStatusRow, 'id' | 'username' | 'display_name'>,
): string {
  return user.display_name || user.username || user.id;
}

export async function resolveCloudDocAccess(
  db: Database,
  docId: string,
  userId: string,
): Promise<CloudDocAccessResult> {
  const doc = await getCloudDocById(db, docId);
  if (!doc) return { allowed: false, reason: 'not_found' };

  const actingUser = await db.queryOne<UserStatusRow>(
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

  const ownerUser = await db.queryOne<UserStatusRow>(
    'SELECT id, status, username, display_name FROM users WHERE id = $1',
    [doc.user_id],
  );
  if (!ownerUser || ownerUser.status !== 'active') {
    return { allowed: false, reason: 'access_denied' };
  }
  const ownerName = formatCloudDocOwnerName(ownerUser);

  const userTeamMap = await getUserTeamMap(db, userId);

  // 1. Doc-level share strictly overrides any ancestor folder share
  const docShares = await getActiveSharesByTarget(db, 'doc', doc.id);
  const docGrant = pickGrantFromShares(docShares, userId, userTeamMap);
  if (docGrant) {
    return {
      allowed: true,
      isOwner: false,
      canManageShare: false,
      role: docGrant.role,
      allowDownload: docGrant.allowDownload,
      sharedVia: 'doc',
      sharedTeamName: docGrant.sharedTeamName,
      ownerName,
      doc,
    };
  }

  // 2. Walk ancestor folders (nearest folder wins)
  let curFolderId = doc.folder_id;
  const visited = new Set<string>();
  let depth = 0;
  while (curFolderId && !visited.has(curFolderId) && depth < 64) {
    visited.add(curFolderId);
    depth += 1;
    const folder = await getCloudDocFolderById(db, doc.user_id, curFolderId);
    if (!folder) break;
    const folderShares = await getActiveSharesByTarget(db, 'folder', folder.id);
    const folderGrant = pickGrantFromShares(folderShares, userId, userTeamMap);
    if (folderGrant) {
      return {
        allowed: true,
        isOwner: false,
        canManageShare: false,
        role: folderGrant.role,
        allowDownload: folderGrant.allowDownload,
        sharedVia: 'folder',
        sharedTeamName: folderGrant.sharedTeamName,
        ownerName,
        doc,
      };
    }
    curFolderId = folder.parent_id;
  }

  return { allowed: false, reason: 'access_denied' };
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
  let depth = 0;
  while (curId && !visited.has(curId) && depth < 64) {
    visited.add(curId);
    depth += 1;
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

export async function listSharedCloudItemsForUser(
  db: Database,
  userId: string,
  options?: { folderId?: string | null; allFolders?: boolean; search?: string },
): Promise<{ sharedFolders: SharedCloudFolderItem[]; sharedDocs: SharedCloudDocItem[] }> {
  const actingUser = await db.queryOne<UserStatusRow>(
    'SELECT id, status, username, display_name FROM users WHERE id = $1',
    [userId],
  );
  if (!actingUser || actingUser.status !== 'active') {
    return { sharedFolders: [], sharedDocs: [] };
  }

  const userTeamMap = await getUserTeamMap(db, userId);
  const teamIds = [...userTeamMap.keys()];
  const [directUserShares, teamShares] = await Promise.all([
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
  ]);

  const relevantShares = [...directUserShares, ...teamShares];
  if (relevantShares.length === 0) {
    return { sharedFolders: [], sharedDocs: [] };
  }

  const sharesByTargetKey = new Map<string, CloudDocShareRow[]>();
  const directFolderIds = new Set<string>();
  const directDocIds = new Set<string>();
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
    return { sharedFolders: [], sharedDocs: [] };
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
    return { sharedFolders: [], sharedDocs: [] };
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
              storage_key, doc_version, ai_index_mode, ai_summary, created_at, updated_at, last_opened_at
       FROM cloud_docs
       WHERE user_id = ANY($1::text[])
       ORDER BY updated_at DESC, created_at DESC`,
      [activeOwnerIds],
    ),
  ]);

  const ownerFoldersCache = new Map<string, CloudDocFolderRow[]>();
  for (const f of allOwnerFolders) {
    const list = ownerFoldersCache.get(f.user_id) ?? [];
    list.push(f);
    ownerFoldersCache.set(f.user_id, list);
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

    const resolveFolderGrantFromLoaded = (folderId: string) => {
      let curId: string | null = folderId;
      const visited = new Set<string>();
      let depth = 0;
      while (curId && !visited.has(curId) && depth < 64) {
        visited.add(curId);
        depth += 1;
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
      allAccessibleFolders.push({
        ...rowToCloudDocFolder(f),
        role: grant.role,
        allowDownload: grant.allowDownload,
        ownerName,
        ownerUsername,
        sharedTeamName: grant.sharedTeamName,
      });
    }

    for (const d of dRows) {
      const docGrant = pickGrantFromShares(sharesByTargetKey.get(`doc:${d.id}`) ?? [], userId, userTeamMap);
      const folderGrant = d.folder_id ? resolveFolderGrantFromLoaded(d.folder_id) : null;
      const effectiveGrant = docGrant ?? folderGrant;
      if (!effectiveGrant) continue;
      const folderName = d.folder_id ? (fById.get(d.folder_id)?.name ?? null) : null;
      allAccessibleDocs.push({
        ...rowToCloudDocItem(d),
        role: effectiveGrant.role,
        allowDownload: effectiveGrant.allowDownload,
        ownerName,
        ownerUsername,
        sharedVia: docGrant ? 'doc' : 'folder',
        sharedTeamName: effectiveGrant.sharedTeamName,
        folderName,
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

  return { sharedFolders, sharedDocs };
}

interface SkillFolderEvaluation {
  excluded: boolean;
  indexed: boolean;
  folderPath: string;
}

function evaluateFolderChain<T extends { id: string; parentId: string | null; name: string; aiIndexMode?: CloudDocAiIndexMode }>(
  folderId: string,
  folderMap: ReadonlyMap<string, T>,
  isRootFolder: (folder: T) => boolean,
): SkillFolderEvaluation {
  const names: string[] = [];
  let curId: string | null = folderId;
  const visited = new Set<string>();
  let excluded = false;
  let indexed = false;

  while (curId && !visited.has(curId) && visited.size < 64) {
    visited.add(curId);
    const folder = folderMap.get(curId);
    if (!folder) break;
    names.unshift(folder.name);
    const mode = normalizeCloudDocAiIndexMode(folder.aiIndexMode);
    if (mode === 'exclude') {
      excluded = true;
    } else if (!excluded) {
      if (mode === 'pin' || (mode === 'auto' && isRootFolder(folder) && isDefaultSkillFolderName(folder.name))) {
        indexed = true;
      }
    }
    if (!folder.parentId || !folderMap.has(folder.parentId)) break;
    curId = folder.parentId;
  }

  return {
    excluded,
    indexed: !excluded && indexed,
    folderPath: names.join('/'),
  };
}

export async function listCloudSkillDocsIndex(
  db: Database,
  userId: string,
): Promise<CloudSkillDocIndexResponse> {
  const actingUser = await db.queryOne<UserStatusRow>(
    'SELECT id, status, username, display_name FROM users WHERE id = $1',
    [userId],
  );
  if (!actingUser || actingUser.status !== 'active') {
    return { docs: [], foldedFolders: [], totalMatched: 0, truncated: false };
  }

  const [ownFolders, ownDocs, shared] = await Promise.all([
    listCloudDocFolders(db, userId),
    listCloudDocs(db, userId, { allFolders: true }),
    listSharedCloudItemsForUser(db, userId, { allFolders: true }),
  ]);

  const ownFolderMap = new Map(ownFolders.map((f) => [f.id, f]));
  const ownFolderEvalCache = new Map<string, SkillFolderEvaluation>();
  const getOwnFolderEval = (folderId: string): SkillFolderEvaluation => {
    let cached = ownFolderEvalCache.get(folderId);
    if (!cached) {
      cached = evaluateFolderChain(folderId, ownFolderMap, (f) => f.parentId === null);
      ownFolderEvalCache.set(folderId, cached);
    }
    return cached;
  };

  const sharedFolderMap = new Map(shared.sharedFolders.map((f) => [f.id, f]));
  const sharedFolderEvalCache = new Map<string, SkillFolderEvaluation>();
  const getSharedFolderEval = (folderId: string): SkillFolderEvaluation => {
    let cached = sharedFolderEvalCache.get(folderId);
    if (!cached) {
      cached = evaluateFolderChain(
        folderId,
        sharedFolderMap,
        (f) => !f.parentId || !sharedFolderMap.has(f.parentId),
      );
      sharedFolderEvalCache.set(folderId, cached);
    }
    return cached;
  };

  type MatchedSkillCandidate = CloudSkillDocIndexItem & { folderName: string | null };
  const seenDocIds = new Set<string>();
  const matched: MatchedSkillCandidate[] = [];

  for (const doc of ownDocs) {
    if (seenDocIds.has(doc.id)) continue;
    const docMode = normalizeCloudDocAiIndexMode(doc.aiIndexMode);
    if (docMode === 'exclude') continue;
    const folderEval = doc.folderId ? getOwnFolderEval(doc.folderId) : null;
    const included =
      docMode === 'pin'
      || (!folderEval?.excluded && ((folderEval?.indexed ?? false) || isDefaultSkillDocName(doc.name)));
    if (!included) continue;
    seenDocIds.add(doc.id);
    const folder = doc.folderId ? ownFolderMap.get(doc.folderId) : undefined;
    matched.push({
      id: doc.id,
      name: doc.name,
      folderId: doc.folderId,
      folderPath: folderEval?.folderPath || null,
      folderName: folder?.name ?? null,
      summary: sanitizeCloudDocAiSummary(doc.aiSummary ?? ''),
      aiIndexMode: docMode,
      shared: false,
      ownerName: null,
      updatedAt: doc.updatedAt,
    });
  }

  for (const doc of shared.sharedDocs) {
    if (seenDocIds.has(doc.id)) continue;
    const docMode = normalizeCloudDocAiIndexMode(doc.aiIndexMode);
    if (docMode === 'exclude') continue;
    const folderEval = doc.folderId && sharedFolderMap.has(doc.folderId)
      ? getSharedFolderEval(doc.folderId)
      : null;
    const included =
      docMode === 'pin'
      || (!folderEval?.excluded && ((folderEval?.indexed ?? false) || isDefaultSkillDocName(doc.name)));
    if (!included) continue;
    seenDocIds.add(doc.id);
    const folder = doc.folderId ? sharedFolderMap.get(doc.folderId) : undefined;
    matched.push({
      id: doc.id,
      name: doc.name,
      folderId: doc.folderId,
      folderPath: folderEval?.folderPath || doc.folderName || null,
      folderName: folder?.name ?? doc.folderName ?? null,
      summary: sanitizeCloudDocAiSummary(doc.aiSummary ?? ''),
      aiIndexMode: docMode,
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

  const totalMatched = matched.length;
  if (totalMatched === 0) {
    return { docs: [], foldedFolders: [], totalMatched: 0, truncated: false };
  }

  const stripCandidate = ({ folderName: _fn, ...rest }: MatchedSkillCandidate): CloudSkillDocIndexItem => rest;
  const buildFoldedFromOverflow = (overflow: readonly MatchedSkillCandidate[]): CloudSkillDocIndexFolderSummary[] => {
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
  };

  if (totalMatched <= CLOUD_SKILL_DOCS_INDEX_MAX_ITEMS) {
    const fullDocs = matched.map(stripCandidate);
    const fullCandidate: CloudSkillDocIndexResponse = {
      docs: fullDocs,
      foldedFolders: [],
      totalMatched,
      truncated: false,
    };
    if (buildStartupCloudSkillDocsText(fullCandidate).length <= CLOUD_SKILL_DOCS_INDEX_MAX_CHARS) {
      return fullCandidate;
    }
  }

  let keepCount = Math.min(CLOUD_SKILL_DOCS_INDEX_FOLD_TOP_DOCS, totalMatched);
  if (totalMatched <= CLOUD_SKILL_DOCS_INDEX_MAX_ITEMS && keepCount === totalMatched) {
    keepCount = Math.max(1, totalMatched - 1);
  }
  while (keepCount > 1) {
    const kept = matched.slice(0, keepCount).map(stripCandidate);
    const foldedFolders = buildFoldedFromOverflow(matched.slice(keepCount));
    const rendered = buildStartupCloudSkillDocsText({
      docs: kept,
      foldedFolders,
      totalMatched,
      truncated: true,
    });
    if (rendered.length <= CLOUD_SKILL_DOCS_INDEX_MAX_CHARS) {
      return { docs: kept, foldedFolders, totalMatched, truncated: true };
    }
    keepCount -= 1;
  }

  const minKept = matched.slice(0, 1).map(stripCandidate);
  return {
    docs: minKept,
    foldedFolders: buildFoldedFromOverflow(matched.slice(1)),
    totalMatched,
    truncated: totalMatched > 1,
  };
}
