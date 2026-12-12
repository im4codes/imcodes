-- imcodes:no-transaction
-- Persist immutable per-occurrence metadata separately from user-facing execution detail
-- and track WS-written unconfirmed dispatches separately from daemon-confirmed results.
ALTER TABLE cron_executions
  ADD COLUMN IF NOT EXISTS receipt_state TEXT,
  ADD COLUMN IF NOT EXISTS occurrence_meta TEXT;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cron_executions_receipt_lease
  ON cron_executions(status, receipt_state, claim_lease_expires_at, created_at);
