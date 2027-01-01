/**
 * Cloud Docs incremental 384-dim pgvector indexing, background backfill,
 * and strict-ACL hybrid (vector + CJK-friendly lexical) RRF search.
 *
 * Design invariants:
 * - No global HNSW index: search ALWAYS resolves accessible doc IDs first
 *   (including shared-session audience intersection, fail-closed) and filters
 *   by `c.doc_id = ANY($1::text[]) AND c.content_sha256 = d.content_sha256`.
 * - Stored chunk text is redacted via `redactSensitiveText` before embedding.
 * - Query text is NOT redacted so retrieval intent is preserved.
 * - Commits check `content_sha256` inside `SELECT ... FOR UPDATE` so a slow
 *   stale version can never overwrite chunks for a newer document revision.
 * - Embedding worker unavailability degrades gracefully to `lexical_only` on
 *   write and `lexical_fallback` on search — never failing requests with 500.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  CLOUD_DOC_AUDIENCE_DIGEST_FAIL_CLOSED,
  CLOUD_DOC_BACKFILL_DEFAULT_LIMIT,
  CLOUD_DOC_BACKFILL_MAX_LIMIT,
  CLOUD_DOC_EFFECTIVE_SEARCH_MODES,
  CLOUD_DOC_MAX_CHUNKS_PER_DOC,
  CLOUD_DOC_MAX_INDEX_CHARS,
  CLOUD_DOC_REINDEX_OUTCOME_STATUSES,
  CLOUD_DOC_ROOT_FOLDER_KEY,
  CLOUD_DOC_RRF_K,
  CLOUD_DOC_SEARCH_DEFAULT_LIMIT,
  CLOUD_DOC_SEARCH_DEFAULT_MAX_CHUNKS_PER_DOC,
  CLOUD_DOC_SEARCH_HIT_SOURCES,
  CLOUD_DOC_SEARCH_MAX_CHUNKS_PER_DOC,
  CLOUD_DOC_SEARCH_MAX_EXCERPT_CHARS,
  CLOUD_DOC_SEARCH_MAX_LIMIT,
  CLOUD_DOC_SEARCH_MAX_QUERY_CHARS,
  CLOUD_DOC_SEARCH_MODES,
  CLOUD_DOC_SEARCH_VISIBILITY,
  CLOUD_DOC_VECTOR_INDEX_CONCURRENCY,
  CLOUD_DOC_VECTOR_INDEX_STATUSES,
  createEmptyCloudDocVectorIndexCounts,
  type CloudDocEffectiveSearchMode,
  type CloudDocIndexStatusSummary,
  type CloudDocReindexOutcomeStatus,
  type CloudDocReindexResult,
  type CloudDocSearchHit,
  type CloudDocSearchHitSource,
  type CloudDocSearchMode,
  type CloudDocSearchResponse,
  type CloudDocSearchVisibility,
  type CloudDocVectorIndexStatus,
} from '../../../shared/cloud-doc-search.js';
import {
  CLOUD_DOC_ERROR_CODES,
  formatCloudDocCitation,
  type CloudDocFolder,
  type CloudDocItem,
  type SharedCloudDocItem,
  type SharedCloudFolderItem,
} from '../../../shared/cloud-docs.js';
import { EMBEDDING_MODEL, embeddingToSql } from '../../../shared/embedding-config.js';
import { redactSensitiveText } from '../../../shared/redact-secrets.js';
import type { Database } from '../db/client.js';
import {
  listCloudDocFolders,
  listCloudDocs,
  listSharedCloudItemsForUser,
} from '../db/cloud-docs.js';
import { CloudDocContentError, extractCloudDocContent } from '../services/cloud-doc-content.js';
import type { CloudDocStorage } from '../storage/cloud-doc-storage.js';
import { generateEmbedding } from '../util/embedding.js';
import { getEmbeddingPool } from '../util/embedding-pool.js';
import logger from '../util/logger.js';
import { chunkCloudDocContent, safeUtf16End, safeUtf16Start } from './chunker.js';

const MAX_LEXICAL_TOKENS = 16;
const MAX_SHARED_AUDIENCE_SIZE = 20;

let registeredStorage: CloudDocStorage | null = null;

export function registerCloudDocVectorStorage(storage: CloudDocStorage | null): void {
  registeredStorage = storage;
}

export function getRegisteredCloudDocVectorStorage(): CloudDocStorage | null {
  return registeredStorage;
}

function isEmbeddingPoolAvailable(): boolean {
  try {
    return getEmbeddingPool().isAvailable();
  } catch {
    return false;
  }
}

function isValidVectorIndexStatus(raw: unknown): raw is CloudDocVectorIndexStatus {
  return (
    raw === CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING
    || raw === CLOUD_DOC_VECTOR_INDEX_STATUSES.INDEXED
    || raw === CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY
    || raw === CLOUD_DOC_VECTOR_INDEX_STATUSES.UNSUPPORTED
    || raw === CLOUD_DOC_VECTOR_INDEX_STATUSES.EMPTY
    || raw === CLOUD_DOC_VECTOR_INDEX_STATUSES.FAILED
  );
}

/**
 * Derive the effective vector index status for a document's current content revision.
 * When `vector_index_sha256` does not match `content_sha256`, the stored V1 status/chunks
 * are stale and must be reported as `pending` with `0` chunks until re-indexing completes.
 */
export function resolveEffectiveCloudDocVectorState(row: {
  content_sha256?: string | null;
  vector_index_sha256?: string | null;
  vector_index_status?: string | null;
  vector_indexed_chunks?: number | string | null;
}): { status: CloudDocVectorIndexStatus; indexedChunks: number } {
  if (!row.vector_index_sha256 || row.vector_index_sha256 !== row.content_sha256) {
    return { status: CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING, indexedChunks: 0 };
  }
  const status = isValidVectorIndexStatus(row.vector_index_status)
    ? row.vector_index_status
    : CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING;
  return { status, indexedChunks: Number(row.vector_indexed_chunks ?? 0) };
}

// ── Query tokenization & highlighted excerpts ────────────────────────────────

const LATIN_TOKEN_RE = /[a-z0-9][a-z0-9_./-]*/gi;
const CJK_SEQ_RE = /[\u3400-\u4dbf\u4e00-\u9fff]+/g;

export function tokenizeCloudDocQuery(query: string): string[] {
  const normalized = query.trim().slice(0, CLOUD_DOC_SEARCH_MAX_QUERY_CHARS);
  if (!normalized) return [];

  const tokens: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const t = raw.trim().toLowerCase();
    if (!t || seen.has(t)) return;
    seen.add(t);
    tokens.push(t);
  };

  for (const match of normalized.matchAll(LATIN_TOKEN_RE)) {
    const tok = match[0];
    if (tok.length >= 2 || /\d/.test(tok)) {
      push(tok);
    }
    if (tokens.length >= MAX_LEXICAL_TOKENS) return tokens;
  }

  for (const match of normalized.matchAll(CJK_SEQ_RE)) {
    const seq = match[0];
    push(seq);
    if (tokens.length >= MAX_LEXICAL_TOKENS) return tokens;
    if (seq.length >= 3) {
      for (let i = 0; i + 2 <= seq.length; i++) {
        push(seq.slice(i, i + 2));
        if (tokens.length >= MAX_LEXICAL_TOKENS) return tokens;
      }
    }
  }

  if (tokens.length === 0) {
    push(normalized);
  }
  return tokens;
}

export function escapeLikePattern(token: string): string {
  return token.replace(/[\\%_]/g, '\\$&');
}

export function buildHighlightedExcerpt(
  text: string,
  tokens: readonly string[],
  maxChars = CLOUD_DOC_SEARCH_MAX_EXCERPT_CHARS,
  fullQuery?: string,
): { excerpt: string; matchedTerms: string[] } {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (!collapsed) return { excerpt: '', matchedTerms: [] };

  const lower = collapsed.toLowerCase();
  const fullLower = fullQuery?.trim().toLowerCase() ?? '';
  let anchorIdx = fullLower.length >= 2 ? lower.indexOf(fullLower) : -1;

  if (anchorIdx === -1) {
    let bestLen = -1;
    for (const token of tokens) {
      const tLower = token.toLowerCase();
      if (!tLower) continue;
      const idx = lower.indexOf(tLower);
      if (idx === -1) continue;
      if (tLower.length > bestLen || (tLower.length === bestLen && idx < anchorIdx)) {
        bestLen = tLower.length;
        anchorIdx = idx;
      }
    }
  }

  let excerpt: string;
  if (collapsed.length <= maxChars) {
    excerpt = collapsed;
  } else {
    let start = 0;
    if (anchorIdx > 0) {
      const lead = Math.floor(maxChars * 0.3);
      start = Math.max(0, anchorIdx - lead);
      if (start + maxChars > collapsed.length) {
        start = Math.max(0, collapsed.length - maxChars);
      }
    }
    start = safeUtf16Start(collapsed, start);
    let end = safeUtf16End(collapsed, Math.min(collapsed.length, start + maxChars));
    if (end <= start) {
      end = safeUtf16End(collapsed, Math.min(collapsed.length, start + Math.max(2, maxChars)));
    }

    const prefix = start > 0 ? '...' : '';
    const suffix = end < collapsed.length ? '...' : '';
    const innerBudget = Math.max(1, maxChars - prefix.length - suffix.length);
    const adjustedEnd = safeUtf16End(collapsed, Math.min(end, start + innerBudget));
    excerpt = `${prefix}${collapsed.slice(start, adjustedEnd).trim()}${suffix}`;
  }

  const excerptLower = excerpt.toLowerCase();
  const matchedTerms = tokens.filter((token) => {
    const tLower = token.toLowerCase();
    return tLower.length > 0 && excerptLower.includes(tLower);
  });
  return { excerpt, matchedTerms };
}

// ── Incremental vector indexer ───────────────────────────────────────────────

interface CloudDocIndexTargetRow {
  id: string;
  user_id: string;
  name: string;
  ext: string;
  storage_key: string;
  content_sha256: string;
  vector_index_sha256: string | null;
  vector_index_status: string | null;
  vector_indexed_chunks: number | string | null;
}

export interface IndexCloudDocBytesParams {
  docId: string;
  ext: string;
  contentSha256: string;
  bytes: Buffer;
  force?: boolean;
  maxChunks?: number;
}

async function commitIndexStatusIfShaMatches(
  db: Database,
  params: {
    docId: string;
    contentSha256: string;
    status: CloudDocVectorIndexStatus;
    error: string | null;
    chunksIndexed: number;
    deleteChunks: boolean;
  },
): Promise<boolean> {
  const now = Date.now();
  const apply = async (exec: Database): Promise<boolean> => {
    const locked = await exec.queryOne<{ content_sha256: string }>(
      'SELECT content_sha256 FROM cloud_docs WHERE id = $1 FOR UPDATE',
      [params.docId],
    );
    if (!locked || locked.content_sha256 !== params.contentSha256) {
      return false;
    }
    if (params.deleteChunks) {
      await exec.execute('DELETE FROM cloud_doc_chunks WHERE doc_id = $1', [params.docId]);
    }
    await exec.execute(
      `UPDATE cloud_docs
          SET vector_index_sha256 = $1,
              vector_index_status = $2,
              vector_index_error = $3,
              vector_indexed_chunks = $4,
              vector_indexed_at = $5
        WHERE id = $6 AND content_sha256 = $1`,
      [
        params.contentSha256,
        params.status,
        params.error,
        params.chunksIndexed,
        now,
        params.docId,
      ],
    );
    return true;
  };

  if (typeof db.transaction === 'function') {
    return db.transaction(async (tx) => apply(tx));
  }
  return apply(db);
}

export async function indexCloudDocBytes(
  db: Database,
  params: IndexCloudDocBytesParams,
): Promise<CloudDocReindexResult> {
  const currentRow = await db.queryOne<{
    id: string;
    content_sha256: string;
    vector_index_sha256: string | null;
    vector_index_status: string | null;
    vector_indexed_chunks: number | string | null;
  }>(
    `SELECT id, content_sha256, vector_index_sha256, vector_index_status, vector_indexed_chunks
       FROM cloud_docs
      WHERE id = $1`,
    [params.docId],
  );
  if (!currentRow) {
    return { docId: params.docId, status: CLOUD_DOC_REINDEX_OUTCOME_STATUSES.NOT_FOUND, chunksIndexed: 0 };
  }
  if (currentRow.content_sha256 !== params.contentSha256) {
    return { docId: params.docId, status: CLOUD_DOC_REINDEX_OUTCOME_STATUSES.SKIPPED_STALE, chunksIndexed: 0 };
  }

  const existingStatus = isValidVectorIndexStatus(currentRow.vector_index_status)
    ? currentRow.vector_index_status
    : CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING;

  if (!params.force && currentRow.vector_index_sha256 === params.contentSha256) {
    if (
      existingStatus === CLOUD_DOC_VECTOR_INDEX_STATUSES.INDEXED
      || existingStatus === CLOUD_DOC_VECTOR_INDEX_STATUSES.UNSUPPORTED
      || existingStatus === CLOUD_DOC_VECTOR_INDEX_STATUSES.EMPTY
    ) {
      return {
        docId: params.docId,
        status: CLOUD_DOC_REINDEX_OUTCOME_STATUSES.SKIPPED_CURRENT,
        chunksIndexed: Number(currentRow.vector_indexed_chunks ?? 0),
      };
    }
    if (existingStatus === CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY && !isEmbeddingPoolAvailable()) {
      return {
        docId: params.docId,
        status: CLOUD_DOC_REINDEX_OUTCOME_STATUSES.SKIPPED_CURRENT,
        chunksIndexed: Number(currentRow.vector_indexed_chunks ?? 0),
      };
    }
  }

  let extracted: Awaited<ReturnType<typeof extractCloudDocContent>>;
  try {
    extracted = await extractCloudDocContent(params.ext, params.bytes, CLOUD_DOC_MAX_INDEX_CHARS);
  } catch (err) {
    if (err instanceof CloudDocContentError && err.code === CLOUD_DOC_ERROR_CODES.UNSUPPORTED_FORMAT) {
      const committed = await commitIndexStatusIfShaMatches(db, {
        docId: params.docId,
        contentSha256: params.contentSha256,
        status: CLOUD_DOC_VECTOR_INDEX_STATUSES.UNSUPPORTED,
        error: null,
        chunksIndexed: 0,
        deleteChunks: true,
      });
      return {
        docId: params.docId,
        status: committed ? CLOUD_DOC_VECTOR_INDEX_STATUSES.UNSUPPORTED : CLOUD_DOC_REINDEX_OUTCOME_STATUSES.SKIPPED_STALE,
        chunksIndexed: 0,
      };
    }
    const errMsg = err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300);
    const committed = await commitIndexStatusIfShaMatches(db, {
      docId: params.docId,
      contentSha256: params.contentSha256,
      status: CLOUD_DOC_VECTOR_INDEX_STATUSES.FAILED,
      error: errMsg,
      chunksIndexed: 0,
      deleteChunks: false,
    });
    return {
      docId: params.docId,
      status: committed ? CLOUD_DOC_VECTOR_INDEX_STATUSES.FAILED : CLOUD_DOC_REINDEX_OUTCOME_STATUSES.SKIPPED_STALE,
      chunksIndexed: 0,
      error: errMsg,
    };
  }

  const chunked = chunkCloudDocContent(params.ext, extracted, {
    maxChunks: params.maxChunks ?? CLOUD_DOC_MAX_CHUNKS_PER_DOC,
  });

  if (chunked.chunks.length === 0) {
    const committed = await commitIndexStatusIfShaMatches(db, {
      docId: params.docId,
      contentSha256: params.contentSha256,
      status: CLOUD_DOC_VECTOR_INDEX_STATUSES.EMPTY,
      error: null,
      chunksIndexed: 0,
      deleteChunks: true,
    });
    return {
      docId: params.docId,
      status: committed ? CLOUD_DOC_VECTOR_INDEX_STATUSES.EMPTY : CLOUD_DOC_REINDEX_OUTCOME_STATUSES.SKIPPED_STALE,
      chunksIndexed: 0,
      truncated: chunked.truncated,
    };
  }

  const preparedChunks: Array<{
    id: string;
    chunkIndex: number;
    headingPath: string;
    locationLabel: string;
    text: string;
    charStart: number;
    charEnd: number;
    embeddingModel: string | null;
    embeddingSql: string | null;
  }> = [];

  let embeddingOffline = false;
  let embeddedCount = 0;

  for (const chunk of chunked.chunks) {
    const redactedText = redactSensitiveText(chunk.text);
    const redactedHeading = redactSensitiveText(chunk.headingPath);
    let embedding: Float32Array | null = null;
    if (!embeddingOffline) {
      const inputText = redactedHeading ? `${redactedHeading}\n${redactedText}` : redactedText;
      embedding = await generateEmbedding(inputText);
      if (!embedding) {
        // Short-circuit remaining embeds when worker is unavailable so we store lexical chunks fast.
        embeddingOffline = true;
      } else {
        embeddedCount += 1;
      }
    }
    preparedChunks.push({
      id: `cdc_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
      chunkIndex: chunk.chunkIndex,
      headingPath: redactedHeading,
      locationLabel: chunk.locationLabel,
      text: redactedText,
      charStart: chunk.charStart,
      charEnd: chunk.charEnd,
      embeddingModel: embedding ? EMBEDDING_MODEL : null,
      embeddingSql: embedding ? embeddingToSql(embedding) : null,
    });
  }

  const finalStatus: CloudDocVectorIndexStatus = embeddedCount === preparedChunks.length
    ? CLOUD_DOC_VECTOR_INDEX_STATUSES.INDEXED
    : CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY;

  // If retrying a `lexical_only` doc at the same SHA and embeddings are still offline, skip redundant rewrite.
  if (
    !params.force
    && currentRow.vector_index_sha256 === params.contentSha256
    && existingStatus === CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY
    && finalStatus === CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY
  ) {
    return {
      docId: params.docId,
      status: CLOUD_DOC_REINDEX_OUTCOME_STATUSES.SKIPPED_CURRENT,
      chunksIndexed: Number(currentRow.vector_indexed_chunks ?? preparedChunks.length),
      truncated: chunked.truncated,
    };
  }

  const now = Date.now();
  const commitChunks = async (exec: Database): Promise<CloudDocReindexOutcomeStatus> => {
    const locked = await exec.queryOne<{ content_sha256: string }>(
      'SELECT content_sha256 FROM cloud_docs WHERE id = $1 FOR UPDATE',
      [params.docId],
    );
    if (!locked || locked.content_sha256 !== params.contentSha256) {
      return CLOUD_DOC_REINDEX_OUTCOME_STATUSES.SKIPPED_STALE;
    }

    await exec.execute('DELETE FROM cloud_doc_chunks WHERE doc_id = $1', [params.docId]);

    for (const chunk of preparedChunks) {
      await exec.execute(
        `INSERT INTO cloud_doc_chunks (
           id, doc_id, content_sha256, chunk_index, heading_path, location_label,
           chunk_text, char_start, char_end, embedding_model, embedding, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::vector, $12)`,
        [
          chunk.id,
          params.docId,
          params.contentSha256,
          chunk.chunkIndex,
          chunk.headingPath,
          chunk.locationLabel,
          chunk.text,
          chunk.charStart,
          chunk.charEnd,
          chunk.embeddingModel,
          chunk.embeddingSql,
          now,
        ],
      );
    }

    await exec.execute(
      `UPDATE cloud_docs
          SET vector_index_sha256 = $1,
              vector_index_status = $2,
              vector_index_error = NULL,
              vector_indexed_chunks = $3,
              vector_indexed_at = $4
        WHERE id = $5 AND content_sha256 = $1`,
      [
        params.contentSha256,
        finalStatus,
        preparedChunks.length,
        now,
        params.docId,
      ],
    );
    return finalStatus;
  };

  try {
    const outcome = typeof db.transaction === 'function'
      ? await db.transaction(async (tx) => commitChunks(tx))
      : await commitChunks(db);
    return {
      docId: params.docId,
      status: outcome,
      chunksIndexed: outcome === CLOUD_DOC_REINDEX_OUTCOME_STATUSES.SKIPPED_STALE ? 0 : preparedChunks.length,
      truncated: chunked.truncated,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300);
    await commitIndexStatusIfShaMatches(db, {
      docId: params.docId,
      contentSha256: params.contentSha256,
      status: CLOUD_DOC_VECTOR_INDEX_STATUSES.FAILED,
      error: errMsg,
      chunksIndexed: 0,
      deleteChunks: false,
    }).catch(() => {});
    return {
      docId: params.docId,
      status: CLOUD_DOC_VECTOR_INDEX_STATUSES.FAILED,
      chunksIndexed: 0,
      error: errMsg,
    };
  }
}

export async function indexCloudDocById(
  db: Database,
  storage: CloudDocStorage,
  docId: string,
  options?: { force?: boolean; maxChunks?: number },
): Promise<CloudDocReindexResult> {
  const row = await db.queryOne<CloudDocIndexTargetRow>(
    `SELECT id, user_id, name, ext, storage_key, content_sha256,
            vector_index_sha256, vector_index_status, vector_indexed_chunks
       FROM cloud_docs
      WHERE id = $1`,
    [docId],
  );
  if (!row) {
    return { docId, status: CLOUD_DOC_REINDEX_OUTCOME_STATUSES.NOT_FOUND, chunksIndexed: 0 };
  }

  const existingStatus = isValidVectorIndexStatus(row.vector_index_status)
    ? row.vector_index_status
    : CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING;

  if (!options?.force && row.vector_index_sha256 === row.content_sha256) {
    if (
      existingStatus === CLOUD_DOC_VECTOR_INDEX_STATUSES.INDEXED
      || existingStatus === CLOUD_DOC_VECTOR_INDEX_STATUSES.UNSUPPORTED
      || existingStatus === CLOUD_DOC_VECTOR_INDEX_STATUSES.EMPTY
    ) {
      return {
        docId,
        status: CLOUD_DOC_REINDEX_OUTCOME_STATUSES.SKIPPED_CURRENT,
        chunksIndexed: Number(row.vector_indexed_chunks ?? 0),
      };
    }
    if (existingStatus === CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY && !isEmbeddingPoolAvailable()) {
      return {
        docId,
        status: CLOUD_DOC_REINDEX_OUTCOME_STATUSES.SKIPPED_CURRENT,
        chunksIndexed: Number(row.vector_indexed_chunks ?? 0),
      };
    }
  }

  let bytes: Buffer;
  try {
    bytes = await storage.read(row.storage_key);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300);
    await commitIndexStatusIfShaMatches(db, {
      docId,
      contentSha256: row.content_sha256,
      status: CLOUD_DOC_VECTOR_INDEX_STATUSES.FAILED,
      error: errMsg,
      chunksIndexed: 0,
      deleteChunks: false,
    }).catch(() => {});
    return {
      docId,
      status: CLOUD_DOC_VECTOR_INDEX_STATUSES.FAILED,
      chunksIndexed: 0,
      error: errMsg,
    };
  }

  return indexCloudDocBytes(db, {
    docId: row.id,
    ext: row.ext,
    contentSha256: row.content_sha256,
    bytes,
    force: options?.force,
    maxChunks: options?.maxChunks,
  });
}

// ── Non-blocking coalesced background queue ──────────────────────────────────

interface PendingVectorJob {
  db: Database;
  docId: string;
  ext: string;
  contentSha256: string;
  bytes: Buffer;
}

const pendingJobs = new Map<string, PendingVectorJob>();
const runningDocIds = new Set<string>();
const idleWaiters: Array<() => void> = [];
let activeWorkers = 0;

function notifyIdleWaitersIfDone(): void {
  if (activeWorkers === 0 && pendingJobs.size === 0 && runningDocIds.size === 0) {
    while (idleWaiters.length > 0) {
      idleWaiters.shift()?.();
    }
  }
}

function drainVectorQueue(): void {
  while (activeWorkers < CLOUD_DOC_VECTOR_INDEX_CONCURRENCY && pendingJobs.size > 0) {
    const nextEntry = Array.from(pendingJobs.entries()).find(([docId]) => !runningDocIds.has(docId));
    if (!nextEntry) break;
    const [docId, job] = nextEntry;
    pendingJobs.delete(docId);
    runningDocIds.add(docId);
    activeWorkers += 1;

    void indexCloudDocBytes(job.db, {
      docId: job.docId,
      ext: job.ext,
      contentSha256: job.contentSha256,
      bytes: job.bytes,
    })
      .catch((err) => {
        logger.warn({ err, docId: job.docId }, 'cloud-doc-vector: async index job failed');
      })
      .finally(() => {
        runningDocIds.delete(docId);
        activeWorkers -= 1;
        drainVectorQueue();
        notifyIdleWaitersIfDone();
      });
  }
}

/**
 * Schedule an asynchronous, non-blocking vector index refresh for a saved Cloud Doc.
 * Coalesces repeated updates to the same `docId` so only the latest revision runs next,
 * and operates completely independently of `aiSummarySource`.
 */
export function scheduleCloudDocVectorIndex(params: PendingVectorJob): void {
  pendingJobs.set(params.docId, params);
  queueMicrotask(drainVectorQueue);
}

export function waitForPendingCloudDocVectorIndexesForTests(): Promise<void> {
  if (activeWorkers === 0 && pendingJobs.size === 0 && runningDocIds.size === 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    idleWaiters.push(resolve);
  });
}

// ── Bounded background backfill (wired into memoryPruningCron) ───────────────

export async function backfillCloudDocVectorIndexes(
  db: Database,
  storage: CloudDocStorage,
  options?: { limit?: number },
): Promise<{ processed: number; indexed: number; lexicalOnly: number; skipped: number; failed: number }> {
  const limit = Math.max(1, Math.min(options?.limit ?? CLOUD_DOC_BACKFILL_DEFAULT_LIMIT, CLOUD_DOC_BACKFILL_MAX_LIMIT));
  const embeddingAvailable = isEmbeddingPoolAvailable();
  const candidates = await db.query<{
    id: string;
    content_sha256: string;
    vector_index_sha256: string | null;
    vector_index_status: string | null;
  }>(
    embeddingAvailable
      ? `SELECT id, content_sha256, vector_index_sha256, vector_index_status
           FROM cloud_docs
          WHERE vector_index_sha256 IS DISTINCT FROM content_sha256
             OR vector_index_status IN ($2, $3)
          ORDER BY CASE
                     WHEN vector_index_sha256 IS DISTINCT FROM content_sha256
                       OR vector_index_status = $2 THEN 0
                     ELSE 1
                   END ASC,
                   updated_at ASC,
                   id ASC
          LIMIT $1`
      : `SELECT id, content_sha256, vector_index_sha256, vector_index_status
           FROM cloud_docs
          WHERE vector_index_sha256 IS DISTINCT FROM content_sha256
             OR vector_index_status = $2
          ORDER BY updated_at ASC, id ASC
          LIMIT $1`,
    embeddingAvailable
      ? [limit, CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING, CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY]
      : [limit, CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING],
  );

  let processed = 0;
  let indexed = 0;
  let lexicalOnly = 0;
  let skipped = 0;
  let failed = 0;
  let embeddingUnavailableDuringRun = false;

  for (const row of candidates) {
    // Avoid repeatedly re-reading storage for already-lexical docs when embeddings are offline.
    if (
      embeddingUnavailableDuringRun
      && row.vector_index_sha256 === row.content_sha256
      && row.vector_index_status === CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY
    ) {
      skipped += 1;
      continue;
    }

    const res = await indexCloudDocById(db, storage, row.id);
    processed += 1;
    if (res.status === CLOUD_DOC_VECTOR_INDEX_STATUSES.INDEXED) {
      indexed += 1;
    } else if (res.status === CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY) {
      lexicalOnly += 1;
      embeddingUnavailableDuringRun = true;
    } else if (res.status === CLOUD_DOC_VECTOR_INDEX_STATUSES.FAILED) {
      failed += 1;
    } else {
      skipped += 1;
    }
  }

  return { processed, indexed, lexicalOnly, skipped, failed };
}

// ── ACL & Shared-Session Audience Resolution ─────────────────────────────────

export interface CloudDocSharedSessionAudience {
  ownerUserId: string | null;
  actingUserId: string;
  collaboratorUserIds: readonly string[];
}

export interface AccessibleCloudDocEntry {
  id: string;
  name: string;
  ext: string;
  folderId: string | null;
  /** Internal mutually-accessible folder ID used for scoping even when display path is hidden. */
  internalFolderId?: string | null;
  folderPath: string | null;
  aiSummary: string;
  updatedAt: number;
  indexStatus: CloudDocVectorIndexStatus;
  indexedChunks: number;
  shared: boolean;
}

export interface AccessibleCloudDocsResolution {
  docs: AccessibleCloudDocEntry[];
  visibility: CloudDocSearchVisibility;
  audienceDigest?: string;
}

function buildFolderPathMap(
  folders: ReadonlyArray<{ id: string; name: string; parentId: string | null }>,
): Map<string, string> {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const memo = new Map<string, string>();
  const resolve = (id: string, stack: Set<string>): string => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    const node = byId.get(id);
    if (!node || stack.has(id)) return '';
    stack.add(id);
    const parentPath = node.parentId && byId.has(node.parentId) ? resolve(node.parentId, stack) : '';
    stack.delete(id);
    const full = parentPath ? `${parentPath} / ${node.name}` : node.name;
    memo.set(id, full);
    return full;
  };
  for (const f of folders) {
    resolve(f.id, new Set());
  }
  return memo;
}

function collectSubtreeFolderIds(
  rootFolderId: string,
  folders: ReadonlyArray<{ id: string; parentId: string | null }>,
): Set<string> | null {
  const knownIds = new Set(folders.map((f) => f.id));
  if (!knownIds.has(rootFolderId)) return null;

  const childrenByParent = new Map<string, string[]>();
  for (const f of folders) {
    if (!f.parentId) continue;
    const list = childrenByParent.get(f.parentId) ?? [];
    list.push(f.id);
    childrenByParent.set(f.parentId, list);
  }

  const out = new Set<string>();
  const queue = [rootFolderId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (out.has(cur)) continue;
    out.add(cur);
    for (const childId of childrenByParent.get(cur) ?? []) {
      if (!out.has(childId)) queue.push(childId);
    }
  }
  return out;
}

function computeAudienceDigest(audience: readonly string[]): string {
  return createHash('sha256')
    .update([...audience].sort().join('|'), 'utf8')
    .digest('hex')
    .slice(0, 16);
}

async function fetchDocIndexMetadataMap(
  db: Database,
  docIds: readonly string[],
): Promise<Map<string, { status: CloudDocVectorIndexStatus; chunks: number }>> {
  const map = new Map<string, { status: CloudDocVectorIndexStatus; chunks: number }>();
  if (docIds.length === 0) return map;
  const rows = await db.query<{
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
  for (const row of rows) {
    const eff = resolveEffectiveCloudDocVectorState(row);
    map.set(row.id, { status: eff.status, chunks: eff.indexedChunks });
  }
  return map;
}

interface UserAccessibleSnapshot {
  docs: Map<string, {
    id: string;
    name: string;
    ext: string;
    folderId: string | null;
    internalFolderId?: string | null;
    folderPath: string | null;
    aiSummary: string;
    updatedAt: number;
    shared: boolean;
  }>;
  folders: Array<{ id: string; name: string; parentId: string | null }>;
}

async function collectAccessibleSnapshotForUser(
  db: Database,
  userId: string,
): Promise<UserAccessibleSnapshot> {
  const [ownFolders, ownDocs, shared] = await Promise.all([
    listCloudDocFolders(db, userId),
    listCloudDocs(db, userId, { allFolders: true }),
    listSharedCloudItemsForUser(db, userId, { allFolders: true }),
  ]);

  const allFolders: Array<{ id: string; name: string; parentId: string | null }> = [
    ...ownFolders.map((f: CloudDocFolder) => ({ id: f.id, name: f.name, parentId: f.parentId ?? null })),
    ...shared.sharedFolders.map((f: SharedCloudFolderItem) => ({ id: f.id, name: f.name, parentId: f.parentId ?? null })),
  ];
  const ownPathMap = buildFolderPathMap(ownFolders);
  const sharedPathMap = buildFolderPathMap(shared.sharedFolders);
  const docs = new Map<string, UserAccessibleSnapshot['docs'] extends Map<string, infer V> ? V : never>();

  for (const d of ownDocs as CloudDocItem[]) {
    const folderId = d.folderId ?? null;
    docs.set(d.id, {
      id: d.id,
      name: d.name,
      ext: d.ext,
      folderId,
      folderPath: folderId ? (ownPathMap.get(folderId) ?? null) : null,
      aiSummary: d.aiSummary ?? '',
      updatedAt: Number(d.updatedAt ?? 0),
      shared: false,
    });
  }

  for (const d of shared.sharedDocs as SharedCloudDocItem[]) {
    if (docs.has(d.id)) continue;
    const folderId = d.folderId ?? null;
    docs.set(d.id, {
      id: d.id,
      name: d.name,
      ext: d.ext,
      folderId,
      folderPath: folderId ? (sharedPathMap.get(folderId) ?? null) : null,
      aiSummary: d.aiSummary ?? '',
      updatedAt: Number(d.updatedAt ?? 0),
      shared: true,
    });
  }

  return { docs, folders: allFolders };
}

export async function resolveAccessibleCloudDocsForSearch(
  db: Database,
  params: {
    userId: string;
    folderId?: string | null;
    sharedAudience?: CloudDocSharedSessionAudience;
  },
): Promise<AccessibleCloudDocsResolution> {
  let visibility: CloudDocSearchVisibility = CLOUD_DOC_SEARCH_VISIBILITY.ACTOR_PRIVATE;
  let audienceDigest: string | undefined;
  let candidateDocs: Array<UserAccessibleSnapshot['docs'] extends Map<string, infer V> ? V : never> = [];
  let candidateFolders: UserAccessibleSnapshot['folders'] = [];

  if (params.sharedAudience) {
    if (!params.sharedAudience.ownerUserId) {
      return {
        docs: [],
        visibility: CLOUD_DOC_SEARCH_VISIBILITY.SHARED_COMMON,
        audienceDigest: CLOUD_DOC_AUDIENCE_DIGEST_FAIL_CLOSED,
      };
    }
    const audience = [...new Set(
      [
        params.sharedAudience.ownerUserId,
        params.sharedAudience.actingUserId,
        ...params.sharedAudience.collaboratorUserIds,
      ]
        .map((id) => id.trim())
        .filter(Boolean),
    )];
    if (audience.length > MAX_SHARED_AUDIENCE_SIZE) {
      return {
        docs: [],
        visibility: CLOUD_DOC_SEARCH_VISIBILITY.SHARED_COMMON,
        audienceDigest: CLOUD_DOC_AUDIENCE_DIGEST_FAIL_CLOSED,
      };
    }

    if (audience.length > 1) {
      visibility = CLOUD_DOC_SEARCH_VISIBILITY.SHARED_COMMON;
      audienceDigest = computeAudienceDigest(audience);
      const snapshots = await Promise.all(
        audience.map((uid) => collectAccessibleSnapshotForUser(db, uid)),
      );
      const actingIdx = Math.max(0, audience.indexOf(params.sharedAudience.actingUserId));
      const baseSnap = snapshots[0]!;
      const actingSnap = snapshots[actingIdx]!;

      for (const [docId, baseDoc] of baseSnap.docs.entries()) {
        const views = snapshots.map((s) => s.docs.get(docId));
        if (views.some((v) => !v)) continue;
        const actingDoc = actingSnap.docs.get(docId) ?? baseDoc;
        const allShareFolderId = views.every(
          (v) => v!.folderId !== null && v!.folderId === baseDoc.folderId,
        );
        const allShareFolder = allShareFolderId && views.every(
          (v) => v!.folderPath === baseDoc.folderPath,
        );
        candidateDocs.push({
          ...actingDoc,
          folderId: allShareFolder ? actingDoc.folderId : null,
          internalFolderId: allShareFolderId ? actingDoc.folderId : null,
          folderPath: allShareFolder ? actingDoc.folderPath : null,
          shared: true,
        });
      }
      candidateFolders = actingSnap.folders;
    } else {
      const snap = await collectAccessibleSnapshotForUser(db, params.userId);
      candidateDocs = Array.from(snap.docs.values());
      candidateFolders = snap.folders;
    }
  } else {
    const snap = await collectAccessibleSnapshotForUser(db, params.userId);
    candidateDocs = Array.from(snap.docs.values());
    candidateFolders = snap.folders;
  }

  // Optional folder filter (recursive over accessible subtree, or `root` for folderId === null).
  // Use internal mutually-accessible `internalFolderId` so display path redaction never drops valid subtree members.
  if (params.folderId !== undefined && params.folderId !== null && params.folderId !== '') {
    if (params.folderId === CLOUD_DOC_ROOT_FOLDER_KEY) {
      candidateDocs = candidateDocs.filter((d) => (d.internalFolderId ?? d.folderId) === null);
    } else {
      const subtree = collectSubtreeFolderIds(params.folderId, candidateFolders);
      if (!subtree) {
        return { docs: [], visibility, ...(audienceDigest ? { audienceDigest } : {}) };
      }
      candidateDocs = candidateDocs.filter((d) => {
        const scopeFolderId = d.internalFolderId ?? d.folderId;
        return scopeFolderId !== null && subtree.has(scopeFolderId);
      });
    }
  }

  const metaMap = await fetchDocIndexMetadataMap(db, candidateDocs.map((d) => d.id));
  const docs: AccessibleCloudDocEntry[] = candidateDocs.map((d) => {
    const meta = metaMap.get(d.id);
    return {
      ...d,
      indexStatus: meta?.status ?? CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING,
      indexedChunks: meta?.chunks ?? 0,
    };
  });

  return { docs, visibility, ...(audienceDigest ? { audienceDigest } : {}) };
}

// ── Hybrid RRF Search & Index Status ─────────────────────────────────────────

interface ChunkCandidateRow {
  doc_id: string;
  chunk_index: number;
  heading_path: string;
  location_label: string;
  chunk_text: string;
  vector_score?: number | string | null;
}

function scoreLexicalCandidate(
  queryLower: string,
  tokens: readonly string[],
  headingPath: string,
  text: string,
): number {
  if (tokens.length === 0) return 0;
  const headingLower = headingPath.toLowerCase();
  const textLower = text.toLowerCase();
  let score = 0;
  if (queryLower.length >= 2 && (headingLower.includes(queryLower) || textLower.includes(queryLower))) {
    score += 3;
  }
  let matched = 0;
  for (const tok of tokens) {
    const inHeading = headingLower.includes(tok);
    const inText = textLower.includes(tok);
    if (inHeading || inText) {
      matched += 1;
      score += inHeading ? 1.5 : 1;
    }
  }
  return matched > 0 ? score + matched / tokens.length : 0;
}

export async function searchCloudDocChunks(
  db: Database,
  params: {
    userId: string;
    query: string;
    folderId?: string | null;
    mode?: CloudDocSearchMode;
    limit?: number;
    maxChunksPerDoc?: number;
    sharedAudience?: CloudDocSharedSessionAudience;
    /** Optional pre-resolved mount scope restriction intersected AFTER live ACL. */
    allowedDocIds?: ReadonlySet<string>;
  },
): Promise<CloudDocSearchResponse> {
  const query = params.query.trim().slice(0, CLOUD_DOC_SEARCH_MAX_QUERY_CHARS);
  const requestedMode: CloudDocSearchMode = params.mode ?? CLOUD_DOC_SEARCH_MODES.HYBRID;
  const limit = Math.max(1, Math.min(params.limit ?? CLOUD_DOC_SEARCH_DEFAULT_LIMIT, CLOUD_DOC_SEARCH_MAX_LIMIT));
  const maxChunksPerDoc = Math.max(
    1,
    Math.min(params.maxChunksPerDoc ?? CLOUD_DOC_SEARCH_DEFAULT_MAX_CHUNKS_PER_DOC, CLOUD_DOC_SEARCH_MAX_CHUNKS_PER_DOC),
  );

  const accessible = await resolveAccessibleCloudDocsForSearch(db, {
    userId: params.userId,
    folderId: params.folderId,
    sharedAudience: params.sharedAudience,
  });

  const scopedDocs = params.allowedDocIds
    ? accessible.docs.filter((d) => params.allowedDocIds!.has(d.id))
    : accessible.docs;

  if (!query || scopedDocs.length === 0) {
    return {
      query,
      requestedMode,
      effectiveMode: requestedMode === CLOUD_DOC_SEARCH_MODES.LEXICAL
        ? CLOUD_DOC_EFFECTIVE_SEARCH_MODES.LEXICAL
        : (isEmbeddingPoolAvailable() ? requestedMode : CLOUD_DOC_EFFECTIVE_SEARCH_MODES.LEXICAL_FALLBACK),
      embeddingAvailable: isEmbeddingPoolAvailable(),
      visibility: accessible.visibility,
      ...(accessible.audienceDigest ? { audienceDigest: accessible.audienceDigest } : {}),
      totalAccessibleDocs: scopedDocs.length,
      hits: [],
    };
  }

  const docById = new Map(scopedDocs.map((d) => [d.id, d]));
  const docIds = scopedDocs.map((d) => d.id);
  const queryLower = query.toLowerCase();
  const tokens = tokenizeCloudDocQuery(query);
  const candidateLimit = Math.max(limit * 6, 40);

  let queryEmbedding: Float32Array | null = null;
  let embeddingAvailable = isEmbeddingPoolAvailable();
  if (requestedMode !== CLOUD_DOC_SEARCH_MODES.LEXICAL) {
    queryEmbedding = await generateEmbedding(query);
    embeddingAvailable = queryEmbedding !== null;
  }

  let effectiveMode: CloudDocEffectiveSearchMode;
  if (requestedMode === CLOUD_DOC_SEARCH_MODES.LEXICAL) {
    effectiveMode = CLOUD_DOC_EFFECTIVE_SEARCH_MODES.LEXICAL;
  } else if (queryEmbedding) {
    effectiveMode = requestedMode;
  } else {
    effectiveMode = CLOUD_DOC_EFFECTIVE_SEARCH_MODES.LEXICAL_FALLBACK;
  }

  const runVector = queryEmbedding !== null && requestedMode !== CLOUD_DOC_SEARCH_MODES.LEXICAL;
  const runLexical = requestedMode !== CLOUD_DOC_SEARCH_MODES.VECTOR || queryEmbedding === null;

  interface RankedCandidate {
    key: string;
    docId: string;
    chunkIndex: number;
    headingPath: string;
    locationLabel: string;
    text: string;
    source: CloudDocSearchHitSource;
    vectorScore: number | null;
    lexicalScore: number | null;
    rrfScore: number;
  }

  const fused = new Map<string, RankedCandidate>();

  const upsertCandidate = (item: {
    docId: string;
    chunkIndex: number;
    headingPath: string;
    locationLabel: string;
    text: string;
    source: CloudDocSearchHitSource;
    vectorScore?: number | null;
    lexicalScore?: number | null;
    rrfDelta: number;
  }) => {
    const key = `${item.docId}:${item.chunkIndex}`;
    const existing = fused.get(key);
    if (existing) {
      existing.rrfScore += item.rrfDelta;
      if (item.vectorScore !== undefined && item.vectorScore !== null) {
        existing.vectorScore = existing.vectorScore === null
          ? item.vectorScore
          : Math.max(existing.vectorScore, item.vectorScore);
      }
      if (item.lexicalScore !== undefined && item.lexicalScore !== null) {
        existing.lexicalScore = existing.lexicalScore === null
          ? item.lexicalScore
          : Math.max(existing.lexicalScore, item.lexicalScore);
      }
      return;
    }
    fused.set(key, {
      key,
      docId: item.docId,
      chunkIndex: item.chunkIndex,
      headingPath: item.headingPath,
      locationLabel: item.locationLabel,
      text: item.text,
      source: item.source,
      vectorScore: item.vectorScore ?? null,
      lexicalScore: item.lexicalScore ?? null,
      rrfScore: item.rrfDelta,
    });
  };

  // Vector recall scoped strictly to accessible doc IDs and current content_sha256.
  if (runVector && queryEmbedding) {
    const sqlVec = embeddingToSql(queryEmbedding);
    const vecRows = await db.query<ChunkCandidateRow>(
      `SELECT c.doc_id, c.chunk_index, c.heading_path, c.location_label, c.chunk_text,
              (1 - (c.embedding <=> $2::vector)) AS vector_score
         FROM cloud_doc_chunks c
         JOIN cloud_docs d ON d.id = c.doc_id
        WHERE c.doc_id = ANY($1::text[])
          AND c.embedding IS NOT NULL
          AND c.content_sha256 = d.content_sha256
        ORDER BY c.embedding <=> $2::vector ASC
        LIMIT $3`,
      [docIds, sqlVec, candidateLimit],
    );
    for (let i = 0; i < vecRows.length; i++) {
      const row = vecRows[i]!;
      const rawScore = Number(row.vector_score);
      const vectorScore = Number.isFinite(rawScore) ? rawScore : 0;
      upsertCandidate({
        docId: row.doc_id,
        chunkIndex: Number(row.chunk_index),
        headingPath: row.heading_path ?? '',
        locationLabel: row.location_label ?? '',
        text: row.chunk_text ?? '',
        source: CLOUD_DOC_SEARCH_HIT_SOURCES.CHUNK,
        vectorScore,
        rrfDelta: 1 / (CLOUD_DOC_RRF_K + i + 1),
      });
    }
  }

  // Lexical recall (SQL-ranked CJK-friendly token ILIKE + metadata fallback for unindexed/unsupported docs).
  if (runLexical && tokens.length > 0) {
    const whereParts: string[] = [];
    const scoreParts: string[] = [];
    const paramsArr: unknown[] = [docIds];

    if (queryLower.length >= 2) {
      const fullIdx = paramsArr.length + 1;
      paramsArr.push(`%${escapeLikePattern(queryLower)}%`);
      whereParts.push(`(c.chunk_text ILIKE $${fullIdx} ESCAPE '\\' OR c.heading_path ILIKE $${fullIdx} ESCAPE '\\')`);
      scoreParts.push(`CASE WHEN c.chunk_text ILIKE $${fullIdx} ESCAPE '\\' THEN 100 ELSE 0 END`);
      scoreParts.push(`CASE WHEN c.heading_path ILIKE $${fullIdx} ESCAPE '\\' THEN 50 ELSE 0 END`);
    }

    for (const token of tokens) {
      const pIdx = paramsArr.length + 1;
      paramsArr.push(`%${escapeLikePattern(token)}%`);
      whereParts.push(`(c.chunk_text ILIKE $${pIdx} ESCAPE '\\' OR c.heading_path ILIKE $${pIdx} ESCAPE '\\')`);
      scoreParts.push(`CASE WHEN c.heading_path ILIKE $${pIdx} ESCAPE '\\' THEN 3 ELSE 0 END`);
      scoreParts.push(`CASE WHEN c.chunk_text ILIKE $${pIdx} ESCAPE '\\' THEN 2 ELSE 0 END`);
    }
    const limitParamIdx = paramsArr.length + 1;
    paramsArr.push(candidateLimit);

    const lexRows = await db.query<ChunkCandidateRow>(
      `SELECT c.doc_id, c.chunk_index, c.heading_path, c.location_label, c.chunk_text,
              (${scoreParts.join(' + ')}) AS lex_rank
         FROM cloud_doc_chunks c
         JOIN cloud_docs d ON d.id = c.doc_id
        WHERE c.doc_id = ANY($1::text[])
          AND c.content_sha256 = d.content_sha256
          AND (${whereParts.join(' OR ')})
        ORDER BY lex_rank DESC, c.doc_id ASC, c.chunk_index ASC
        LIMIT $${limitParamIdx}`,
      paramsArr,
    );

    const docsWithChunkHit = new Set<string>();
    const lexicalScored: Array<{
      docId: string;
      chunkIndex: number;
      headingPath: string;
      locationLabel: string;
      text: string;
      source: CloudDocSearchHitSource;
      lexicalScore: number;
    }> = [];

    for (const row of lexRows) {
      const lexScore = scoreLexicalCandidate(queryLower, tokens, row.heading_path ?? '', row.chunk_text ?? '');
      if (lexScore <= 0) continue;
      docsWithChunkHit.add(row.doc_id);
      lexicalScored.push({
        docId: row.doc_id,
        chunkIndex: Number(row.chunk_index),
        headingPath: row.heading_path ?? '',
        locationLabel: row.location_label ?? '',
        text: row.chunk_text ?? '',
        source: CLOUD_DOC_SEARCH_HIT_SOURCES.CHUNK,
        lexicalScore: lexScore,
      });
    }

    // Metadata fallback for accessible docs without chunk hits (pending/unsupported/empty/pre-backfill).
    for (const doc of scopedDocs) {
      if (docsWithChunkHit.has(doc.id)) continue;
      const metaScore = scoreLexicalCandidate(queryLower, tokens, doc.name, doc.aiSummary);
      if (metaScore <= 0) continue;
      lexicalScored.push({
        docId: doc.id,
        chunkIndex: -1,
        headingPath: doc.name,
        locationLabel: 'Metadata',
        text: doc.aiSummary || doc.name,
        source: CLOUD_DOC_SEARCH_HIT_SOURCES.METADATA,
        lexicalScore: metaScore * 0.8,
      });
    }

    lexicalScored.sort((a, b) => b.lexicalScore - a.lexicalScore || a.docId.localeCompare(b.docId));
    for (let i = 0; i < Math.min(lexicalScored.length, candidateLimit); i++) {
      const item = lexicalScored[i]!;
      upsertCandidate({
        ...item,
        rrfDelta: 1 / (CLOUD_DOC_RRF_K + i + 1),
      });
    }
  }

  const ranked = Array.from(fused.values()).sort((a, b) => (
    (b.rrfScore - a.rrfScore)
    || ((b.vectorScore ?? -1) - (a.vectorScore ?? -1))
    || ((b.lexicalScore ?? -1) - (a.lexicalScore ?? -1))
    || ((docById.get(b.docId)?.updatedAt ?? 0) - (docById.get(a.docId)?.updatedAt ?? 0))
  ));

  const perDocCount = new Map<string, number>();
  const hits: CloudDocSearchHit[] = [];

  for (const item of ranked) {
    if (hits.length >= limit) break;
    const count = perDocCount.get(item.docId) ?? 0;
    if (count >= maxChunksPerDoc) continue;
    const doc = docById.get(item.docId);
    if (!doc) continue;
    perDocCount.set(item.docId, count + 1);

    const { excerpt, matchedTerms } = buildHighlightedExcerpt(
      item.text,
      tokens,
      CLOUD_DOC_SEARCH_MAX_EXCERPT_CHARS,
      queryLower,
    );

    hits.push({
      docId: doc.id,
      name: doc.name,
      ext: doc.ext,
      folderId: doc.folderId,
      folderPath: doc.folderPath,
      citation: formatCloudDocCitation(doc.name, doc.id),
      chunkIndex: item.chunkIndex,
      headingPath: item.headingPath,
      locationLabel: item.locationLabel,
      excerpt,
      matchedTerms,
      score: Number(item.rrfScore.toFixed(6)),
      vectorScore: item.vectorScore !== null ? Number(item.vectorScore.toFixed(4)) : null,
      lexicalScore: item.lexicalScore !== null ? Number(item.lexicalScore.toFixed(4)) : null,
      source: item.source,
      indexStatus: doc.indexStatus,
      updatedAt: doc.updatedAt,
    });
  }

  return {
    query,
    requestedMode,
    effectiveMode,
    embeddingAvailable,
    visibility: accessible.visibility,
    ...(accessible.audienceDigest ? { audienceDigest: accessible.audienceDigest } : {}),
    totalAccessibleDocs: scopedDocs.length,
    hits,
  };
}

export async function getCloudDocIndexStatus(
  db: Database,
  params: {
    userId: string;
    folderId?: string | null;
    sharedAudience?: CloudDocSharedSessionAudience;
  },
): Promise<CloudDocIndexStatusSummary> {
  const accessible = await resolveAccessibleCloudDocsForSearch(db, {
    userId: params.userId,
    folderId: params.folderId,
    sharedAudience: params.sharedAudience,
  });

  const counts = createEmptyCloudDocVectorIndexCounts();
  let totalChunks = 0;

  for (const doc of accessible.docs) {
    counts[doc.indexStatus] += 1;
    totalChunks += doc.indexedChunks;
  }

  return {
    totalDocs: accessible.docs.length,
    totalChunks,
    counts,
    embeddingAvailable: isEmbeddingPoolAvailable(),
    visibility: accessible.visibility,
    ...(accessible.audienceDigest ? { audienceDigest: accessible.audienceDigest } : {}),
    folderId: params.folderId && params.folderId !== CLOUD_DOC_ROOT_FOLDER_KEY ? params.folderId : null,
  };
}
