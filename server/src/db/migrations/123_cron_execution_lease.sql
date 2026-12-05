-- Durable claim/sending lease expiry and explicit trigger kind for cron_executions PG outbox recovery.
ALTER TABLE cron_executions
  ADD COLUMN IF NOT EXISTS claim_lease_expires_at BIGINT,
  ADD COLUMN IF NOT EXISTS trigger_kind TEXT;

CREATE INDEX IF NOT EXISTS idx_cron_executions_status_lease
  ON cron_executions(status, claim_lease_expires_at, created_at);

CREATE INDEX IF NOT EXISTS idx_cron_executions_trigger_status_created
  ON cron_executions(trigger_kind, status, created_at);
