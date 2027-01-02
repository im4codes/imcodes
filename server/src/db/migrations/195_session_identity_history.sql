-- imcodes:no-transaction
-- Reversible 15-version history log for user and project identity profiles.

CREATE TABLE IF NOT EXISTS session_identity_history (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  revision INTEGER NOT NULL,
  source TEXT NOT NULL,
  action TEXT NOT NULL,
  change_summary TEXT,
  is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
  created_at BIGINT NOT NULL
);

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_index i ON i.indexrelid = c.oid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relname = 'idx_session_identity_history_lookup'
       AND n.nspname = current_schema()
       AND NOT i.indisvalid
  ) THEN
    DROP INDEX CONCURRENTLY idx_session_identity_history_lookup;
  END IF;
END
$$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_session_identity_history_lookup
  ON session_identity_history (user_id, scope, scope_key, id DESC);
