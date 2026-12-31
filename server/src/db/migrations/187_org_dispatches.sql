-- imcodes:no-transaction
-- 187_org_dispatches.sql
-- Minimal durable ledger for cross-department dispatch attribution.
-- Enforces strictly 3 durable statuses (dispatched | completed | cancelled)
-- and cross-machine collision-free uniqueness on (user_id, dispatch_id, target_unit_id).

CREATE TABLE IF NOT EXISTS org_dispatches (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  dispatch_id TEXT NOT NULL,
  from_unit_id TEXT,
  from_server_id TEXT,
  from_session_key TEXT,
  target_unit_id TEXT NOT NULL,
  target_server_id TEXT,
  target_session_key TEXT,
  title TEXT NOT NULL,
  summary TEXT,
  result_summary TEXT,
  task_id TEXT,
  status TEXT NOT NULL DEFAULT 'dispatched'
    CHECK (status IN ('dispatched', 'completed', 'cancelled')),
  needs_decision BOOLEAN NOT NULL DEFAULT FALSE,
  delivered_at BIGINT,
  completed_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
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
         'idx_org_dispatches_unique_key',
         'idx_org_dispatches_user_updated',
         'idx_org_dispatches_target_unit_status'
       )
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_org_dispatches_unique_key
  ON org_dispatches (user_id, dispatch_id, target_unit_id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_org_dispatches_user_updated
  ON org_dispatches (user_id, updated_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_org_dispatches_target_unit_status
  ON org_dispatches (user_id, target_unit_id, status);
