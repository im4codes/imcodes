-- imcodes:no-transaction
-- 186_advisory_council.sql
-- Additive schema extensions for Advisory Council (review metadata, timeout auto-close,
-- deterministic council outcome, and persisted main-session council configuration).
-- Idempotent and rolling-safe for older server/daemon versions.

ALTER TABLE quick_collab_votes
  ADD COLUMN IF NOT EXISTS review_kind TEXT NOT NULL DEFAULT 'general';

ALTER TABLE quick_collab_votes
  ADD COLUMN IF NOT EXISTS decision_summary TEXT;

ALTER TABLE quick_collab_votes
  ADD COLUMN IF NOT EXISTS objective_anchor TEXT;

ALTER TABLE quick_collab_votes
  ADD COLUMN IF NOT EXISTS timeout_at BIGINT;

ALTER TABLE quick_collab_votes
  ADD COLUMN IF NOT EXISTS council_outcome TEXT;

ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS advisory_council_json TEXT;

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
       AND c.relname IN ('idx_quick_collab_votes_open_timeout')
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_quick_collab_votes_open_timeout
  ON quick_collab_votes (timeout_at)
  WHERE status = 'open' AND timeout_at IS NOT NULL;
