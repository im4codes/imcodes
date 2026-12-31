-- imcodes:no-transaction
-- 182_quick_collab_auto_same_project.sql
-- Persistent per-user dismissal memory for auto-added same-project main quick-collab agents.

CREATE TABLE IF NOT EXISTS quick_collab_agent_dismissals (
  user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_server_id     TEXT NOT NULL,
  host_session_key   TEXT NOT NULL,
  target_server_id   TEXT NOT NULL,
  target_session_key TEXT NOT NULL,
  dismissed_at       BIGINT NOT NULL,
  PRIMARY KEY (user_id, host_server_id, host_session_key, target_server_id, target_session_key)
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
       AND c.relname IN ('idx_quick_collab_agent_dismissals_host')
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_quick_collab_agent_dismissals_host
  ON quick_collab_agent_dismissals (user_id, host_server_id, host_session_key);
