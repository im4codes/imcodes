/**
 * Zero-Neo4j, zero-LLM lightweight folder Wiki index generator.
 *
 * Produces a human- & AI-editable Markdown Cloud Doc summarizing all
 * accessible documents in a folder tree with canonical `[CloudDoc: <name> | id=<docId>]`
 * cross-links, summaries, index statuses, and top section headings extracted from
 * `cloud_doc_chunks`.
 */

import { randomUUID } from 'node:crypto';
import {
  CLOUD_DOC_DEFAULT_WIKI_NAME,
  CLOUD_DOC_MAX_WIKI_OUTLINE_HEADINGS,
  CLOUD_DOC_ROOT_FOLDER_KEY,
  CLOUD_DOC_SEARCH_ERROR_CODES,
  CLOUD_DOC_VECTOR_INDEX_STATUSES,
  CLOUD_DOC_WIKI_ACTIONS,
  CLOUD_DOC_WIKI_MAX_NAME_CHARS,
  type CloudDocVectorIndexStatus,
  type CloudDocWikiIndexResponse,
} from '../../../shared/cloud-doc-search.js';
import { formatCloudDocCitation } from '../../../shared/cloud-docs.js';
import type { Database } from '../db/client.js';
import {
  commitCloudDocContent,
  getCloudDocByIdForUpdate,
  insertCloudDoc,
  isDefinitelyUncommittedDbError,
  listCloudDocFolders,
  listCloudDocs,
  listSharedCloudItemsForUser,
  resolveCloudDocAccess,
  resolveCloudDocFolderAccess,
  rowToCloudDocItem,
  type CloudDocRow,
} from '../db/cloud-docs.js';
import { lockCloudDocCommit } from '../services/cloud-doc-commit.js';
import { runWithCloudDocTx } from '../services/cloud-doc-editor-sessions.js';
import { deletePreviousStorageKeyIfNotPinned } from '../services/cloud-doc-live-ops.js';
import { buildCloudDocStorageKey, type CloudDocStorage } from '../storage/cloud-doc-storage.js';
import {
  resolveAccessibleCloudDocsForSearch,
  resolveEffectiveCloudDocVectorState,
  scheduleCloudDocVectorIndex,
  type CloudDocSharedSessionAudience,
} from './vector-index.js';

export type GenerateFolderWikiIndexResult =
  | CloudDocWikiIndexResponse
  | { ok: false; status: 400 | 403 | 404 | 409 | 500; error: string };

const MARKDOWN_MIME_TYPE = 'text/markdown; charset=utf-8';

export function normalizeWikiDocName(
  rawName: string | undefined,
): { ok: true; name: string } | { ok: false; error: string } {
  if (rawName === undefined) {
    return { ok: true, name: CLOUD_DOC_DEFAULT_WIKI_NAME };
  }
  const base = rawName.replace(/[/\\:*?"<>|\r\n\0]/g, '_').trim();
  if (!base) {
    return { ok: true, name: CLOUD_DOC_DEFAULT_WIKI_NAME };
  }
  if (base.toLowerCase().endsWith('.md')) {
    if (base.length > CLOUD_DOC_WIKI_MAX_NAME_CHARS) {
      return { ok: false, error: CLOUD_DOC_SEARCH_ERROR_CODES.WIKI_NAME_TOO_LONG };
    }
    return { ok: true, name: base };
  }
  if (base.length + 3 > CLOUD_DOC_WIKI_MAX_NAME_CHARS) {
    return { ok: false, error: CLOUD_DOC_SEARCH_ERROR_CODES.WIKI_NAME_TOO_LONG };
  }
  return { ok: true, name: `${base}.md` };
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function statusBadge(status: CloudDocVectorIndexStatus): string {
  switch (status) {
    case CLOUD_DOC_VECTOR_INDEX_STATUSES.INDEXED:
      return 'vector+lexical';
    case CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY:
      return 'lexical-only';
    case CLOUD_DOC_VECTOR_INDEX_STATUSES.UNSUPPORTED:
      return 'metadata-only';
    case CLOUD_DOC_VECTOR_INDEX_STATUSES.EMPTY:
      return CLOUD_DOC_VECTOR_INDEX_STATUSES.EMPTY;
    case CLOUD_DOC_VECTOR_INDEX_STATUSES.FAILED:
      return 'index-failed';
    case CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING:
    default:
      return CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING;
  }
}

export async function generateFolderWikiIndex(
  db: Database,
  storage: CloudDocStorage,
  params: {
    userId: string;
    folderId: string | null;
    name?: string;
    sharedAudience?: CloudDocSharedSessionAudience;
  },
): Promise<GenerateFolderWikiIndexResult> {
  const isRoot = !params.folderId || params.folderId === CLOUD_DOC_ROOT_FOLDER_KEY;
  let targetFolderId: string | null = null;
  let folderOwnerId = params.userId;
  let folderName = '根目录';

  if (!isRoot) {
    const access = await resolveCloudDocFolderAccess(db, params.folderId!, params.userId);
    if (!access.allowed) {
      return {
        ok: false,
        status: access.reason === 'not_found' ? 404 : 403,
        error: access.reason === 'not_found'
          ? CLOUD_DOC_SEARCH_ERROR_CODES.FOLDER_NOT_FOUND
          : CLOUD_DOC_SEARCH_ERROR_CODES.FORBIDDEN,
      };
    }
    if (!access.isOwner && access.role !== 'editor') {
      return { ok: false, status: 403, error: CLOUD_DOC_SEARCH_ERROR_CODES.FORBIDDEN };
    }
    targetFolderId = access.folder.id;
    folderOwnerId = access.folder.user_id;
    folderName = access.folder.name;
  }

  const nameRes = normalizeWikiDocName(params.name);
  if (!nameRes.ok) {
    return { ok: false, status: 400, error: nameRes.error };
  }
  const wikiName = nameRes.name;
  const wikiScopeKey = `wiki:${folderOwnerId}:${targetFolderId ?? CLOUD_DOC_ROOT_FOLDER_KEY}:${wikiName.toLowerCase()}`;

  return lockCloudDocCommit(wikiScopeKey, async () => {
    // Collect accessible docs & subfolders under the target folder subtree.
    const [ownFolders, ownDocs, shared] = await Promise.all([
      listCloudDocFolders(db, params.userId),
      listCloudDocs(db, params.userId, { allFolders: true }),
      listSharedCloudItemsForUser(db, params.userId, { allFolders: true }),
    ]);

    const sharedVisibleIds = params.sharedAudience
      ? new Set(
          (await resolveAccessibleCloudDocsForSearch(db, {
            userId: params.userId,
            ...(targetFolderId !== null ? { folderId: targetFolderId } : {}),
            sharedAudience: params.sharedAudience,
          })).docs.map((d) => d.id),
        )
      : null;

    const folderMap = new Map<string, { id: string; name: string; parentId: string | null }>();
    for (const f of ownFolders) {
      folderMap.set(f.id, { id: f.id, name: f.name, parentId: f.parentId ?? null });
    }
    for (const f of shared.sharedFolders) {
      if (!folderMap.has(f.id)) {
        folderMap.set(f.id, { id: f.id, name: f.name, parentId: f.parentId ?? null });
      }
    }

    // Build descendant set relative to targetFolderId.
    const inSubtreeFolders = new Map<string, string>(); // folderId -> relative path label
    if (targetFolderId === null) {
      // Root Wiki covers all user's own root docs and own folder tree.
      const resolveRel = (id: string, stack: Set<string>): string => {
        const cached = inSubtreeFolders.get(id);
        if (cached !== undefined) return cached;
        const f = ownFolders.find((item) => item.id === id);
        if (!f || stack.has(id)) return '';
        stack.add(id);
        const parentRel = f.parentId ? resolveRel(f.parentId, stack) : '';
        stack.delete(id);
        const full = parentRel ? `${parentRel} / ${f.name}` : f.name;
        inSubtreeFolders.set(id, full);
        return full;
      };
      for (const f of ownFolders) {
        resolveRel(f.id, new Set());
      }
    } else {
      inSubtreeFolders.set(targetFolderId, '');
      const childrenByParent = new Map<string, Array<{ id: string; name: string }>>();
      for (const f of folderMap.values()) {
        if (!f.parentId) continue;
        const list = childrenByParent.get(f.parentId) ?? [];
        list.push({ id: f.id, name: f.name });
        childrenByParent.set(f.parentId, list);
      }
      const queue = [targetFolderId];
      while (queue.length > 0) {
        const curId = queue.shift()!;
        const curRel = inSubtreeFolders.get(curId) ?? '';
        for (const child of childrenByParent.get(curId) ?? []) {
          if (inSubtreeFolders.has(child.id)) continue;
          inSubtreeFolders.set(child.id, curRel ? `${curRel} / ${child.name}` : child.name);
          queue.push(child.id);
        }
      }
    }

    // Check if a doc with the same name already exists in the target folder.
    const existingRows = await db.query<CloudDocRow>(
      `SELECT id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
              storage_key, doc_version, save_seq, ai_index_mode, ai_summary, ai_summary_source,
              ai_summary_content_sha256, created_at, updated_at, last_opened_at
         FROM cloud_docs
        WHERE user_id = $1
          AND ${targetFolderId === null ? 'folder_id IS NULL' : 'folder_id = $2'}`,
      targetFolderId === null ? [folderOwnerId] : [folderOwnerId, targetFolderId],
    );
    const existingWiki = existingRows.find(
      (r) => r.name.toLowerCase() === wikiName.toLowerCase(),
    ) ?? null;

    if (existingWiki) {
      if (existingWiki.ext.toLowerCase() !== '.md') {
        return { ok: false, status: 409, error: CLOUD_DOC_SEARCH_ERROR_CODES.WIKI_TARGET_NOT_MARKDOWN };
      }
      const docAccess = await resolveCloudDocAccess(db, existingWiki.id, params.userId);
      if (!docAccess.allowed || (!docAccess.isOwner && docAccess.role !== 'editor')) {
        return { ok: false, status: 403, error: CLOUD_DOC_SEARCH_ERROR_CODES.FORBIDDEN };
      }
      if (sharedVisibleIds && !sharedVisibleIds.has(existingWiki.id)) {
        return { ok: false, status: 403, error: CLOUD_DOC_SEARCH_ERROR_CODES.FORBIDDEN };
      }
    }

    // Gather candidate docs inside the subtree (excluding the Wiki doc itself).
    const candidateDocs = new Map<string, {
      id: string;
      name: string;
      ext: string;
      sizeBytes: number;
      docVersion: number;
      folderId: string | null;
      groupPath: string;
      aiSummary: string;
    }>();

    const considerDoc = (d: {
      id: string;
      name: string;
      ext: string;
      sizeBytes: number;
      docVersion: number;
      folderId: string | null;
      aiSummary?: string | null;
    }) => {
      if (existingWiki && d.id === existingWiki.id) return;
      if (sharedVisibleIds && !sharedVisibleIds.has(d.id)) return;
      if (candidateDocs.has(d.id)) return;
      const fId = d.folderId ?? null;
      if (targetFolderId === null) {
        const groupPath = fId ? (inSubtreeFolders.get(fId) ?? '') : '';
        if (fId !== null && !inSubtreeFolders.has(fId)) return;
        candidateDocs.set(d.id, {
          id: d.id,
          name: d.name,
          ext: d.ext,
          sizeBytes: Number(d.sizeBytes ?? 0),
          docVersion: Number(d.docVersion ?? 1),
          folderId: fId,
          groupPath,
          aiSummary: (d.aiSummary ?? '').trim(),
        });
      } else {
        if (!fId || !inSubtreeFolders.has(fId)) return;
        candidateDocs.set(d.id, {
          id: d.id,
          name: d.name,
          ext: d.ext,
          sizeBytes: Number(d.sizeBytes ?? 0),
          docVersion: Number(d.docVersion ?? 1),
          folderId: fId,
          groupPath: inSubtreeFolders.get(fId) ?? '',
          aiSummary: (d.aiSummary ?? '').trim(),
        });
      }
    };

    for (const d of ownDocs) considerDoc(d);
    for (const d of shared.sharedDocs) considerDoc(d);

    const docList = Array.from(candidateDocs.values()).sort(
      (a, b) => a.groupPath.localeCompare(b.groupPath) || a.name.localeCompare(b.name),
    );
    const docIds = docList.map((d) => d.id);

    // Load index status & distinct top headings from `cloud_doc_chunks` in bounded queries.
    const indexMeta = new Map<string, { status: CloudDocVectorIndexStatus; chunks: number }>();
    const headingsByDoc = new Map<string, string[]>();

    if (docIds.length > 0) {
      const statusRows = await db.query<{
        id: string;
        content_sha256: string | null;
        vector_index_sha256: string | null;
        vector_index_status: string | null;
        vector_indexed_chunks: number | string | null;
      }>(
        `SELECT id, content_sha256, vector_index_sha256, vector_index_status, vector_indexed_chunks
           FROM cloud_docs
          WHERE id = ANY($1::text[])`,
        [docIds],
      );
      for (const r of statusRows) {
        const eff = resolveEffectiveCloudDocVectorState(r);
        indexMeta.set(r.id, { status: eff.status, chunks: eff.indexedChunks });
      }

      const headingRows = await db.query<{ doc_id: string; heading_path: string }>(
        `SELECT c.doc_id, c.heading_path
           FROM cloud_doc_chunks c
           JOIN cloud_docs d ON d.id = c.doc_id
          WHERE c.doc_id = ANY($1::text[])
            AND c.content_sha256 = d.content_sha256
            AND c.heading_path <> ''
          ORDER BY c.doc_id ASC, c.chunk_index ASC`,
        [docIds],
      );
      for (const hr of headingRows) {
        const list = headingsByDoc.get(hr.doc_id) ?? [];
        if (list.length >= CLOUD_DOC_MAX_WIKI_OUTLINE_HEADINGS) continue;
        if (!list.includes(hr.heading_path)) {
          list.push(hr.heading_path);
          headingsByDoc.set(hr.doc_id, list);
        }
      }
    }

    let indexedCount = 0;
    let lexicalOnlyCount = 0;
    let pendingCount = 0;
    let unsupportedCount = 0;
    let totalChunks = 0;
    for (const d of docList) {
      const m = indexMeta.get(d.id);
      const st = m?.status ?? CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING;
      if (st === CLOUD_DOC_VECTOR_INDEX_STATUSES.INDEXED) indexedCount += 1;
      else if (st === CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY) lexicalOnlyCount += 1;
      else if (st === CLOUD_DOC_VECTOR_INDEX_STATUSES.UNSUPPORTED) unsupportedCount += 1;
      else if (st === CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING) pendingCount += 1;
      totalChunks += m?.chunks ?? 0;
    }

    const folderCount = targetFolderId === null
      ? inSubtreeFolders.size
      : Math.max(0, inSubtreeFolders.size - 1);

    const lines: string[] = [
      `# ${folderName} — Wiki 索引`,
      '',
      `> 自动生成的轻量知识库索引（更新时间：${new Date().toISOString()}），可直接协同编辑或再次执行 \`wiki-index\` 刷新。`,
      '',
      '## 概览统计',
      '',
      '| 指标 | 数值 |',
      '| --- | ---: |',
      `| 文档总数 | ${docList.length} |`,
      `| 子目录数 | ${folderCount} |`,
      `| 已建向量索引 | ${indexedCount} |`,
      `| 仅词法索引 | ${lexicalOnlyCount} |`,
      `| 待索引 | ${pendingCount} |`,
      `| 仅元数据（二进制/不支持） | ${unsupportedCount} |`,
      `| 总切片数 | ${totalChunks} |`,
      '',
      '## 文档目录',
      '',
    ];

    if (docList.length === 0) {
      lines.push('_当前目录暂无可索引文档。_');
    } else {
      let lastGroup: string | null = null;
      for (const d of docList) {
        if (d.groupPath !== lastGroup) {
          lastGroup = d.groupPath;
          if (d.groupPath) {
            lines.push(`### ${d.groupPath}`);
            lines.push('');
          } else if (folderCount > 0) {
            lines.push('### 当前目录');
            lines.push('');
          }
        }
        const meta = indexMeta.get(d.id);
        const badge = statusBadge(meta?.status ?? CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING);
        lines.push(
          `- ${formatCloudDocCitation(d.name, d.id)} · \`v${d.docVersion}\` · ${formatByteSize(d.sizeBytes)} · \`${badge}\``,
        );
        if (d.aiSummary) {
          const cleanSummary = d.aiSummary.replace(/\s+/g, ' ').slice(0, 220);
          lines.push(`  - 摘要：${cleanSummary}`);
        }
        const headings = headingsByDoc.get(d.id) ?? [];
        if (headings.length > 0) {
          lines.push(`  - 章节：${headings.join(' / ')}`);
        }
      }
    }
    lines.push('');

    const markdown = lines.join('\n');
    const bytes = Buffer.from(markdown, 'utf8');
    const wikiSummary = `目录「${folderName}」的轻量 Wiki 索引，共 ${docList.length} 篇文档、${folderCount} 个子目录。`;

    const commitWikiUpdate = async (
      target: CloudDocRow,
      opts?: { refreshSharedVisibility?: boolean },
    ): Promise<GenerateFolderWikiIndexResult> => {
      if (target.ext.toLowerCase() !== '.md') {
        return { ok: false, status: 409, error: CLOUD_DOC_SEARCH_ERROR_CODES.WIKI_TARGET_NOT_MARKDOWN };
      }
      const docAccess = await resolveCloudDocAccess(db, target.id, params.userId);
      if (!docAccess.allowed || (!docAccess.isOwner && docAccess.role !== 'editor')) {
        return { ok: false, status: 403, error: CLOUD_DOC_SEARCH_ERROR_CODES.FORBIDDEN };
      }
      if (params.sharedAudience) {
        const visibleIds = opts?.refreshSharedVisibility
          ? new Set(
              (await resolveAccessibleCloudDocsForSearch(db, {
                userId: params.userId,
                ...(targetFolderId !== null ? { folderId: targetFolderId } : {}),
                sharedAudience: params.sharedAudience,
              })).docs.map((d) => d.id),
            )
          : sharedVisibleIds;
        if (visibleIds && !visibleIds.has(target.id)) {
          return { ok: false, status: 403, error: CLOUD_DOC_SEARCH_ERROR_CODES.FORBIDDEN };
        }
      }
      const expectedVersion = Number(target.doc_version) || 1;
      const expectedSaveSeq = Number(target.save_seq ?? 0);
      const expectedStorageKey = target.storage_key;
      const newStorageKey = buildCloudDocStorageKey(
        target.user_id,
        target.id,
        expectedVersion + 1,
      );
      const writeResult = await storage.write(newStorageKey, bytes);
      let commitOutcome:
        | { status: 'missing' }
        | { status: 'conflict' }
        | { status: 'committed'; doc: CloudDocRow };
      try {
        commitOutcome = await lockCloudDocCommit(target.id, async () => (
          runWithCloudDocTx(db, async (tx) => {
            const latest = await getCloudDocByIdForUpdate(tx, target.id);
            if (!latest) return { status: 'missing' as const };
            if (
              (Number(latest.doc_version) || 1) !== expectedVersion
              || Number(latest.save_seq ?? 0) !== expectedSaveSeq
              || latest.storage_key !== expectedStorageKey
            ) {
              return { status: 'conflict' as const };
            }
            return commitCloudDocContent(tx, {
              docId: latest.id,
              userId: latest.user_id,
              expectedVersion,
              bumpVersion: true,
              newStorageKey,
              sizeBytes: writeResult.sizeBytes,
              contentSha256: writeResult.sha256,
              name: wikiName,
              ext: '.md',
              mimeType: MARKDOWN_MIME_TYPE,
              autoAiSummary: wikiSummary,
            });
          })
        ));
      } catch (err) {
        if (isDefinitelyUncommittedDbError(err)) {
          await storage.delete(newStorageKey).catch(() => {});
        }
        return { ok: false, status: 500, error: CLOUD_DOC_SEARCH_ERROR_CODES.WIKI_INDEX_COMMIT_FAILED };
      }

      if (commitOutcome.status === 'conflict') {
        await storage.delete(newStorageKey).catch(() => {});
        return { ok: false, status: 409, error: CLOUD_DOC_SEARCH_ERROR_CODES.VERSION_CONFLICT };
      }
      if (commitOutcome.status !== 'committed') {
        await storage.delete(newStorageKey).catch(() => {});
        return { ok: false, status: 500, error: CLOUD_DOC_SEARCH_ERROR_CODES.WIKI_INDEX_COMMIT_FAILED };
      }

      if (expectedStorageKey !== newStorageKey) {
        await deletePreviousStorageKeyIfNotPinned(
          db,
          storage,
          target.id,
          expectedStorageKey,
          newStorageKey,
        ).catch(() => {});
      }

      scheduleCloudDocVectorIndex({
        db,
        docId: commitOutcome.doc.id,
        ext: commitOutcome.doc.ext,
        contentSha256: writeResult.sha256,
        bytes,
      });

      const dto = rowToCloudDocItem(commitOutcome.doc);
      return {
        ok: true,
        action: CLOUD_DOC_WIKI_ACTIONS.UPDATED,
        doc: dto,
        citation: formatCloudDocCitation(dto.name, dto.id),
        folderId: targetFolderId,
        folderName,
        docCount: docList.length,
        folderCount,
      };
    };

    if (existingWiki) {
      return commitWikiUpdate(existingWiki);
    }

    const docId = `cdoc_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const storageKey = buildCloudDocStorageKey(folderOwnerId, docId, 1);
    const writeResult = await storage.write(storageKey, bytes);

    let createOutcome:
      | { kind: 'created'; doc: CloudDocRow }
      | { kind: 'race_winner'; doc: CloudDocRow };
    try {
      // Cross-process / multi-pod serialization via PostgreSQL transaction-scoped advisory lock.
      createOutcome = await runWithCloudDocTx(db, async (tx) => {
        await tx.queryOne('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [wikiScopeKey]);
        const freshRows = await tx.query<CloudDocRow>(
          `SELECT id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
                  storage_key, doc_version, save_seq, ai_index_mode, ai_summary, ai_summary_source,
                  ai_summary_content_sha256, created_at, updated_at, last_opened_at
             FROM cloud_docs
            WHERE user_id = $1
              AND ${targetFolderId === null ? 'folder_id IS NULL' : 'folder_id = $2'}`,
          targetFolderId === null ? [folderOwnerId] : [folderOwnerId, targetFolderId],
        );
        const winner = freshRows.find((r) => r.name.toLowerCase() === wikiName.toLowerCase());
        if (winner) {
          return { kind: 'race_winner' as const, doc: winner };
        }
        const inserted = await insertCloudDoc(tx, {
          id: docId,
          userId: folderOwnerId,
          folderId: targetFolderId,
          name: wikiName,
          ext: '.md',
          mimeType: MARKDOWN_MIME_TYPE,
          sizeBytes: writeResult.sizeBytes,
          contentSha256: writeResult.sha256,
          storageKey,
          aiSummary: wikiSummary,
          aiSummarySource: 'auto',
        });
        return { kind: 'created' as const, doc: inserted };
      });
    } catch (err) {
      // Only delete the staged blob when the DB error proves the INSERT never committed.
      // Ambiguous errors (e.g. lost COMMIT ack / ECONNRESET) may follow a persisted row.
      if (isDefinitelyUncommittedDbError(err)) {
        await storage.delete(storageKey).catch(() => {});
      }
      return {
        ok: false,
        status: 500,
        error: err instanceof Error
          ? err.message.slice(0, 200)
          : CLOUD_DOC_SEARCH_ERROR_CODES.WIKI_INDEX_CREATE_FAILED,
      };
    }

    if (createOutcome.kind === 'race_winner') {
      await storage.delete(storageKey).catch(() => {});
      return commitWikiUpdate(createOutcome.doc, { refreshSharedVisibility: true });
    }

    const inserted = createOutcome.doc;
    scheduleCloudDocVectorIndex({
      db,
      docId: inserted.id,
      ext: inserted.ext,
      contentSha256: writeResult.sha256,
      bytes,
    });

    const dto = rowToCloudDocItem(inserted);
  return {
    ok: true,
    action: CLOUD_DOC_WIKI_ACTIONS.CREATED,
    doc: dto,
    citation: formatCloudDocCitation(dto.name, dto.id),
    folderId: targetFolderId,
    folderName,
    docCount: docList.length,
    folderCount,
  };
  });
}

export interface FolderOutlineDocSummary {
  docId: string;
  name: string;
  ext: string;
  citation: string;
  folderId: string | null;
  groupPath: string;
  summary: string;
  indexStatus: CloudDocVectorIndexStatus;
  indexedChunks: number;
  headings: string[];
  updatedAt: number;
}

export type BuildFolderOutlineResult =
  | {
      ok: true;
      folderId: string | null;
      folderName: string;
      docCount: number;
      folderCount: number;
      indexedCount: number;
      lexicalOnlyCount: number;
      pendingCount: number;
      unsupportedCount: number;
      totalChunks: number;
      docs: FolderOutlineDocSummary[];
      visibility: 'actor_private' | 'shared_common';
      audienceDigest?: string;
      markdown: string;
    }
  | { ok: false; status: 400 | 403 | 404 | 500; error: string };

/**
 * Zero-LLM, zero-write, real-time ACL-filtered folder L1 outline.
 * Reuses the exact same `resolveAccessibleCloudDocsForSearch` + `cloud_doc_chunks.heading_path`
 * pipeline as `generateFolderWikiIndex`, without creating/mutating any document
 * and without leaking titles, counts, or headings of inaccessible docs.
 */
export async function buildFolderOutlineReadOnly(
  db: Database,
  params: {
    userId: string;
    folderId: string | null;
    sharedAudience?: CloudDocSharedSessionAudience;
    sharedMode?: boolean;
    /** Optional effective mounted doc-ID set; applied BEFORE counting, heading lookup, and rendering. */
    allowedDocIds?: ReadonlySet<string>;
  },
): Promise<BuildFolderOutlineResult> {
  const isRoot = !params.folderId || params.folderId === CLOUD_DOC_ROOT_FOLDER_KEY;
  let targetFolderId: string | null = null;
  let folderName = '根目录';

  const audienceUsers = params.sharedAudience
    ? [...new Set(
        [
          params.sharedAudience.ownerUserId,
          params.sharedAudience.actingUserId,
          ...params.sharedAudience.collaboratorUserIds,
        ]
          .filter((s): s is string => typeof s === 'string')
          .map((s) => s.trim())
          .filter(Boolean),
      )]
    : [];
  const multiUserShared = Boolean(params.sharedMode)
    || Boolean(params.sharedAudience && (!params.sharedAudience.ownerUserId || audienceUsers.length > 1));

  if (multiUserShared && (!params.sharedAudience?.ownerUserId || audienceUsers.length <= 1)) {
    return { ok: false, status: 403, error: CLOUD_DOC_SEARCH_ERROR_CODES.SHARED_AUDIENCE_UNAVAILABLE };
  }

  if (!isRoot) {
    const access = await resolveCloudDocFolderAccess(db, params.folderId!, params.userId);
    if (!access.allowed) {
      return {
        ok: false,
        status: access.reason === 'not_found' ? 404 : 403,
        error: access.reason === 'not_found'
          ? CLOUD_DOC_SEARCH_ERROR_CODES.FOLDER_NOT_FOUND
          : CLOUD_DOC_SEARCH_ERROR_CODES.FORBIDDEN,
      };
    }
    // In multi-user shared mode, EVERY audience member must have access to the folder itself
    // so an unshared folder name/title is never leaked.
    if (multiUserShared) {
      for (const uid of audienceUsers) {
        if (uid === params.userId) continue;
        const memberAccess = await resolveCloudDocFolderAccess(db, params.folderId!, uid);
        if (!memberAccess.allowed) {
          return { ok: false, status: 403, error: CLOUD_DOC_SEARCH_ERROR_CODES.FORBIDDEN };
        }
      }
    }
    targetFolderId = access.folder.id;
    folderName = access.folder.name;
  }

  const accessible = await resolveAccessibleCloudDocsForSearch(db, {
    userId: params.userId,
    ...(targetFolderId !== null ? { folderId: targetFolderId } : {}),
    sharedAudience: params.sharedAudience,
  });

  // In multi-user shared sessions, fail closed if audience check returned fail_closed.
  if (accessible.audienceDigest === 'fail_closed') {
    return { ok: false, status: 403, error: CLOUD_DOC_SEARCH_ERROR_CODES.SHARED_AUDIENCE_UNAVAILABLE };
  }

  const effectiveAccessibleDocs = params.allowedDocIds
    ? accessible.docs.filter((d) => params.allowedDocIds!.has(d.id))
    : accessible.docs;

  const docIds = effectiveAccessibleDocs.map((d) => d.id);
  const headingsByDoc = new Map<string, string[]>();
  const subfolderSet = new Set<string>();
  for (const d of effectiveAccessibleDocs) {
    const scopeFolderId = d.internalFolderId ?? d.folderId;
    if (scopeFolderId && scopeFolderId !== targetFolderId) subfolderSet.add(scopeFolderId);
  }

  if (docIds.length > 0) {
    const headingRows = await db.query<{ doc_id: string; heading_path: string }>(
      `SELECT c.doc_id, c.heading_path
         FROM cloud_doc_chunks c
         JOIN cloud_docs d ON d.id = c.doc_id
        WHERE c.doc_id = ANY($1::text[])
          AND c.content_sha256 = d.content_sha256
          AND c.heading_path <> ''
        ORDER BY c.doc_id ASC, c.chunk_index ASC`,
      [docIds],
    );
    for (const hr of headingRows) {
      const list = headingsByDoc.get(hr.doc_id) ?? [];
      if (list.length >= CLOUD_DOC_MAX_WIKI_OUTLINE_HEADINGS) continue;
      if (!list.includes(hr.heading_path)) {
        list.push(hr.heading_path);
        headingsByDoc.set(hr.doc_id, list);
      }
    }
  }

  const docs: FolderOutlineDocSummary[] = effectiveAccessibleDocs
    .map((d) => ({
      docId: d.id,
      name: d.name,
      ext: d.ext,
      citation: formatCloudDocCitation(d.name, d.id),
      folderId: d.folderId,
      groupPath: d.folderPath ?? '',
      summary: (d.aiSummary ?? '').trim(),
      indexStatus: d.indexStatus,
      indexedChunks: d.indexedChunks,
      headings: headingsByDoc.get(d.id) ?? [],
      updatedAt: d.updatedAt,
    }))
    .sort((a, b) => a.groupPath.localeCompare(b.groupPath) || a.name.localeCompare(b.name));

  let indexedCount = 0;
  let lexicalOnlyCount = 0;
  let pendingCount = 0;
  let unsupportedCount = 0;
  let totalChunks = 0;
  for (const d of docs) {
    if (d.indexStatus === CLOUD_DOC_VECTOR_INDEX_STATUSES.INDEXED) indexedCount += 1;
    else if (d.indexStatus === CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY) lexicalOnlyCount += 1;
    else if (d.indexStatus === CLOUD_DOC_VECTOR_INDEX_STATUSES.UNSUPPORTED) unsupportedCount += 1;
    else if (d.indexStatus === CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING) pendingCount += 1;
    totalChunks += d.indexedChunks;
  }

  const lines: string[] = [
    `# ${folderName} — L1 Outline (${docs.length} docs, ${subfolderSet.size} subfolders)`,
    '',
  ];
  for (const d of docs) {
    const badge = statusBadge(d.indexStatus);
    const groupPrefix = d.groupPath ? `[${d.groupPath}] ` : '';
    lines.push(`- ${groupPrefix}${d.citation} · \`${badge}\``);
    if (d.summary) {
      lines.push(`  - ${d.summary.replace(/\s+/g, ' ').slice(0, 220)}`);
    }
    if (d.headings.length > 0) {
      lines.push(`  - Headings: ${d.headings.join(' / ')}`);
    }
  }

  return {
    ok: true,
    folderId: targetFolderId,
    folderName,
    docCount: docs.length,
    folderCount: subfolderSet.size,
    indexedCount,
    lexicalOnlyCount,
    pendingCount,
    unsupportedCount,
    totalChunks,
    docs,
    visibility: accessible.visibility,
    ...(accessible.audienceDigest ? { audienceDigest: accessible.audienceDigest } : {}),
    markdown: lines.join('\n'),
  };
}
