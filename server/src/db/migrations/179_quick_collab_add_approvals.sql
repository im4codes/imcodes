-- imcodes:no-transaction
-- 179_quick_collab_add_approvals.sql
-- Persistent human-approval records for AI requests to add external sessions
-- (cross-project main sessions or foreign sub-sessions) to Quick-Collab rosters.

CREATE TABLE IF NOT EXISTS quick_collab_add_approvals (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_server_id      TEXT NOT NULL,
  host_server_name    TEXT,
  host_session_key    TEXT NOT NULL,
  host_label          TEXT,
  target_server_id    TEXT NOT NULL,
  target_server_name  TEXT,
  target_session_key  TEXT NOT NULL,
  target_kind         TEXT NOT NULL CHECK (target_kind IN ('main', 'sub')),
  target_project_name TEXT,
  target_label        TEXT,
  custom_alias        TEXT,
  reason              TEXT,
  status              TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  version             BIGINT NOT NULL DEFAULT 1,
  created_at          BIGINT NOT NULL,
  updated_at          BIGINT NOT NULL,
  expires_at          BIGINT NOT NULL,
  decided_at          BIGINT,
  decided_by          TEXT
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
         'idx_quick_collab_add_approvals_host_created',
         'idx_quick_collab_add_approvals_pending_expiry'
       )
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_quick_collab_add_approvals_host_created
  ON quick_collab_add_approvals (user_id, host_server_id, host_session_key, created_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_quick_collab_add_approvals_pending_expiry
  ON quick_collab_add_approvals (user_id, status, expires_at);
