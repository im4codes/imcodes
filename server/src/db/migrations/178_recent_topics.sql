-- imcodes:no-transaction
-- 178_recent_topics.sql
-- AI-maintained Recent Topics table with start/end timeline message anchors
-- for sidebar overview and one-click jump-and-mount navigation.

CREATE TABLE IF NOT EXISTS recent_topics (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  server_id      TEXT REFERENCES servers(id) ON DELETE SET NULL,
  server_name    TEXT,
  session_name   TEXT,
  project_name   TEXT,
  project_dir    TEXT,
  topic_key      TEXT CHECK (topic_key IS NULL OR char_length(topic_key) BETWEEN 1 AND 128),
  title          TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  summary        TEXT NOT NULL DEFAULT '' CHECK (char_length(summary) <= 600),
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'done', 'blocked')),
  start_event_id TEXT,
  start_event_ts BIGINT,
  end_event_id   TEXT,
  end_event_ts   BIGINT,
  turn_count     INTEGER NOT NULL DEFAULT 1 CHECK (turn_count >= 1),
  pinned         BOOLEAN NOT NULL DEFAULT FALSE,
  archived       BOOLEAN NOT NULL DEFAULT FALSE,
  created_at     BIGINT NOT NULL,
  updated_at     BIGINT NOT NULL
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
         'idx_recent_topics_user_order',
         'idx_recent_topics_user_server_session',
         'idx_recent_topics_user_scope_key'
       )
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_recent_topics_user_order
  ON recent_topics (user_id, archived, pinned DESC, updated_at DESC, id DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_recent_topics_user_server_session
  ON recent_topics (user_id, server_id, session_name, updated_at DESC);

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_recent_topics_user_scope_key
  ON recent_topics (user_id, server_id, session_name, topic_key)
  WHERE topic_key IS NOT NULL;
