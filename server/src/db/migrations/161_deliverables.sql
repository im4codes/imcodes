-- imcodes:no-transaction
-- 161_deliverables.sql
-- User-owned deliverables index (single file/doc/URL or grouped 1..50 items)
-- with optional message coordinate links for jump-back navigation.

CREATE TABLE IF NOT EXISTS deliverables (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  server_id       TEXT REFERENCES servers(id) ON DELETE SET NULL,
  server_name     TEXT,
  session_name    TEXT,
  project_name    TEXT,
  project_dir     TEXT,
  source_event_id TEXT,
  source_event_ts BIGINT,
  title           TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  summary         TEXT NOT NULL DEFAULT '' CHECK (char_length(summary) <= 2000),
  tags_json       TEXT NOT NULL DEFAULT '[]',
  dedup_key       TEXT CHECK (dedup_key IS NULL OR char_length(dedup_key) BETWEEN 1 AND 255),
  source          TEXT NOT NULL DEFAULT 'mcp' CHECK (source IN ('mcp', 'manual')),
  pinned          BOOLEAN NOT NULL DEFAULT FALSE,
  pinned_at       BIGINT,
  created_at      BIGINT NOT NULL,
  updated_at      BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS deliverable_items (
  id             TEXT PRIMARY KEY,
  deliverable_id TEXT NOT NULL REFERENCES deliverables(id) ON DELETE CASCADE,
  sort_order     INTEGER NOT NULL DEFAULT 0,
  kind           TEXT NOT NULL CHECK (kind IN ('local_file', 'local_dir', 'cloud_doc', 'url')),
  name           TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 255),
  note           TEXT NOT NULL DEFAULT '' CHECK (char_length(note) <= 300),
  server_id      TEXT REFERENCES servers(id) ON DELETE SET NULL,
  server_name    TEXT,
  target_path    TEXT,
  cloud_doc_id   TEXT,
  target_url     TEXT,
  media_category TEXT NOT NULL DEFAULT 'other',
  mime_type      TEXT,
  size_bytes     BIGINT,
  created_at     BIGINT NOT NULL
);

-- Drop ONLY an INVALID interrupted concurrent build so retries recover cleanly.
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
         'idx_deliverables_user_order',
         'idx_deliverables_user_dedup',
         'idx_deliverables_user_server_session',
         'idx_deliverable_items_deliverable',
         'idx_deliverable_items_category'
       )
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_deliverables_user_order
  ON deliverables (user_id, pinned DESC, pinned_at DESC NULLS LAST, updated_at DESC, id DESC);

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_deliverables_user_dedup
  ON deliverables (user_id, dedup_key)
  WHERE dedup_key IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_deliverables_user_server_session
  ON deliverables (user_id, server_id, session_name, updated_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_deliverable_items_deliverable
  ON deliverable_items (deliverable_id, sort_order ASC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_deliverable_items_category
  ON deliverable_items (media_category, deliverable_id);

-- Safe JSON array tag ILIKE matcher that tolerates legacy malformed/NUL-escaped rows
-- without aborting search queries on jsonb cast errors.
CREATE OR REPLACE FUNCTION deliverable_tags_match_ilike(tags_json TEXT, pattern TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  parsed JSONB;
BEGIN
  IF tags_json IS NULL OR tags_json = '' OR tags_json = '[]' THEN
    RETURN FALSE;
  END IF;
  BEGIN
    parsed := tags_json::jsonb;
  EXCEPTION WHEN OTHERS THEN
    RETURN FALSE;
  END;
  IF jsonb_typeof(parsed) <> 'array' THEN
    RETURN FALSE;
  END IF;
  RETURN EXISTS (
    SELECT 1
    FROM jsonb_array_elements(parsed) AS elem
    WHERE jsonb_typeof(elem) = 'string'
      AND (elem #>> '{}') ILIKE pattern ESCAPE '\'
  );
END;
$$;
