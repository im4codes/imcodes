-- imcodes:no-transaction
-- 180_ask_question_resolutions.sql
-- Durable cross-pod / post-restart persistence for resolved interactive ask.question cards.

CREATE TABLE IF NOT EXISTS ask_question_resolutions (
  server_id               TEXT NOT NULL,
  session_name            TEXT NOT NULL,
  track_key               TEXT NOT NULL,
  tool_use_id             TEXT,
  event_id                TEXT,
  question_event_id_hash  TEXT,
  answer                  TEXT,
  disposition             TEXT NOT NULL CHECK (disposition IN ('answered', 'dismissed')),
  is_private              BOOLEAN NOT NULL DEFAULT FALSE,
  resolved_at             BIGINT NOT NULL,
  updated_at              BIGINT NOT NULL,
  PRIMARY KEY (server_id, session_name, track_key)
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
       AND c.relname IN ('idx_ask_question_resolutions_server_resolved_at')
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ask_question_resolutions_server_resolved_at
  ON ask_question_resolutions (server_id, resolved_at DESC);
