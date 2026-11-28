-- Durable claim/sending lease expiry for cron_executions PG outbox recovery.
ALTER TABLE cron_executions
  ADD COLUMN IF NOT EXISTS claim_lease_expires_at BIGINT;

CREATE INDEX IF NOT EXISTS idx_cron_executions_status_lease
  ON cron_executions(status, claim_lease_expires_at, created_at);
