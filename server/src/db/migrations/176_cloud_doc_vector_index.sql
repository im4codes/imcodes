-- imcodes:no-transaction
-- 176_cloud_doc_vector_index.sql
-- Cloud Docs structured body chunks, 384-dim pgvector column, and incremental
-- index tracking columns on cloud_docs.
--
-- IMPORTANT: Deliberately NO global HNSW index (see 158_memory_index_cleanup.sql).
-- Search always filters candidate doc_id = ANY($1::text[]) after ACL resolution,
-- so narrow composite B-Tree indexes provide exact, low-memory vector sorting.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS cloud_doc_chunks (
  id              TEXT PRIMARY KEY,
  doc_id          TEXT NOT NULL REFERENCES cloud_docs(id) ON DELETE CASCADE,
  content_sha256  TEXT NOT NULL,
  chunk_index     INTEGER NOT NULL,
  heading_path    TEXT NOT NULL DEFAULT '',
  location_label  TEXT NOT NULL DEFAULT '',
  chunk_text      TEXT NOT NULL,
  char_start      INTEGER NOT NULL DEFAULT 0,
  char_end        INTEGER NOT NULL DEFAULT 0,
  embedding_model TEXT,
  embedding       vector(384),
  updated_at      BIGINT NOT NULL,
  UNIQUE (doc_id, chunk_index)
);

ALTER TABLE cloud_docs
  ADD COLUMN IF NOT EXISTS vector_index_sha256 TEXT,
  ADD COLUMN IF NOT EXISTS vector_index_status TEXT NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS vector_index_error TEXT,
  ADD COLUMN IF NOT EXISTS vector_indexed_chunks INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS vector_indexed_at BIGINT;

-- Recover cleanly from any interrupted INVALID concurrent index build before retrying.
DO $$
DECLARE
  idx RECORD;
BEGIN
  FOR idx IN
    SELECT n.nspname, c.relname
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = current_schema()
       AND c.relname IN (
         'idx_cloud_doc_chunks_doc_sha',
         'idx_cloud_doc_chunks_doc_idx',
         'idx_cloud_docs_vector_backfill'
       )
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cloud_doc_chunks_doc_sha
  ON cloud_doc_chunks (doc_id, content_sha256);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cloud_doc_chunks_doc_idx
  ON cloud_doc_chunks (doc_id, chunk_index);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cloud_docs_vector_backfill
  ON cloud_docs (updated_at ASC, id ASC)
  WHERE vector_index_sha256 IS DISTINCT FROM content_sha256
     OR vector_index_status IN ('pending', 'lexical_only');
