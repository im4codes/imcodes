-- 126_shared_context_retirement.sql
-- Shared context retirement lifecycle columns and tombstone indexes.
-- imcodes:no-transaction

ALTER TABLE shared_context_projections
  ADD COLUMN IF NOT EXISTS superseded_by_id TEXT,
  ADD COLUMN IF NOT EXISTS retired_by_user_id TEXT,
  ADD COLUMN IF NOT EXISTS retire_reason TEXT,
  ADD COLUMN IF NOT EXISTS retired_at BIGINT;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_shared_context_projections_superseded
  ON shared_context_projections (superseded_by_id)
  WHERE superseded_by_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_shared_context_projections_retired
  ON shared_context_projections (status, retired_at)
  WHERE status IN ('archived', 'deleted', 'superseded');
