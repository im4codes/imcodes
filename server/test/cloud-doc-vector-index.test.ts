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
  CLOUD_DOC_DEFAULT_WIKI_NAME,
  CLOUD_DOC_INDEX_STATUS_API_PATH,
  CLOUD_DOC_MAX_CHUNKS_PER_DOC,
  CLOUD_DOC_SEARCH_API_PATH,
  CLOUD_DOC_VECTOR_INDEX_STATUSES,
  buildCloudDocFolderReindexPath,
  buildCloudDocFolderWikiIndexPath,
  buildCloudDocReindexPath,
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
  scheduleCloudDocVectorIndex,
  searchCloudDocChunks,
  tokenizeCloudDocQuery,
  waitForPendingCloudDocVectorIndexesForTests,
} = await import('../src/cloud-docs/vector-index.js');
const { generateFolderWikiIndex } = await import('../src/cloud-docs/wiki-index.js');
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
    if (s.includes('FROM cloud_docs WHERE id = $1 FOR UPDATE')) {
      const d = docs.get(String(params[0]));
      return d ? [{ content_sha256: d.content_sha256 }] : [];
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
    // Backfill query
    if (s.includes('FROM cloud_docs WHERE vector_index_sha256 IS DISTINCT FROM content_sha256')) {
      const limit = Number(params[0] ?? 20);
      return Array.from(docs.values())
        .filter((d) => d.vector_index_sha256 !== d.content_sha256 || d.vector_index_status === 'pending' || d.vector_index_status === 'lexical_only')
        .sort((a, b) => a.updated_at - b.updated_at || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map((d) => ({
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
    // Lexical search query
    if (s.includes('FROM cloud_doc_chunks c JOIN cloud_docs d ON d.id = c.doc_id') && s.includes('ILIKE')) {
      const allowedIds = new Set((params[0] as string[]) ?? []);
      const limit = Number(params[params.length - 1] ?? 40);
      const patterns = params.slice(1, params.length - 1).map(String);
      return Array.from(chunks.values())
        .filter((c) => {
          const d = docs.get(c.doc_id);
          if (!d || !allowedIds.has(c.doc_id) || c.content_sha256 !== d.content_sha256) return false;
          return patterns.some((p) => matchIlike(c.chunk_text, p) || matchIlike(c.heading_path, p));
        })
        .slice(0, limit)
        .map((c) => ({
          doc_id: c.doc_id,
          chunk_index: c.chunk_index,
          heading_path: c.heading_path,
          location_label: c.location_label,
          chunk_text: c.chunk_text,
        }));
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
    transaction: vi.fn(async (fn: (tx: Database) => Promise<unknown>) => fn(db as unknown as Database)),
  } as unknown as Database;

  return { db, storage, folders, docs, chunks, shares, blobs, addDoc, deleteDocCascade };
}

describe('migration 176 lint', () => {
  it('passes zero-downtime migration lint and forbids global HNSW index', async () => {
    const path = resolve(import.meta.dirname, '../src/db/migrations/176_cloud_doc_vector_index.sql');
    const sql = await readFile(path, 'utf8');
    const result = lintMigrationSql('176_cloud_doc_vector_index.sql', sql);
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
