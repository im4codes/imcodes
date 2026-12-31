/**
 * Comprehensive tests for Cloud Docs structured chunking, 384-dim pgvector
 * indexing, hybrid RRF search, strict ACL/shared-session isolation,
 * folder Wiki index generation, and migration 176 lint.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLOUD_DOC_AUDIENCE_DIGEST_FAIL_CLOSED,
  CLOUD_DOC_DEFAULT_WIKI_NAME,
  CLOUD_DOC_EFFECTIVE_SEARCH_MODES,
  CLOUD_DOC_INDEX_STATUS_API_PATH,
  CLOUD_DOC_MAX_CHUNKS_PER_DOC,
  CLOUD_DOC_REINDEX_OUTCOME_STATUSES,
  CLOUD_DOC_ROOT_FOLDER_KEY,
  CLOUD_DOC_SEARCH_API_PATH,
  CLOUD_DOC_SEARCH_ERROR_CODES,
  CLOUD_DOC_VECTOR_INDEX_STATUSES,
  CLOUD_DOC_WIKI_ACTIONS,
  buildCloudDocFolderReindexPath,
  buildCloudDocFolderWikiIndexPath,
  buildCloudDocReindexPath,
  createEmptyCloudDocVectorIndexCounts,
} from '../../shared/cloud-doc-search.js';
import {
  CLOUD_DOCS_HISTORY_ISOLATED_HEADER,
  CLOUD_DOCS_SESSION_NAME_HEADER,
  formatCloudDocCitation,
} from '../../shared/cloud-docs.js';
import { EMBEDDING_DIM, cosineSimilarity, sqlToEmbedding } from '../../shared/embedding-config.js';
import type { Database } from '../src/db/client.js';
import { lintMigrationSql } from '../src/db/migration-lint.js';
import type { Env } from '../src/env.js';
import type { CloudDocStorage } from '../src/storage/cloud-doc-storage.js';
import { extractCloudDocContent } from '../src/services/cloud-doc-content.js';
import { buildZipArchive } from '../src/services/ooxml-zip.js';
import { chunkCloudDocContent } from '../src/cloud-docs/chunker.js';

// ── Mocks ────────────────────────────────────────────────────────────────────

let mockEmbeddingAvailable = true;
const mockGenerateEmbedding = vi.fn<(text: string) => Promise<Float32Array | null>>();
const mockResolveAuth = vi.fn();
const mockListAudience = vi.fn();

vi.mock('../src/util/embedding-pool.js', () => ({
  getEmbeddingPool: () => ({
    isAvailable: () => mockEmbeddingAvailable,
    embed: (text: string) => mockGenerateEmbedding(text),
  }),
}));

vi.mock('../src/util/embedding.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/util/embedding.js')>();
  return {
    ...actual,
    generateEmbedding: (text: string) => mockGenerateEmbedding(text),
  };
});

vi.mock('../src/security/server-share-boundary.js', () => ({
  listSharedSessionAudienceUserIds: (...args: unknown[]) => mockListAudience(...args),
}));

vi.mock('../src/routes/cloud-docs.js', () => ({
  resolveRegularUserAuth: (c: unknown) => mockResolveAuth(c),
}));

const {
  backfillCloudDocVectorIndexes,
  buildHighlightedExcerpt,
  getCloudDocIndexStatus,
  indexCloudDocBytes,
  resolveEffectiveCloudDocVectorState,
  scheduleCloudDocVectorIndex,
  searchCloudDocChunks,
  tokenizeCloudDocQuery,
  waitForPendingCloudDocVectorIndexesForTests,
} = await import('../src/cloud-docs/vector-index.js');
const { generateFolderWikiIndex, normalizeWikiDocName } = await import('../src/cloud-docs/wiki-index.js');
const { createCloudDocSearchRoutes } = await import('../src/routes/cloud-doc-search.js');

// ── Deterministic pseudo-embedding helper ────────────────────────────────────

function makeNormalizedVector(seedText: string): Float32Array {
  const v = new Float32Array(EMBEDDING_DIM);
  const lower = seedText.toLowerCase();
  // Map semantic topic groups to orthogonal basis axes for deterministic cosine tests.
  if (lower.includes('违约金') || lower.includes('合同') || lower.includes('penalty')) v[0] += 5;
  if (lower.includes('临平') || lower.includes('机房') || lower.includes('deployment')) v[1] += 5;
  if (lower.includes('budget') || lower.includes('预算') || lower.includes('revenue')) v[2] += 5;
  if (lower.includes('secret') || lower.includes('token') || lower.includes('sk-')) v[3] += 5;
  const h = createHash('sha256').update(lower).digest();
  for (let i = 0; i < 16; i++) {
    v[10 + i] = (h[i]! - 128) / 1000;
  }
  let norm = 0;
  for (let i = 0; i < v.length; i++) norm += v[i]! * v[i]!;
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < v.length; i++) v[i]! /= norm;
  return v;
}

// ── In-memory fake DB + storage supporting ACL, shares, chunks & pgvector ───

interface FakeFolder {
  id: string;
  user_id: string;
  parent_id: string | null;
  name: string;
  ai_index_mode: string;
  ai_summary: string;
  created_at: number;
  updated_at: number;
}

interface FakeDoc {
  id: string;
  user_id: string;
  folder_id: string | null;
  name: string;
  ext: string;
  mime_type: string;
  size_bytes: number;
  content_sha256: string;
  storage_key: string;
  doc_version: number;
  save_seq: number;
  ai_index_mode: string;
  ai_summary: string;
  ai_summary_source: string;
  ai_summary_content_sha256: string | null;
  vector_index_sha256: string | null;
  vector_index_status: string;
  vector_index_error: string | null;
  vector_indexed_chunks: number;
  vector_indexed_at: number | null;
  created_at: number;
  updated_at: number;
  last_opened_at: number | null;
}

interface FakeChunk {
  id: string;
  doc_id: string;
  content_sha256: string;
  chunk_index: number;
  heading_path: string;
  location_label: string;
  chunk_text: string;
  char_start: number;
  char_end: number;
  embedding_model: string | null;
  embedding: string | null;
  updated_at: number;
}

interface FakeShare {
  id: string;
  target_kind: 'doc' | 'folder';
  target_id: string;
  share_mode: 'user' | 'team';
  target_user_id: string | null;
  target_team_id: string | null;
  role: 'viewer' | 'editor';
  allow_download: boolean;
  created_by: string;
  created_at: number;
  updated_at: number;
  revoked_at: number | null;
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function createFakeEnv() {
  const users = new Map<string, { id: string; status: string; username: string; display_name: string }>([
    ['u_alice', { id: 'u_alice', status: 'active', username: 'alice', display_name: 'Alice' }],
    ['u_bob', { id: 'u_bob', status: 'active', username: 'bob', display_name: 'Bob' }],
    ['u_carol', { id: 'u_carol', status: 'active', username: 'carol', display_name: 'Carol' }],
  ]);
  const folders = new Map<string, FakeFolder>();
  const docs = new Map<string, FakeDoc>();
  const chunks = new Map<string, FakeChunk>();
  const shares = new Map<string, FakeShare>();
  const blobs = new Map<string, Buffer>();
  const pinnedKeys = new Set<string>();
  const advisoryLocks = new Map<string, Promise<void>>();
  const advisoryLockCalls: string[] = [];

  const storage: CloudDocStorage = {
    async write(key, bytes) {
      blobs.set(key, Buffer.from(bytes));
      return { sizeBytes: bytes.length, sha256: sha256(bytes) };
    },
    async read(key) {
      const b = blobs.get(key);
      if (!b) throw new Error(`missing blob ${key}`);
      return Buffer.from(b);
    },
    async exists(key) {
      return blobs.has(key);
    },
    async delete(key) {
      blobs.delete(key);
    },
  };

  function addDoc(input: {
    id: string;
    userId: string;
    folderId?: string | null;
    name: string;
    ext?: string;
    content: string | Buffer;
    aiSummary?: string;
    aiSummarySource?: string;
    updatedAt?: number;
  }): { doc: FakeDoc; bytes: Buffer } {
    const bytes = Buffer.isBuffer(input.content) ? input.content : Buffer.from(input.content, 'utf8');
    const ext = input.ext ?? (input.name.includes('.') ? `.${input.name.split('.').pop()}` : '.md');
    const key = `${input.userId}/${input.id}_v1`;
    blobs.set(key, bytes);
    const now = input.updatedAt ?? Date.now();
    const doc: FakeDoc = {
      id: input.id,
      user_id: input.userId,
      folder_id: input.folderId ?? null,
      name: input.name,
      ext,
      mime_type: ext === '.md' ? 'text/markdown' : 'application/octet-stream',
      size_bytes: bytes.length,
      content_sha256: sha256(bytes),
      storage_key: key,
      doc_version: 1,
      save_seq: 0,
      ai_index_mode: 'auto',
      ai_summary: input.aiSummary ?? '',
      ai_summary_source: input.aiSummarySource ?? 'auto',
      ai_summary_content_sha256: null,
      vector_index_sha256: null,
      vector_index_status: 'pending',
      vector_index_error: null,
      vector_indexed_chunks: 0,
      vector_indexed_at: null,
      created_at: now,
      updated_at: now,
      last_opened_at: null,
    };
    docs.set(doc.id, doc);
    return { doc, bytes };
  }

  function deleteDocCascade(docId: string) {
    docs.delete(docId);
    for (const [cid, c] of chunks.entries()) {
      if (c.doc_id === docId) chunks.delete(cid);
    }
  }

  function matchIlike(haystack: string, pattern: string): boolean {
    const unescaped = pattern
      .replace(/^%|%$/g, '')
      .replace(/\\([\\%_])/g, '$1')
      .toLowerCase();
    return haystack.toLowerCase().includes(unescaped);
  }

  const runQuery = async (sql: string, params: unknown[] = []): Promise<unknown[]> => {
    const s = sql.replace(/\s+/g, ' ').trim();

    if (s.includes('FROM users WHERE id = $1')) {
      const u = users.get(String(params[0]));
      return u ? [u] : [];
    }
    if (s.includes('FROM users WHERE id = ANY(')) {
      const ids = (params[0] as string[]) ?? [];
      return ids.map((id) => users.get(id)).filter(Boolean);
    }
    if (s.includes('FROM team_members')) {
      return [];
    }
    if (s.includes('FROM cloud_doc_shares')) {
      const active = Array.from(shares.values()).filter((sh) => sh.revoked_at === null);
      if (s.includes('target_user_id = $1')) {
        const uid = String(params[0]);
        return active.filter((sh) => sh.share_mode === 'user' && sh.target_user_id === uid);
      }
      if (s.includes('target_kind = $1 AND target_id = $2')) {
        return active.filter(
          (sh) => sh.target_kind === params[0] && sh.target_id === params[1],
        );
      }
      if (s.includes('target_kind = $1 AND target_id = ANY(')) {
        const ids = new Set((params[1] as string[]) ?? []);
        return active.filter(
          (sh) => sh.target_kind === params[0] && ids.has(sh.target_id),
        );
      }
      return active;
    }
    if (s.includes('FROM cloud_doc_folders WHERE user_id = ANY(')) {
      const ownerIds = new Set((params[0] as string[]) ?? []);
      return Array.from(folders.values()).filter((f) => ownerIds.has(f.user_id));
    }
    if (s.includes('FROM cloud_doc_folders WHERE user_id = $1 AND id = $2')) {
      const f = folders.get(String(params[1]));
      return f && f.user_id === params[0] ? [{ ...f }] : [];
    }
    if (s.includes('FROM cloud_doc_folders WHERE id = $1 AND user_id = $2')) {
      const f = folders.get(String(params[0]));
      return f && f.user_id === params[1] ? [{ ...f }] : [];
    }
    if (s.includes('FROM cloud_doc_folders WHERE user_id = $1')) {
      return Array.from(folders.values()).filter((f) => f.user_id === params[0]);
    }
    if (s.includes('FROM cloud_doc_folders WHERE id = $1')) {
      const f = folders.get(String(params[0]));
      return f ? [{ ...f }] : [];
    }
    if (s.includes('FROM cloud_doc_folders WHERE id = ANY(')) {
      const ids = new Set((params[0] as string[]) ?? []);
      return Array.from(folders.values()).filter((f) => ids.has(f.id));
    }
    if (s.includes('FROM cloud_doc_live_ops op') && s.includes('AS pinned')) {
      const docId = String(params[0]);
      const storageKey = String(params[1]);
      return pinnedKeys.has(`${docId}:${storageKey}`) ? [{ pinned: 1 }] : [];
    }
    if (s.includes('FROM cloud_docs WHERE id = $1 FOR UPDATE')) {
      const d = docs.get(String(params[0]));
      return d ? [{ ...d }] : [];
    }
    if (s.includes('FROM cloud_docs WHERE id = $1')) {
      const d = docs.get(String(params[0]));
      return d ? [{ ...d }] : [];
    }
    if (s.includes('FROM cloud_docs WHERE id = ANY(')) {
      const ids = new Set((params[0] as string[]) ?? []);
      return Array.from(docs.values()).filter((d) => ids.has(d.id)).map((d) => ({ ...d }));
    }
    if (s.includes('FROM cloud_docs WHERE user_id = ANY(')) {
      const ownerIds = new Set((params[0] as string[]) ?? []);
      return Array.from(docs.values()).filter((d) => ownerIds.has(d.user_id)).map((d) => ({ ...d }));
    }
    if (s.includes('FROM cloud_docs WHERE user_id = $1') && s.includes('folder_id IS NULL')) {
      return Array.from(docs.values()).filter((d) => d.user_id === params[0] && d.folder_id === null).map((d) => ({ ...d }));
    }
    if (s.includes('FROM cloud_docs WHERE user_id = $1') && s.includes('folder_id = $2')) {
      return Array.from(docs.values()).filter((d) => d.user_id === params[0] && d.folder_id === params[1]).map((d) => ({ ...d }));
    }
    if (s.includes('FROM cloud_docs WHERE user_id = $1')) {
      return Array.from(docs.values()).filter((d) => d.user_id === params[0]).map((d) => ({ ...d }));
    }
    // Backfill query (offline excludes current-SHA lexical_only & same-SHA failed; online prioritizes Tier 0 before Tier 1)
    if (s.includes('FROM cloud_docs WHERE vector_index_sha256 IS DISTINCT FROM content_sha256')) {
      const limit = Number(params[0] ?? 20);
      const isOnline = s.includes('IN ($2, $3)');
      const filtered = Array.from(docs.values()).filter((d) => {
        const staleOrPending = d.vector_index_sha256 !== d.content_sha256 || d.vector_index_status === CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING;
        if (staleOrPending) return true;
        return isOnline && d.vector_index_status === CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY;
      });
      filtered.sort((a, b) => {
        if (isOnline) {
          const tierA = (a.vector_index_sha256 !== a.content_sha256 || a.vector_index_status === CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING) ? 0 : 1;
          const tierB = (b.vector_index_sha256 !== b.content_sha256 || b.vector_index_status === CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING) ? 0 : 1;
          if (tierA !== tierB) return tierA - tierB;
        }
        return a.updated_at - b.updated_at || a.id.localeCompare(b.id);
      });
      return filtered.slice(0, limit).map((d) => ({
        id: d.id,
        content_sha256: d.content_sha256,
        vector_index_sha256: d.vector_index_sha256,
        vector_index_status: d.vector_index_status,
      }));
    }
    // Vector search query
    if (s.includes('FROM cloud_doc_chunks c JOIN cloud_docs d ON d.id = c.doc_id') && s.includes('<=>')) {
      const allowedIds = new Set((params[0] as string[]) ?? []);
      const qVec = sqlToEmbedding(String(params[1]));
      const limit = Number(params[2] ?? 40);
      return Array.from(chunks.values())
        .filter((c) => {
          const d = docs.get(c.doc_id);
          return Boolean(d && allowedIds.has(c.doc_id) && c.embedding && c.content_sha256 === d.content_sha256);
        })
        .map((c) => ({
          doc_id: c.doc_id,
          chunk_index: c.chunk_index,
          heading_path: c.heading_path,
          location_label: c.location_label,
          chunk_text: c.chunk_text,
          vector_score: cosineSimilarity(sqlToEmbedding(c.embedding!), qVec),
        }))
        .sort((a, b) => b.vector_score - a.vector_score)
        .slice(0, limit);
    }
    // Lexical search query (evaluates SQL lex_rank ordering before LIMIT)
    if (s.includes('FROM cloud_doc_chunks c JOIN cloud_docs d ON d.id = c.doc_id') && s.includes('ILIKE')) {
      const allowedIds = new Set((params[0] as string[]) ?? []);
      const limit = Number(params[params.length - 1] ?? 40);
      const hasFullPhraseScore = s.includes('THEN 100 ELSE 0 END');
      const fullPattern = hasFullPhraseScore ? String(params[1]) : null;
      const tokenPatterns = params.slice(hasFullPhraseScore ? 2 : 1, params.length - 1).map(String);
      const allPatterns = fullPattern ? [fullPattern, ...tokenPatterns] : tokenPatterns;

      const matched = Array.from(chunks.values())
        .filter((c) => {
          const d = docs.get(c.doc_id);
          if (!d || !allowedIds.has(c.doc_id) || c.content_sha256 !== d.content_sha256) return false;
          return allPatterns.some((p) => matchIlike(c.chunk_text, p) || matchIlike(c.heading_path, p));
        })
        .map((c) => {
          let lexRank = 0;
          if (fullPattern) {
            if (matchIlike(c.chunk_text, fullPattern)) lexRank += 100;
            if (matchIlike(c.heading_path, fullPattern)) lexRank += 50;
          }
          for (const p of tokenPatterns) {
            if (matchIlike(c.heading_path, p)) lexRank += 3;
            if (matchIlike(c.chunk_text, p)) lexRank += 2;
          }
          return {
            doc_id: c.doc_id,
            chunk_index: c.chunk_index,
            heading_path: c.heading_path,
            location_label: c.location_label,
            chunk_text: c.chunk_text,
            lex_rank: lexRank,
          };
        });

      matched.sort((a, b) => (
        (b.lex_rank - a.lex_rank)
        || a.doc_id.localeCompare(b.doc_id)
        || (a.chunk_index - b.chunk_index)
      ));
      return matched.slice(0, limit);
    }
    // Wiki headings query
    if (s.includes('FROM cloud_doc_chunks c JOIN cloud_docs d ON d.id = c.doc_id') && s.includes('heading_path <>')) {
      const allowedIds = new Set((params[0] as string[]) ?? []);
      return Array.from(chunks.values())
        .filter((c) => {
          const d = docs.get(c.doc_id);
          return Boolean(d && allowedIds.has(c.doc_id) && c.content_sha256 === d.content_sha256 && c.heading_path);
        })
        .sort((a, b) => a.doc_id.localeCompare(b.doc_id) || a.chunk_index - b.chunk_index)
        .map((c) => ({ doc_id: c.doc_id, heading_path: c.heading_path }));
    }
    // INSERT INTO cloud_docs RETURNING ...
    if (s.startsWith('INSERT INTO cloud_docs')) {
      const [
        id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
        storage_key, doc_version, ai_index_mode, ai_summary, ai_summary_source, ai_summary_content_sha256,
        created_at, updated_at,
      ] = params;
      const row: FakeDoc = {
        id: String(id),
        user_id: String(user_id),
        folder_id: folder_id === null || folder_id === undefined ? null : String(folder_id),
        name: String(name),
        ext: String(ext),
        mime_type: String(mime_type),
        size_bytes: Number(size_bytes),
        content_sha256: String(content_sha256),
        storage_key: String(storage_key),
        doc_version: Number(doc_version ?? 1),
        save_seq: 0,
        ai_index_mode: String(ai_index_mode ?? 'auto'),
        ai_summary: String(ai_summary ?? ''),
        ai_summary_source: String(ai_summary_source ?? 'auto'),
        ai_summary_content_sha256: ai_summary_content_sha256 ? String(ai_summary_content_sha256) : null,
        vector_index_sha256: null,
        vector_index_status: 'pending',
        vector_index_error: null,
        vector_indexed_chunks: 0,
        vector_indexed_at: null,
        created_at: Number(created_at ?? Date.now()),
        updated_at: Number(updated_at ?? Date.now()),
        last_opened_at: null,
      };
      docs.set(row.id, row);
      return [{ ...row }];
    }
    // UPDATE cloud_docs SET storage_key = ... RETURNING ...
    if (s.startsWith('UPDATE cloud_docs SET storage_key = $1')) {
      const [newStorageKey, sizeBytes, contentSha, nextVersion, now, docId, userId, expectedVersion] = params;
      const d = docs.get(String(docId));
      if (!d || d.user_id !== userId || d.doc_version !== Number(expectedVersion)) return [];
      d.storage_key = String(newStorageKey);
      d.size_bytes = Number(sizeBytes);
      d.content_sha256 = String(contentSha);
      d.doc_version = Number(nextVersion);
      d.updated_at = Number(now);
      if (s.includes('ai_summary = $')) {
        const m = /ai_summary = \$(\d+)/.exec(s);
        if (m) d.ai_summary = String(params[Number(m[1]) - 1]);
      }
      return [{ ...d }];
    }
    return [];
  };

  const runExecute = async (sql: string, params: unknown[] = []): Promise<{ changes: number }> => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('DELETE FROM cloud_doc_chunks WHERE doc_id = $1')) {
      const docId = String(params[0]);
      let removed = 0;
      for (const [cid, c] of chunks.entries()) {
        if (c.doc_id === docId) {
          chunks.delete(cid);
          removed += 1;
        }
      }
      return { changes: removed };
    }
    if (s.startsWith('INSERT INTO cloud_doc_chunks')) {
      const [
        id, doc_id, content_sha256, chunk_index, heading_path, location_label,
        chunk_text, char_start, char_end, embedding_model, embedding, updated_at,
      ] = params;
      chunks.set(String(id), {
        id: String(id),
        doc_id: String(doc_id),
        content_sha256: String(content_sha256),
        chunk_index: Number(chunk_index),
        heading_path: String(heading_path ?? ''),
        location_label: String(location_label ?? ''),
        chunk_text: String(chunk_text ?? ''),
        char_start: Number(char_start ?? 0),
        char_end: Number(char_end ?? 0),
        embedding_model: embedding_model ? String(embedding_model) : null,
        embedding: embedding ? String(embedding) : null,
        updated_at: Number(updated_at ?? Date.now()),
      });
      return { changes: 1 };
    }
    if (s.startsWith('UPDATE cloud_docs SET vector_index_sha256 = $1')) {
      const [sha, status, errOrCount, chunksOrAt, atOrDocId, maybeDocId] = params;
      if (s.includes('vector_index_error = NULL')) {
        const docId = String(atOrDocId);
        const d = docs.get(docId);
        if (!d || d.content_sha256 !== String(sha)) return { changes: 0 };
        d.vector_index_sha256 = String(sha);
        d.vector_index_status = String(status);
        d.vector_index_error = null;
        d.vector_indexed_chunks = Number(errOrCount);
        d.vector_indexed_at = Number(chunksOrAt);
        return { changes: 1 };
      }
      const docId = String(maybeDocId);
      const d = docs.get(docId);
      if (!d || d.content_sha256 !== String(sha)) return { changes: 0 };
      d.vector_index_sha256 = String(sha);
      d.vector_index_status = String(status);
      d.vector_index_error = errOrCount === null ? null : String(errOrCount);
      d.vector_indexed_chunks = Number(chunksOrAt);
      d.vector_indexed_at = Number(atOrDocId);
      return { changes: 1 };
    }
    return { changes: 0 };
  };

  const db = {
    query: vi.fn((sql: string, params?: unknown[]) => runQuery(sql, params)),
    queryOne: vi.fn(async (sql: string, params?: unknown[]) => {
      const rows = await runQuery(sql, params);
      return rows[0] ?? null;
    }),
    execute: vi.fn((sql: string, params?: unknown[]) => runExecute(sql, params)),
    transaction: vi.fn(async (fn: (tx: Database) => Promise<unknown>) => {
      const releases: Array<() => void> = [];
      const txDb = {
        query: vi.fn((sql: string, params?: unknown[]) => runQuery(sql, params)),
        queryOne: vi.fn(async (sql: string, params?: unknown[]) => {
          if (sql.includes('pg_advisory_xact_lock')) {
            const key = String(params?.[0] ?? '');
            advisoryLockCalls.push(key);
            const prev = advisoryLocks.get(key) ?? Promise.resolve();
            let releaseFn: () => void = () => {};
            const current = new Promise<void>((res) => {
              releaseFn = res;
            });
            const tail = prev.then(() => current);
            advisoryLocks.set(key, tail);
            await prev;
            releases.push(() => {
              releaseFn();
              if (advisoryLocks.get(key) === tail) {
                advisoryLocks.delete(key);
              }
            });
            return { locked: true };
          }
          const rows = await runQuery(sql, params);
          return rows[0] ?? null;
        }),
        execute: vi.fn((sql: string, params?: unknown[]) => runExecute(sql, params)),
      } as unknown as Database;
      try {
        return await fn(txDb);
      } finally {
        while (releases.length > 0) {
          releases.pop()!();
        }
      }
    }),
  } as unknown as Database;

  return { db, storage, folders, docs, chunks, shares, blobs, pinnedKeys, advisoryLockCalls, addDoc, deleteDocCascade };
}

describe('migration 177 lint', () => {
  it('passes zero-downtime migration lint and forbids global HNSW index', async () => {
    const path = resolve(import.meta.dirname, '../src/db/migrations/177_cloud_doc_vector_index.sql');
    const sql = await readFile(path, 'utf8');
    const result = lintMigrationSql('177_cloud_doc_vector_index.sql', sql);
    expect(result.violations).toEqual([]);
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS cloud_doc_chunks');
    expect(sql).toContain('ON DELETE CASCADE');
    expect(sql).toContain('vector(384)');
    expect(sql).not.toMatch(/USING\s+hnsw/i);
    expect(sql).toContain('idx_cloud_doc_chunks_doc_sha');
    expect(sql).toContain('idx_cloud_doc_chunks_doc_idx');
    expect(sql).toContain('idx_cloud_docs_vector_backfill');
  });
});

describe('structured cloud doc chunker', () => {
  it('tracks Markdown heading stacks while ignoring hashes inside fenced code blocks', () => {
    const md = [
      '# 第3章 合同条款',
      '引言内容。',
      '```bash',
      '# 这不是标题',
      'echo hi',
      '```',
      '## 3.2 违约责任',
      '违约金比例为合同总额的百分之十。',
    ].join('\n');
    const res = chunkCloudDocContent('.md', { ext: '.md', format: 'text', content: md, truncated: false });
    expect(res.truncated).toBe(false);
    expect(res.chunks.length).toBe(2);
    expect(res.chunks[0]!.headingPath).toBe('第3章 合同条款');
    expect(res.chunks[0]!.text).toContain('# 这不是标题');
    expect(res.chunks[1]!.headingPath).toBe('第3章 合同条款 > 3.2 违约责任');
    expect(res.chunks[1]!.locationLabel).toContain('3.2 违约责任');
  });

  it('chunks XLSX by sheet and row range with repeated header row', () => {
    const rows = [
      ['部门', '预算', '备注'],
      ...Array.from({ length: 30 }, (_, i) => [`部门-${i + 1}`, `${(i + 1) * 1000}`, '说明文本'.repeat(10)]),
    ];
    const res = chunkCloudDocContent(
      '.xlsx',
      { ext: '.xlsx', format: 'xlsx', content: '', truncated: false, sheets: [{ name: 'Q4预算', rows }] },
      { targetChars: 300 },
    );
    expect(res.chunks.length).toBeGreaterThan(1);
    expect(res.chunks[0]!.headingPath).toBe('Sheet: Q4预算');
    expect(res.chunks[0]!.locationLabel).toMatch(/^Sheet:Q4预算 R1-\d+$/);
    expect(res.chunks[1]!.text).toContain('部门\t预算\t备注');
  });

  it('chunks PPTX by slide index and title', () => {
    const res = chunkCloudDocContent('.pptx', {
      ext: '.pptx',
      format: 'pptx',
      content: '',
      truncated: false,
      slides: [
        { index: 1, title: '架构总览', texts: ['分层设计与模块边界'] },
        { index: 2, title: '临平机房部署', texts: ['双活节点切换流程'] },
      ],
    });
    expect(res.chunks).toHaveLength(2);
    expect(res.chunks[0]!.headingPath).toBe('Slide 1: 架构总览');
    expect(res.chunks[0]!.locationLabel).toBe('Slide 1');
    expect(res.chunks[1]!.headingPath).toBe('Slide 2: 临平机房部署');
    expect(res.chunks[1]!.locationLabel).toBe('Slide 2');
  });

  it('handles empty text, UTF-16 surrogate pairs, and enforces maxChunks cap', () => {
    expect(chunkCloudDocContent('.txt', { ext: '.txt', format: 'text', content: '   \n\t ', truncated: false }).chunks).toEqual([]);

    const emojiText = '🚀✨'.repeat(500);
    const emojiRes = chunkCloudDocContent('.txt', { ext: '.txt', format: 'text', content: emojiText, truncated: false }, {
      targetChars: 151,
      overlapChars: 21,
    });
    for (const c of emojiRes.chunks) {
      // No lone surrogates anywhere in chunk text.
      expect(c.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }

    const huge = '一段超长文档内容用于测试最大分片截断保护。'.repeat(2000);
    const capped = chunkCloudDocContent('.txt', { ext: '.txt', format: 'text', content: huge, truncated: false }, {
      targetChars: 120,
      overlapChars: 0,
      maxChunks: CLOUD_DOC_MAX_CHUNKS_PER_DOC,
    });
    expect(capped.chunks.length).toBe(CLOUD_DOC_MAX_CHUNKS_PER_DOC);
    expect(capped.truncated).toBe(true);
  });
});

describe('incremental vector indexing, backfill, hybrid search, ACL & wiki index', () => {
  beforeEach(() => {
    mockEmbeddingAvailable = true;
    mockGenerateEmbedding.mockReset();
    mockGenerateEmbedding.mockImplementation(async (text: string) => (
      mockEmbeddingAvailable ? makeNormalizedVector(text) : null
    ));
    mockListAudience.mockReset();
    mockResolveAuth.mockReset();
  });

  it('indexes idempotently, redacts secrets, handles stale concurrent writes, unsupported formats, and offline upgrade', async () => {
    const env = createFakeEnv();
    const { doc, bytes } = env.addDoc({
      id: 'cdoc_manual_1',
      userId: 'u_alice',
      name: '合同说明.md',
      content: '# 合同\n违约金比例为10%。密钥 sk-SYNTHETICSECRETKEY1234567890ABCD 绝不可入库。',
      aiSummarySource: 'manual',
    });

    // First index runs even when `aiSummarySource === 'manual'`.
    const first = await indexCloudDocBytes(env.db, {
      docId: doc.id,
      ext: doc.ext,
      contentSha256: doc.content_sha256,
      bytes,
    });
    expect(first.status).toBe(CLOUD_DOC_VECTOR_INDEX_STATUSES.INDEXED);
    expect(first.chunksIndexed).toBe(1);
    const storedChunk = Array.from(env.chunks.values())[0]!;
    expect(storedChunk.chunk_text).not.toContain('sk-SYNTHETICSECRETKEY1234567890ABCD');
    expect(mockGenerateEmbedding.mock.calls[0]![0]).not.toContain('sk-SYNTHETICSECRETKEY1234567890ABCD');

    // Second call with same SHA short-circuits idempotently.
    mockGenerateEmbedding.mockClear();
    const second = await indexCloudDocBytes(env.db, {
      docId: doc.id,
      ext: doc.ext,
      contentSha256: doc.content_sha256,
      bytes,
    });
    expect(second.status).toBe('skipped_current');
    expect(mockGenerateEmbedding).not.toHaveBeenCalled();

    // Concurrent V2 update mid-flight during V1 embedding computation:
    // use `force: true` with current V1 SHA so it passes pre-check, then mutates SHA to V2
    // inside `generateEmbedding`, proving the transaction `FOR UPDATE` guard blocks stale commit.
    const v2Bytes = Buffer.from('# New\n临平机房部署指南', 'utf8');
    const v2Sha = sha256(v2Bytes);
    mockGenerateEmbedding.mockImplementationOnce(async () => {
      // Simulate V2 landing while V1 is computing embeddings.
      doc.content_sha256 = v2Sha;
      env.blobs.set(doc.storage_key, v2Bytes);
      return makeNormalizedVector('old');
    });
    const staleOutcome = await indexCloudDocBytes(env.db, {
      docId: doc.id,
      ext: doc.ext,
      contentSha256: doc.content_sha256,
      bytes,
      force: true,
    });
    expect(staleOutcome.status).toBe('skipped_stale');
    expect(doc.vector_index_sha256).not.toBe(v2Sha);

    // Unsupported binary format records `unsupported` + SHA so backfill skips repeating it.
    const imgDoc = env.addDoc({
      id: 'cdoc_img_1',
      userId: 'u_alice',
      name: 'diagram.png',
      ext: '.png',
      content: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    });
    const imgRes = await indexCloudDocBytes(env.db, {
      docId: imgDoc.doc.id,
      ext: imgDoc.doc.ext,
      contentSha256: imgDoc.doc.content_sha256,
      bytes: imgDoc.bytes,
    });
    expect(imgRes.status).toBe(CLOUD_DOC_VECTOR_INDEX_STATUSES.UNSUPPORTED);
    expect(imgDoc.doc.vector_index_sha256).toBe(imgDoc.doc.content_sha256);

    // Offline embedding worker stores `lexical_only`, then backfill upgrades to `indexed` after recovery.
    mockGenerateEmbedding.mockReset();
    mockGenerateEmbedding.mockImplementation(async (text: string) => (
      mockEmbeddingAvailable ? makeNormalizedVector(text) : null
    ));
    mockEmbeddingAvailable = false;
    const offDoc = env.addDoc({
      id: 'cdoc_off_1',
      userId: 'u_alice',
      name: '离线文档.md',
      content: '临平机房部署与验收步骤。',
    });
    const offRes = await indexCloudDocBytes(env.db, {
      docId: offDoc.doc.id,
      ext: offDoc.doc.ext,
      contentSha256: offDoc.doc.content_sha256,
      bytes: offDoc.bytes,
    });
    expect(offRes.status).toBe(CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY);
    expect(offDoc.doc.vector_indexed_chunks).toBe(1);

    mockEmbeddingAvailable = true;
    const bf = await backfillCloudDocVectorIndexes(env.db, env.storage, { limit: 10 });
    expect(bf.indexed).toBe(2); // upgraded cdoc_off_1 + updated cdoc_manual_1 (v2); skipped unsupported imgDoc
    expect(offDoc.doc.vector_index_status).toBe(CLOUD_DOC_VECTOR_INDEX_STATUSES.INDEXED);

    // Schedule helper runs async & coalesces cleanly.
    scheduleCloudDocVectorIndex({
      db: env.db,
      docId: offDoc.doc.id,
      ext: offDoc.doc.ext,
      contentSha256: offDoc.doc.content_sha256,
      bytes: offDoc.bytes,
    });
    await waitForPendingCloudDocVectorIndexesForTests();
  });

  it('enforces ACL, share/revoke, shared-session intersection, CJK hybrid RRF search, fallback, and delete cascade', async () => {
    const env = createFakeEnv();
    env.folders.set('fld_ops', {
      id: 'fld_ops',
      user_id: 'u_alice',
      parent_id: null,
      name: '运维手册',
      ai_index_mode: 'auto',
      ai_summary: '',
      created_at: 1000,
      updated_at: 1000,
    });
    env.folders.set('fld_ops_sub', {
      id: 'fld_ops_sub',
      user_id: 'u_alice',
      parent_id: 'fld_ops',
      name: '机房',
      ai_index_mode: 'auto',
      ai_summary: '',
      created_at: 1000,
      updated_at: 1000,
    });

    const dPrivate = env.addDoc({
      id: 'cdoc_priv',
      userId: 'u_alice',
      folderId: 'fld_ops_sub',
      name: '临平机房部署.md',
      content: '# 部署\n临平机房部署标准步骤与回滚策略。',
    });
    const dContract = env.addDoc({
      id: 'cdoc_contract',
      userId: 'u_alice',
      name: '采购合同.md',
      content: '# 第3章\n违约金比例为合同总价的10%。',
    });
    const dPending = env.addDoc({
      id: 'cdoc_pending',
      userId: 'u_alice',
      name: '未切片手册.pdf',
      ext: '.pdf',
      content: Buffer.from('%PDF-1.4'),
      aiSummary: '临平机房网络拓扑说明',
    });

    await indexCloudDocBytes(env.db, { docId: dPrivate.doc.id, ext: '.md', contentSha256: dPrivate.doc.content_sha256, bytes: dPrivate.bytes });
    await indexCloudDocBytes(env.db, { docId: dContract.doc.id, ext: '.md', contentSha256: dContract.doc.content_sha256, bytes: dContract.bytes });

    // Alice finds CJK spaceless query in hybrid mode with citation and excerpt.
    const aliceHits = await searchCloudDocChunks(env.db, {
      userId: 'u_alice',
      query: '临平机房部署',
      folderId: 'fld_ops',
    });
    expect(aliceHits.effectiveMode).toBe('hybrid');
    expect(aliceHits.hits.length).toBeGreaterThanOrEqual(1);
    expect(aliceHits.hits[0]!.docId).toBe('cdoc_priv');
    expect(aliceHits.hits[0]!.citation).toBe(formatCloudDocCitation('临平机房部署.md', 'cdoc_priv'));
    expect(aliceHits.hits[0]!.excerpt).toContain('临平机房');

    // Metadata fallback matches unindexed PDF when searching across all folders.
    const metaHits = await searchCloudDocChunks(env.db, { userId: 'u_alice', query: '网络拓扑' });
    expect(metaHits.hits.some((h) => h.docId === 'cdoc_pending' && h.source === 'metadata')).toBe(true);

    // Bob cannot see Alice's private docs.
    const bobBefore = await searchCloudDocChunks(env.db, { userId: 'u_bob', query: '临平机房部署' });
    expect(bobBefore.hits).toEqual([]);

    // Share dContract to Bob -> Bob sees dContract, NOT dPrivate.
    env.shares.set('sh_1', {
      id: 'sh_1',
      target_kind: 'doc',
      target_id: 'cdoc_contract',
      share_mode: 'user',
      target_user_id: 'u_bob',
      target_team_id: null,
      role: 'viewer',
      allow_download: true,
      created_by: 'u_alice',
      created_at: 1000,
      updated_at: 1000,
      revoked_at: null,
    });
    const bobShared = await searchCloudDocChunks(env.db, { userId: 'u_bob', query: '违约金比例' });
    expect(bobShared.hits.map((h) => h.docId)).toEqual(['cdoc_contract']);

    // Shared session with Alice + Bob + Carol (Carol has no access) -> intersection is EMPTY.
    const commonEmpty = await searchCloudDocChunks(env.db, {
      userId: 'u_alice',
      query: '违约金比例',
      sharedAudience: { ownerUserId: 'u_alice', actingUserId: 'u_alice', collaboratorUserIds: ['u_bob', 'u_carol'] },
    });
    expect(commonEmpty.visibility).toBe('shared_common');
    expect(commonEmpty.hits).toEqual([]);

    // Shared session with Alice + Bob -> dContract IS visible, dPrivate is NOT.
    const commonContract = await searchCloudDocChunks(env.db, {
      userId: 'u_alice',
      query: '违约金比例',
      sharedAudience: { ownerUserId: 'u_alice', actingUserId: 'u_alice', collaboratorUserIds: ['u_bob'] },
    });
    expect(commonContract.hits.map((h) => h.docId)).toEqual(['cdoc_contract']);
    const commonPrivate = await searchCloudDocChunks(env.db, {
      userId: 'u_alice',
      query: '临平机房部署',
      sharedAudience: { ownerUserId: 'u_alice', actingUserId: 'u_alice', collaboratorUserIds: ['u_bob'] },
    });
    expect(commonPrivate.hits.map((h) => h.docId)).not.toContain('cdoc_priv');
    expect(commonPrivate.hits.every((h) => h.docId === 'cdoc_contract')).toBe(true);

    // Missing owner fails closed.
    const failClosed = await searchCloudDocChunks(env.db, {
      userId: 'u_alice',
      query: '违约金比例',
      sharedAudience: { ownerUserId: null, actingUserId: 'u_alice', collaboratorUserIds: ['u_bob'] },
    });
    expect(failClosed.hits).toEqual([]);
    expect(failClosed.audienceDigest).toBe('fail_closed');

    // Revoking share immediately hides doc from Bob.
    env.shares.delete('sh_1');
    const bobRevoked = await searchCloudDocChunks(env.db, { userId: 'u_bob', query: '违约金比例' });
    expect(bobRevoked.hits).toEqual([]);

    // Embedding offline degrades cleanly to `lexical_fallback`.
    mockEmbeddingAvailable = false;
    const fallbackHits = await searchCloudDocChunks(env.db, { userId: 'u_alice', query: '违约金比例' });
    expect(fallbackHits.effectiveMode).toBe('lexical_fallback');
    expect(fallbackHits.embeddingAvailable).toBe(false);
    expect(fallbackHits.hits[0]!.docId).toBe('cdoc_contract');

    // Cascade delete removes chunks and stops search hits.
    env.deleteDocCascade('cdoc_contract');
    const afterDelete = await searchCloudDocChunks(env.db, { userId: 'u_alice', query: '违约金比例' });
    expect(afterDelete.hits).toEqual([]);

    // Tokenizer & excerpt helpers produce expected terms.
    expect(tokenizeCloudDocQuery('违约金比例 API')).toEqual(expect.arrayContaining(['api', '违约金比例', '违约', '比例']));
    const ex = buildHighlightedExcerpt('前置'.repeat(100) + '核心违约金比例条款' + '后置'.repeat(100), ['违约金比例'], 60);
    expect(ex.excerpt).toContain('违约金比例');
    expect(ex.excerpt.length).toBeLessThanOrEqual(60);
  });

  it('enforces ACL on reindex & wiki-index routes, creates/updates Wiki idempotently, and handles shared-session headers', async () => {
    const env = createFakeEnv();
    env.folders.set('fld_kb', {
      id: 'fld_kb',
      user_id: 'u_alice',
      parent_id: null,
      name: '知识库',
      ai_index_mode: 'auto',
      ai_summary: '',
      created_at: 1000,
      updated_at: 1000,
    });
    const d1 = env.addDoc({
      id: 'cdoc_kb_1',
      userId: 'u_alice',
      folderId: 'fld_kb',
      name: '上线清单.md',
      content: '# 发布前检查\n确认备份与回滚脚本就绪。\n## 数据库迁移\n使用幂等 DDL。',
      aiSummary: '生产发布前检查清单。',
    });
    await indexCloudDocBytes(env.db, { docId: d1.doc.id, ext: '.md', contentSha256: d1.doc.content_sha256, bytes: d1.bytes });

    // Share folder to Bob as VIEWER (read-only).
    env.shares.set('sh_kb_bob', {
      id: 'sh_kb_bob',
      target_kind: 'folder',
      target_id: 'fld_kb',
      share_mode: 'user',
      target_user_id: 'u_bob',
      target_team_id: null,
      role: 'viewer',
      allow_download: true,
      created_by: 'u_alice',
      created_at: 1000,
      updated_at: 1000,
      revoked_at: null,
    });

    const app = new Hono<{ Bindings: Env }>();
    app.route('/api', createCloudDocSearchRoutes(env.storage));
    const appEnv = { DB: env.db } as unknown as Env;

    // Viewer cannot reindex doc or folder or write Wiki.
    mockResolveAuth.mockResolvedValue({ userId: 'u_bob' });
    expect((await app.request(buildCloudDocReindexPath('cdoc_kb_1'), { method: 'POST' }, appEnv)).status).toBe(403);
    expect((await app.request(buildCloudDocFolderReindexPath('fld_kb'), { method: 'POST' }, appEnv)).status).toBe(403);
    expect((await app.request(buildCloudDocFolderWikiIndexPath('fld_kb'), { method: 'POST' }, appEnv)).status).toBe(403);

    // Owner checks index-status, searches via GET/POST, and generates Wiki index (201 -> 200 idempotent update).
    mockResolveAuth.mockResolvedValue({ userId: 'u_alice' });
    const statusRes = await app.request(`${CLOUD_DOC_INDEX_STATUS_API_PATH}?folderId=fld_kb`, {}, appEnv);
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({ totalDocs: 1, counts: { indexed: 1 } });

    const searchGet = await app.request(`${CLOUD_DOC_SEARCH_API_PATH}?q=${encodeURIComponent('回滚脚本')}&folderId=fld_kb`, {}, appEnv);
    expect(searchGet.status).toBe(200);
    expect(((await searchGet.json()) as { hits: Array<{ docId: string }> }).hits[0]!.docId).toBe('cdoc_kb_1');

    const wikiCreate = await app.request(buildCloudDocFolderWikiIndexPath('fld_kb'), { method: 'POST' }, appEnv);
    expect(wikiCreate.status).toBe(201);
    const createdWiki = await wikiCreate.json() as { action: string; doc: { id: string; name: string; docVersion: number }; docCount: number };
    expect(createdWiki.action).toBe('created');
    expect(createdWiki.doc.name).toBe(CLOUD_DOC_DEFAULT_WIKI_NAME);
    expect(createdWiki.docCount).toBe(1);
    const wikiBytes1 = await env.storage.read(env.docs.get(createdWiki.doc.id)!.storage_key);
    const wikiMd1 = wikiBytes1.toString('utf8');
    expect(wikiMd1).toContain(formatCloudDocCitation('上线清单.md', 'cdoc_kb_1'));
    expect(wikiMd1).toContain('发布前检查');
    expect(wikiMd1).toContain('生产发布前检查清单');

    // Re-running wiki-index updates in place (bumps docVersion, excludes itself from docCount).
    const wikiUpdate = await generateFolderWikiIndex(env.db, env.storage, { userId: 'u_alice', folderId: 'fld_kb' });
    expect(wikiUpdate.ok).toBe(true);
    if (wikiUpdate.ok) {
      expect(wikiUpdate.action).toBe('updated');
      expect(wikiUpdate.doc.id).toBe(createdWiki.doc.id);
      expect(wikiUpdate.doc.docVersion).toBe(2);
      expect(wikiUpdate.docCount).toBe(1);
    }

    // Shared-session daemon token with failing audience resolver fails closed (never leaks Alice private docs).
    mockResolveAuth.mockResolvedValue({ userId: 'u_alice', serverId: 'srv-1' });
    mockListAudience.mockResolvedValue({ ownerUserId: null, collaboratorUserIds: ['u_bob'] });
    const fcRes = await app.request(
      CLOUD_DOC_SEARCH_API_PATH,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [CLOUD_DOCS_SESSION_NAME_HEADER]: 'deck_shared_brain',
        },
        body: JSON.stringify({ query: '回滚脚本' }),
      },
      appEnv,
    );
    expect(fcRes.status).toBe(200);
    expect(await fcRes.json()).toMatchObject({ hits: [], visibility: 'shared_common', audienceDigest: 'fail_closed' });

    // History-isolated actor bypasses shared intersection.
    const isoRes = await app.request(
      `${CLOUD_DOC_SEARCH_API_PATH}?q=${encodeURIComponent('回滚脚本')}`,
      { headers: { [CLOUD_DOCS_HISTORY_ISOLATED_HEADER]: '1' } },
      appEnv,
    );
    expect(((await isoRes.json()) as { hits: unknown[] }).hits.length).toBeGreaterThanOrEqual(1);

    // Non-existent folder returns 404; status helper matches.
    mockResolveAuth.mockResolvedValue({ userId: 'u_alice' });
    expect((await app.request(buildCloudDocFolderWikiIndexPath('fld_missing'), { method: 'POST' }, appEnv)).status).toBe(404);
    const status = await getCloudDocIndexStatus(env.db, { userId: 'u_alice', folderId: 'fld_kb' });
    expect(status.totalDocs).toBe(2); // original doc + generated wiki index doc
  });
});

describe('Round 2 P0 counterexample regressions', () => {
  beforeEach(() => {
    mockEmbeddingAvailable = true;
    mockGenerateEmbedding.mockReset();
    mockGenerateEmbedding.mockImplementation(async (text) => (
      mockEmbeddingAvailable ? makeNormalizedVector(text) : null
    ));
    mockResolveAuth.mockReset();
    mockListAudience.mockReset();
  });

  it('P0 #1: requires owner for single/folder reindex while keeping editor allowed for wiki-index, and enforces shared audience fail-closed', async () => {
    const env = createFakeEnv();
    env.folders.set('fld_team', {
      id: 'fld_team',
      user_id: 'u_alice',
      parent_id: null,
      name: '团队知识库',
      ai_index_mode: 'auto',
      ai_summary: '',
      created_at: 1000,
      updated_at: 1000,
    });
    const dAlice = env.addDoc({
      id: 'cdoc_team_alice',
      userId: 'u_alice',
      folderId: 'fld_team',
      name: '私有方案.md',
      content: '# 内部方案\n仅所有者可重建索引。',
    });
    const dBob = env.addDoc({
      id: 'cdoc_team_bob',
      userId: 'u_bob',
      folderId: 'fld_team',
      name: '协作草稿.md',
      content: '# 草稿\n协作者上传。',
    });
    env.shares.set('sh_team_editor', {
      id: 'sh_team_editor',
      target_kind: 'folder',
      target_id: 'fld_team',
      share_mode: 'user',
      target_user_id: 'u_bob',
      target_team_id: null,
      role: 'editor',
      allow_download: true,
      created_by: 'u_alice',
      created_at: 1000,
      updated_at: 1000,
      revoked_at: null,
    });

    const app = new Hono<{ Bindings: Env }>();
    app.route('/api', createCloudDocSearchRoutes(env.storage));
    const appEnv = { DB: env.db } as unknown as Env;

    // Non-owner editor gets 403 on single doc reindex & folder reindex.
    mockResolveAuth.mockResolvedValue({ userId: 'u_bob' });
    expect((await app.request(buildCloudDocReindexPath(dAlice.doc.id), { method: 'POST' }, appEnv)).status).toBe(403);
    expect((await app.request(buildCloudDocFolderReindexPath('fld_team'), { method: 'POST' }, appEnv)).status).toBe(403);

    // Non-owner editor is STILL allowed to generate folder wiki-index.
    const editorWiki = await app.request(buildCloudDocFolderWikiIndexPath('fld_team'), { method: 'POST' }, appEnv);
    expect(editorWiki.status).toBe(201);

    // Owner folder reindex skips non-owned doc inside the folder (dBob).
    mockResolveAuth.mockResolvedValue({ userId: 'u_alice' });
    const ownerFolderReindex = await app.request(buildCloudDocFolderReindexPath('fld_team'), { method: 'POST' }, appEnv);
    expect(ownerFolderReindex.status).toBe(200);
    const reindexBody = await ownerFolderReindex.json() as { results: Array<{ docId: string }> };
    expect(reindexBody.results.some((r) => r.docId === dAlice.doc.id)).toBe(true);
    expect(reindexBody.results.some((r) => r.docId === dBob.doc.id)).toBe(false);

    // Shared session with missing owner fails closed (403, no writes) on single reindex, folder reindex, and wiki-index.
    mockResolveAuth.mockResolvedValue({ userId: 'u_alice', serverId: 'srv-1' });
    mockListAudience.mockResolvedValue({ ownerUserId: null, collaboratorUserIds: ['u_bob'] });
    const hdrs = { [CLOUD_DOCS_SESSION_NAME_HEADER]: 'deck_shared_brain' };
    const docCountBefore = env.docs.size;

    const r1 = await app.request(buildCloudDocReindexPath(dAlice.doc.id), { method: 'POST', headers: hdrs }, appEnv);
    expect(r1.status).toBe(403);
    expect(await r1.json()).toEqual({ error: CLOUD_DOC_SEARCH_ERROR_CODES.SHARED_AUDIENCE_UNAVAILABLE });

    const r2 = await app.request(buildCloudDocFolderReindexPath('fld_team'), { method: 'POST', headers: hdrs }, appEnv);
    expect(r2.status).toBe(403);

    const r3 = await app.request(
      buildCloudDocFolderWikiIndexPath('fld_team'),
      { method: 'POST', headers: { ...hdrs, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'ShouldNotExist.md' }) },
      appEnv,
    );
    expect(r3.status).toBe(403);
    expect(env.docs.size).toBe(docCountBefore);

    // Shared session with valid audience only includes commonly visible docs (Carol lacks access to dAlice).
    mockListAudience.mockResolvedValue({ ownerUserId: 'u_alice', collaboratorUserIds: ['u_bob', 'u_carol'] });
    const singleHidden = await app.request(buildCloudDocReindexPath(dAlice.doc.id), { method: 'POST', headers: hdrs }, appEnv);
    expect(singleHidden.status).toBe(403);
    const batchHidden = await app.request(buildCloudDocFolderReindexPath('fld_team'), { method: 'POST', headers: hdrs }, appEnv);
    expect(batchHidden.status).toBe(200);
    expect(((await batchHidden.json()) as { results: unknown[] }).results).toEqual([]);
  });

  it('P0 #2: serializes concurrent first-time wiki-index creation, returns 409 on mid-generation edit, and preserves pinned blobs', async () => {
    const env = createFakeEnv();
    env.folders.set('fld_conc', {
      id: 'fld_conc',
      user_id: 'u_alice',
      parent_id: null,
      name: '并发目录',
      ai_index_mode: 'auto',
      ai_summary: '',
      created_at: 1000,
      updated_at: 1000,
    });
    env.addDoc({
      id: 'cdoc_conc_src',
      userId: 'u_alice',
      folderId: 'fld_conc',
      name: '笔记.md',
      content: '# 主题\n并发测试。',
    });

    // Two concurrent first-time wiki-index calls produce exactly ONE doc (one created, one updated).
    const [resA, resB] = await Promise.all([
      generateFolderWikiIndex(env.db, env.storage, { userId: 'u_alice', folderId: 'fld_conc' }),
      generateFolderWikiIndex(env.db, env.storage, { userId: 'u_alice', folderId: 'fld_conc' }),
    ]);
    expect(resA.ok && resB.ok).toBe(true);
    if (!resA.ok || !resB.ok) return;
    const wikiDocs = Array.from(env.docs.values()).filter((d) => d.name === CLOUD_DOC_DEFAULT_WIKI_NAME);
    expect(wikiDocs).toHaveLength(1);
    const actions = [resA.action, resB.action].sort();
    expect(actions).toEqual([CLOUD_DOC_WIKI_ACTIONS.CREATED, CLOUD_DOC_WIKI_ACTIONS.UPDATED]);

    // Pin previous storage key and simulate collaborative edit bumping save_seq during storage.write.
    const wikiDoc = wikiDocs[0]!;
    const pinnedOldKey = wikiDoc.storage_key;
    env.pinnedKeys.add(`${wikiDoc.id}:${pinnedOldKey}`);
    const origWrite = env.storage.write.bind(env.storage);
    let injectedConflict = false;
    const conflictStorage: CloudDocStorage = {
      ...env.storage,
      async write(key, bytes) {
        const res = await origWrite(key, bytes);
        if (!injectedConflict) {
          injectedConflict = true;
          wikiDoc.save_seq += 1;
        }
        return res;
      },
    };
    const conflictRes = await generateFolderWikiIndex(env.db, conflictStorage, { userId: 'u_alice', folderId: 'fld_conc' });
    expect(conflictRes).toEqual({ ok: false, status: 409, error: CLOUD_DOC_SEARCH_ERROR_CODES.VERSION_CONFLICT });
    expect(env.blobs.has(pinnedOldKey)).toBe(true);

    // Normal update keeps pinned old storage key untouched!
    const updatedRes = await generateFolderWikiIndex(env.db, env.storage, { userId: 'u_alice', folderId: 'fld_conc' });
    expect(updatedRes.ok).toBe(true);
    expect(env.blobs.has(pinnedOldKey)).toBe(true);
  });

  it('P0 #3: validates 120-char wiki names without stripping .md and refuses non-Markdown targets with 409', async () => {
    const base117 = 'a'.repeat(117);
    expect(normalizeWikiDocName(base117)).toEqual({ ok: true, name: `${base117}.md` });
    expect(normalizeWikiDocName(`${base117}.md`)).toEqual({ ok: true, name: `${base117}.md` });
    expect(normalizeWikiDocName('a'.repeat(118))).toEqual({ ok: false, error: CLOUD_DOC_SEARCH_ERROR_CODES.WIKI_NAME_TOO_LONG });
    expect(normalizeWikiDocName(`${'a'.repeat(118)}.md`)).toEqual({ ok: false, error: CLOUD_DOC_SEARCH_ERROR_CODES.WIKI_NAME_TOO_LONG });
    const txt120 = `${'a'.repeat(116)}.txt`;
    expect(normalizeWikiDocName(txt120)).toEqual({ ok: false, error: CLOUD_DOC_SEARCH_ERROR_CODES.WIKI_NAME_TOO_LONG });

    const env = createFakeEnv();
    env.folders.set('fld_names', {
      id: 'fld_names',
      user_id: 'u_alice',
      parent_id: null,
      name: '命名目录',
      ai_index_mode: 'auto',
      ai_summary: '',
      created_at: 1000,
      updated_at: 1000,
    });
    const txtDoc = env.addDoc({
      id: 'cdoc_txt120',
      userId: 'u_alice',
      folderId: 'fld_names',
      name: txt120,
      ext: '.txt',
      content: 'DO NOT OVERWRITE',
    });
    const nonMdSameName = env.addDoc({
      id: 'cdoc_weird_ext',
      userId: 'u_alice',
      folderId: 'fld_names',
      name: '报告.md',
      ext: '.txt',
      content: 'KEEP ME',
    });

    const tooLong = await generateFolderWikiIndex(env.db, env.storage, { userId: 'u_alice', folderId: 'fld_names', name: txt120 });
    expect(tooLong).toEqual({ ok: false, status: 400, error: CLOUD_DOC_SEARCH_ERROR_CODES.WIKI_NAME_TOO_LONG });
    expect((await env.storage.read(txtDoc.doc.storage_key)).toString('utf8')).toBe('DO NOT OVERWRITE');

    const conflictNonMd = await generateFolderWikiIndex(env.db, env.storage, { userId: 'u_alice', folderId: 'fld_names', name: '报告.md' });
    expect(conflictNonMd).toEqual({ ok: false, status: 409, error: CLOUD_DOC_SEARCH_ERROR_CODES.WIKI_TARGET_NOT_MARKDOWN });
    expect((await env.storage.read(nonMdSameName.doc.storage_key)).toString('utf8')).toBe('KEEP ME');
  });

  it('P0 #4: reports pending/0 chunks while V2 revision awaits indexing and wires all 3 missed disk-write paths', async () => {
    expect(resolveEffectiveCloudDocVectorState({
      content_sha256: 'sha_v2',
      vector_index_sha256: 'sha_v1',
      vector_index_status: CLOUD_DOC_VECTOR_INDEX_STATUSES.INDEXED,
      vector_indexed_chunks: 9,
    })).toEqual({ status: CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING, indexedChunks: 0 });

    const env = createFakeEnv();
    env.folders.set('fld_v2', {
      id: 'fld_v2',
      user_id: 'u_alice',
      parent_id: null,
      name: '版本目录',
      ai_index_mode: 'auto',
      ai_summary: '',
      created_at: 1000,
      updated_at: 1000,
    });
    const d1 = env.addDoc({ id: 'cdoc_v2', userId: 'u_alice', folderId: 'fld_v2', name: '文档.md', content: '# V1\n第一版。' });
    await indexCloudDocBytes(env.db, { docId: d1.doc.id, ext: '.md', contentSha256: d1.doc.content_sha256, bytes: d1.bytes });
    // Simulate V2 write updating content_sha256 while vector_index_sha256 is still V1.
    d1.doc.content_sha256 = sha256(Buffer.from('# V2\n第二版。', 'utf8'));

    const status = await getCloudDocIndexStatus(env.db, { userId: 'u_alice', folderId: 'fld_v2' });
    expect(status.totalChunks).toBe(0);
    expect(status.counts.pending).toBe(1);
    expect(status.counts.indexed).toBe(0);

    const wiki = await generateFolderWikiIndex(env.db, env.storage, { userId: 'u_alice', folderId: 'fld_v2' });
    expect(wiki.ok).toBe(true);
    if (wiki.ok) {
      const md = (await env.storage.read(env.docs.get(wiki.doc.id)!.storage_key)).toString('utf8');
      expect(md).toContain('| 待索引 | 1 |');
      expect(md).toContain('| 已建向量索引 | 0 |');
    }

    // Verify the 3 previously missed disk-write paths invoke scheduleCloudDocVectorIndex.
    const wopiSrc = await readFile(resolve(import.meta.dirname, '../src/routes/wopi.ts'), 'utf8');
    const cloudDocsSrc = await readFile(resolve(import.meta.dirname, '../src/routes/cloud-docs.ts'), 'utf8');
    const digestSrc = await readFile(resolve(import.meta.dirname, '../src/work-reports/digest.ts'), 'utf8');
    expect(wopiSrc).toContain('scheduleCloudDocVectorIndex(');
    expect(digestSrc).toContain('scheduleCloudDocVectorIndex(');
    const extFlushIdx = cloudDocsSrc.indexOf('if (externalFlush)');
    expect(extFlushIdx).toBeGreaterThan(-1);
    const extFlushEnd = cloudDocsSrc.indexOf('return lockCloudDocCommit(claims.cloudDocId', extFlushIdx);
    expect(extFlushEnd).toBeGreaterThan(extFlushIdx);
    const extFlushSlice = cloudDocsSrc.slice(extFlushIdx, extFlushEnd);
    expect(extFlushSlice).toContain('scheduleCloudDocVectorIndex(');
  });

  it('P0 #5: offline backfill avoids lexical_only starvation and online recovery prioritizes Tier 0 over Tier 1', async () => {
    const env = createFakeEnv();
    const dA = env.addDoc({ id: 'cdoc_bf_a', userId: 'u_alice', name: 'A.md', content: '# Alpha\n关键词甲。', updatedAt: 100 });
    const dB = env.addDoc({ id: 'cdoc_bf_b', userId: 'u_alice', name: 'B.md', content: '# Beta\n关键词乙。', updatedAt: 200 });
    const dBroken = env.addDoc({ id: 'cdoc_bf_fail', userId: 'u_alice', name: 'Fail.md', content: '# Broken', updatedAt: 50 });
    dBroken.doc.vector_index_sha256 = dBroken.doc.content_sha256;
    dBroken.doc.vector_index_status = CLOUD_DOC_VECTOR_INDEX_STATUSES.FAILED;

    mockEmbeddingAvailable = false;
    const r1 = await backfillCloudDocVectorIndexes(env.db, env.storage, { limit: 1 });
    expect(r1).toMatchObject({ processed: 1, lexicalOnly: 1 });
    expect(dA.doc.vector_index_status).toBe(CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY);

    // Second offline run MUST advance to dB instead of starving on dA (or dBroken).
    const r2 = await backfillCloudDocVectorIndexes(env.db, env.storage, { limit: 1 });
    expect(r2).toMatchObject({ processed: 1, lexicalOnly: 1 });
    expect(dB.doc.vector_index_status).toBe(CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY);

    const bSearch = await searchCloudDocChunks(env.db, { userId: 'u_alice', query: '关键词乙' });
    expect(bSearch.hits[0]?.docId).toBe(dB.doc.id);

    // When embeddings recover, a newly added pending doc C (Tier 0) runs BEFORE lexical_only A (Tier 1).
    const dC = env.addDoc({ id: 'cdoc_bf_c', userId: 'u_alice', name: 'C.md', content: '# Gamma\n关键词丙。', updatedAt: 999 });
    mockEmbeddingAvailable = true;
    const online1 = await backfillCloudDocVectorIndexes(env.db, env.storage, { limit: 1 });
    expect(online1).toMatchObject({ processed: 1, indexed: 1 });
    expect(dC.doc.vector_index_status).toBe(CLOUD_DOC_VECTOR_INDEX_STATUSES.INDEXED);
    expect(dA.doc.vector_index_status).toBe(CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY);

    await backfillCloudDocVectorIndexes(env.db, env.storage, { limit: 2 });
    expect(dA.doc.vector_index_status).toBe(CLOUD_DOC_VECTOR_INDEX_STATUSES.INDEXED);
    expect(dB.doc.vector_index_status).toBe(CLOUD_DOC_VECTOR_INDEX_STATUSES.INDEXED);
    expect(dBroken.doc.vector_index_status).toBe(CLOUD_DOC_VECTOR_INDEX_STATUSES.FAILED);
  });

  it('P0 #6: SQL ranks exact phrase before LIMIT and excerpt matchedTerms strictly reflect returned window', async () => {
    const env = createFakeEnv();
    for (let i = 0; i < 45; i++) {
      const d = env.addDoc({
        id: `cdoc_dist_${String(i).padStart(2, '0')}`,
        userId: 'u_alice',
        name: `干扰_${i}.md`,
        content: `常规合同说明与通用条款第 ${i} 号。`,
      });
      await indexCloudDocBytes(env.db, { docId: d.doc.id, ext: '.md', contentSha256: d.doc.content_sha256, bytes: d.bytes });
    }
    const target = env.addDoc({
      id: 'cdoc_zz_exact',
      userId: 'u_alice',
      name: '精确目标.md',
      content: `${'无关背景文字。'.repeat(20)}此处规定合同违约金上限为百分之二十。${'尾部备注内容。'.repeat(20)}`,
    });
    await indexCloudDocBytes(env.db, { docId: target.doc.id, ext: '.md', contentSha256: target.doc.content_sha256, bytes: target.bytes });

    mockEmbeddingAvailable = false;
    const res = await searchCloudDocChunks(env.db, {
      userId: 'u_alice',
      query: '合同违约金上限',
      limit: 5,
    });
    expect(res.effectiveMode).toBe('lexical_fallback');
    expect(res.hits[0]?.docId).toBe(target.doc.id);
    expect(res.hits[0]?.excerpt).toContain('合同违约金上限');
    for (const term of res.hits[0]!.matchedTerms) {
      expect(res.hits[0]!.excerpt.toLowerCase()).toContain(term.toLowerCase());
    }

    // Direct excerpt test: short distracting token far before exact phrase must not anchor or leak into matchedTerms.
    const longText = `短词先出现${'甲'.repeat(160)}这里才是完整的目标精确短语命中${'乙'.repeat(80)}`;
    const ex = buildHighlightedExcerpt(longText, ['短词', '目标精确短语'], 50, '目标精确短语');
    expect(ex.excerpt).toContain('目标精确短语');
    expect(ex.matchedTerms).toContain('目标精确短语');
    expect(ex.matchedTerms).not.toContain('短词');
  });

  it('P0 #7: preserves real sparse XLSX row numbers from XML <row r="..."> through extraction and chunking', async () => {
    const workbookXml = [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
      '<sheets><sheet name="预算" sheetId="1" r:id="rId1"/></sheets>',
      '</workbook>',
    ].join('');
    const relsXml = [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>',
      '</Relationships>',
    ].join('');
    const longNote = '预算明细备注'.repeat(130);
    const sheetXml = [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
      '<sheetData>',
      '<row r="1"><c r="A1" t="inlineStr"><is><t>部门</t></is></c><c r="B1" t="inlineStr"><is><t>金额</t></is></c></row>',
      `<row r="100"><c r="A100" t="inlineStr"><is><t>研发部-${longNote}</t></is></c><c r="B100"><v>880000</v></c></row>`,
      '<row r="200"><c r="A200" t="inlineStr"><is><t>市场部</t></is></c><c r="B200"><v>420000</v></c></row>',
      '</sheetData>',
      '</worksheet>',
    ].join('');
    const xlsxBytes = await buildZipArchive([
      { name: 'xl/workbook.xml', content: workbookXml },
      { name: 'xl/_rels/workbook.xml.rels', content: relsXml },
      { name: 'xl/worksheets/sheet1.xml', content: sheetXml },
    ]);

    const extracted = await extractCloudDocContent('.xlsx', xlsxBytes, 50_000);
    expect(extracted.sheets?.[0]?.rowNumbers).toEqual([1, 100, 200]);
    const chunked = chunkCloudDocContent('.xlsx', extracted);
    expect(chunked.chunks.length).toBeGreaterThanOrEqual(3);
    expect(chunked.chunks[0]!.locationLabel).toBe('Sheet:预算 R1');
    // Repeated header on subsequent chunks must NOT reset row labels back to R1 or R2.
    expect(chunked.chunks[1]!.locationLabel).toBe('Sheet:预算 R100');
    expect(chunked.chunks[1]!.text).toContain('部门\t金额');
    expect(chunked.chunks[chunked.chunks.length - 1]!.locationLabel).toBe('Sheet:预算 R200');
    expect(chunked.chunks[chunked.chunks.length - 1]!.text).toContain('部门\t金额');
  });
});

describe('Round 3 P0 counterexample regressions', () => {
  beforeEach(() => {
    mockEmbeddingAvailable = true;
    mockGenerateEmbedding.mockReset();
    mockGenerateEmbedding.mockImplementation(async (text) => (
      mockEmbeddingAvailable ? makeNormalizedVector(text) : null
    ));
    mockResolveAuth.mockReset();
    mockListAudience.mockReset();
  });

  it('root Wiki via daemon request includes subdirectory docs (owner-only & shared common-visible vs private)', async () => {
    const env = createFakeEnv();
    env.folders.set('fld_sub_shared', {
      id: 'fld_sub_shared',
      user_id: 'u_alice',
      parent_id: null,
      name: '共享子目录',
      ai_index_mode: 'auto',
      ai_summary: '',
      created_at: 1000,
      updated_at: 1000,
    });
    env.folders.set('fld_sub_priv', {
      id: 'fld_sub_priv',
      user_id: 'u_alice',
      parent_id: null,
      name: '私有子目录',
      ai_index_mode: 'auto',
      ai_summary: '',
      created_at: 1000,
      updated_at: 1000,
    });
    const dShared = env.addDoc({
      id: 'cdoc_root_sub_shared',
      userId: 'u_alice',
      folderId: 'fld_sub_shared',
      name: '共同可见文档.md',
      content: '# 共享内容\n团队可查阅。',
    });
    const dPriv = env.addDoc({
      id: 'cdoc_root_sub_priv',
      userId: 'u_alice',
      folderId: 'fld_sub_priv',
      name: '仅所有者私有.md',
      content: '# 机密\n不应出现在共享根Wiki。',
    });
    env.shares.set('sh_sub_bob', {
      id: 'sh_sub_bob',
      target_kind: 'doc',
      target_id: dShared.doc.id,
      share_mode: 'user',
      target_user_id: 'u_bob',
      target_team_id: null,
      role: 'viewer',
      allow_download: true,
      created_by: 'u_alice',
      created_at: 1000,
      updated_at: 1000,
      revoked_at: null,
    });

    const app = new Hono<{ Bindings: Env }>();
    app.route('/api', createCloudDocSearchRoutes(env.storage));
    const appEnv = { DB: env.db } as unknown as Env;

    // 1. Daemon request with empty collaborators (owner-only sharedAudience) MUST include BOTH subdirectory docs.
    mockResolveAuth.mockResolvedValue({ userId: 'u_alice', serverId: 'srv-1' });
    mockListAudience.mockResolvedValue({ ownerUserId: 'u_alice', collaboratorUserIds: [] });
    const ownerRes = await app.request(
      buildCloudDocFolderWikiIndexPath(CLOUD_DOC_ROOT_FOLDER_KEY),
      { method: 'POST', headers: { [CLOUD_DOCS_SESSION_NAME_HEADER]: 'deck_owner_brain' } },
      appEnv,
    );
    expect(ownerRes.status).toBe(201);
    const ownerBody = await ownerRes.json() as { doc: { id: string }; folderCount: number; docCount: number };
    expect(ownerBody.folderCount).toBe(2);
    expect(ownerBody.docCount).toBe(2);
    const ownerMd = (await env.storage.read(env.docs.get(ownerBody.doc.id)!.storage_key)).toString('utf8');
    expect(ownerMd).toContain(formatCloudDocCitation('共同可见文档.md', dShared.doc.id));
    expect(ownerMd).toContain(formatCloudDocCitation('仅所有者私有.md', dPriv.doc.id));
    expect(ownerMd).toContain('| 文档总数 | 2 |');

    // 2. Daemon request with collaborator Bob:
    //    - Refuses (403) to overwrite Alice's unshared private root Wiki doc.
    mockListAudience.mockResolvedValue({ ownerUserId: 'u_alice', collaboratorUserIds: ['u_bob'] });
    const deniedOverwrite = await app.request(
      buildCloudDocFolderWikiIndexPath(CLOUD_DOC_ROOT_FOLDER_KEY),
      { method: 'POST', headers: { [CLOUD_DOCS_SESSION_NAME_HEADER]: 'deck_shared_brain' } },
      appEnv,
    );
    expect(deniedOverwrite.status).toBe(403);

    //    - Creating a dedicated shared root Wiki MUST include only commonly visible subdirectory doc (body + stats).
    const sharedRes = await app.request(
      buildCloudDocFolderWikiIndexPath(CLOUD_DOC_ROOT_FOLDER_KEY),
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [CLOUD_DOCS_SESSION_NAME_HEADER]: 'deck_shared_brain',
        },
        body: JSON.stringify({ name: '共享根索引.md' }),
      },
      appEnv,
    );
    expect(sharedRes.status).toBe(201);
    const sharedBody = await sharedRes.json() as { doc: { id: string }; docCount: number };
    expect(sharedBody.doc.id).not.toBe(ownerBody.doc.id);
    expect(sharedBody.docCount).toBe(1);
    const sharedMd = (await env.storage.read(env.docs.get(sharedBody.doc.id)!.storage_key)).toString('utf8');
    expect(sharedMd).toContain(formatCloudDocCitation('共同可见文档.md', dShared.doc.id));
    expect(sharedMd).not.toContain(dPriv.doc.id);
    expect(sharedMd).not.toContain('仅所有者私有.md');
    expect(sharedMd).toContain('| 文档总数 | 1 |');
  });

  it('deduplicates concurrent first-time Wiki creation across two independent module instances via pg_advisory_xact_lock', async () => {
    const env = createFakeEnv();
    env.addDoc({
      id: 'cdoc_cross_pod_src',
      userId: 'u_alice',
      name: '规范.md',
      content: '# 跨进程\n只允许生成一篇根Wiki。',
    });

    // Capture a second independent wiki-index module instance (fresh in-process lockCloudDocCommit Map).
    const firstGen = generateFolderWikiIndex;
    vi.resetModules();
    const secondMod = await import('../src/cloud-docs/wiki-index.js');
    const secondGen = secondMod.generateFolderWikiIndex;

    const origWrite = env.storage.write.bind(env.storage);
    let writeArrivals = 0;
    let releaseWrites: () => void = () => {};
    const bothWrote = new Promise<void>((res) => {
      releaseWrites = res;
    });
    const barrierStorage: CloudDocStorage = {
      ...env.storage,
      async write(key, bytes) {
        const res = await origWrite(key, bytes);
        writeArrivals += 1;
        if (writeArrivals === 2) {
          releaseWrites();
        } else {
          await bothWrote;
        }
        return res;
      },
    };

    const [res1, res2] = await Promise.all([
      firstGen(env.db, barrierStorage, { userId: 'u_alice', folderId: null }),
      secondGen(env.db, barrierStorage, { userId: 'u_alice', folderId: null }),
    ]);

    expect(res1.ok && res2.ok).toBe(true);
    if (!res1.ok || !res2.ok) return;
    expect(res1.doc.id).toBe(res2.doc.id);
    expect([res1.action, res2.action].sort()).toEqual([
      CLOUD_DOC_WIKI_ACTIONS.CREATED,
      CLOUD_DOC_WIKI_ACTIONS.UPDATED,
    ]);
    const wikiDocs = Array.from(env.docs.values()).filter((d) => d.name === CLOUD_DOC_DEFAULT_WIKI_NAME);
    expect(wikiDocs).toHaveLength(1);
    expect(env.advisoryLockCalls).toHaveLength(2);
    expect(env.advisoryLockCalls[0]).toBe(env.advisoryLockCalls[1]);
    expect(env.blobs.size).toBe(2); // source doc blob + single winning wiki blob (loser temp blob cleaned)
  });

  it('exposes canonical reindex outcome statuses, effective search modes, and empty index counts helper', () => {
    expect(CLOUD_DOC_EFFECTIVE_SEARCH_MODES.HYBRID).toBe('hybrid');
    expect(CLOUD_DOC_EFFECTIVE_SEARCH_MODES.VECTOR).toBe('vector');
    expect(CLOUD_DOC_EFFECTIVE_SEARCH_MODES.LEXICAL).toBe('lexical');
    expect(CLOUD_DOC_EFFECTIVE_SEARCH_MODES.LEXICAL_FALLBACK).toBe('lexical_fallback');
    expect(CLOUD_DOC_REINDEX_OUTCOME_STATUSES.SKIPPED_CURRENT).toBe('skipped_current');
    expect(CLOUD_DOC_REINDEX_OUTCOME_STATUSES.SKIPPED_STALE).toBe('skipped_stale');
    expect(CLOUD_DOC_REINDEX_OUTCOME_STATUSES.NOT_FOUND).toBe('not_found');
    expect(createEmptyCloudDocVectorIndexCounts()).toEqual({
      [CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING]: 0,
      [CLOUD_DOC_VECTOR_INDEX_STATUSES.INDEXED]: 0,
      [CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY]: 0,
      [CLOUD_DOC_VECTOR_INDEX_STATUSES.UNSUPPORTED]: 0,
      [CLOUD_DOC_VECTOR_INDEX_STATUSES.EMPTY]: 0,
      [CLOUD_DOC_VECTOR_INDEX_STATUSES.FAILED]: 0,
    });
  });

  it('preserves committed Wiki blobs on ambiguous COMMIT errors (create & update) and cleans staged blobs on definitely-uncommitted errors', async () => {
    const env = createFakeEnv();
    env.addDoc({
      id: 'cdoc_ack_src',
      userId: 'u_alice',
      name: '回执测试.md',
      content: '# 主题\n提交回执丢失保护。',
    });

    const origTx = env.db.transaction;
    // 1. Ambiguous ECONNRESET after INSERT committed -> MUST keep blob readable!
    (env.db as unknown as { transaction: typeof origTx }).transaction = vi.fn(async (fn) => {
      const res = await origTx(fn) as { kind?: string };
      if (res?.kind === 'created') {
        const err = new Error('read ECONNRESET') as Error & { code?: string };
        err.code = 'ECONNRESET';
        throw err;
      }
      return res;
    });
    const lostCreateAck = await generateFolderWikiIndex(env.db, env.storage, { userId: 'u_alice', folderId: null });
    expect(lostCreateAck).toMatchObject({ ok: false, status: 500 });
    const createdWikis = Array.from(env.docs.values()).filter((d) => d.name === CLOUD_DOC_DEFAULT_WIKI_NAME);
    expect(createdWikis).toHaveLength(1);
    const createdWiki = createdWikis[0]!;
    expect(env.blobs.has(createdWiki.storage_key)).toBe(true);
    expect((await env.storage.read(createdWiki.storage_key)).toString('utf8')).toContain('回执测试.md');

    // 2. Ambiguous ECONNRESET after UPDATE committed -> MUST return 500 (not unhandled) and keep new blob readable!
    (env.db as unknown as { transaction: typeof origTx }).transaction = vi.fn(async (fn) => {
      const res = await origTx(fn) as { status?: string };
      if (res?.status === 'committed') {
        const err = new Error('read ECONNRESET') as Error & { code?: string };
        err.code = 'ECONNRESET';
        throw err;
      }
      return res;
    });
    const lostUpdateAck = await generateFolderWikiIndex(env.db, env.storage, { userId: 'u_alice', folderId: null });
    expect(lostUpdateAck).toMatchObject({ ok: false, status: 500, error: CLOUD_DOC_SEARCH_ERROR_CODES.WIKI_INDEX_COMMIT_FAILED });
    expect(env.blobs.has(createdWiki.storage_key)).toBe(true);
    expect((await env.storage.read(createdWiki.storage_key)).toString('utf8')).toContain('回执测试.md');

    // 3. Definitely-uncommitted PG error (23505) on create -> MUST delete unreferenced staged blob!
    const blobsBeforeFail = env.blobs.size;
    (env.db as unknown as { transaction: typeof origTx }).transaction = vi.fn(async () => {
      const err = new Error('duplicate key value violates unique constraint') as Error & { code?: string };
      err.code = '23505';
      throw err;
    });
    const preCommitFail = await generateFolderWikiIndex(env.db, env.storage, {
      userId: 'u_alice',
      folderId: null,
      name: '未提交索引.md',
    });
    expect(preCommitFail).toMatchObject({ ok: false, status: 500 });
    expect(Array.from(env.docs.values()).some((d) => d.name === '未提交索引.md')).toBe(false);
    expect(env.blobs.size).toBe(blobsBeforeFail);

    (env.db as unknown as { transaction: typeof origTx }).transaction = origTx;
  });
});
