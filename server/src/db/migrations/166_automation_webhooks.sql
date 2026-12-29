-- imcodes:no-transaction
-- 166_automation_webhooks.sql
-- Inbound automation webhook triggers (GitHub CI/PR/Issue/push & generic HMAC/Bearer)
-- to wake bound user server Brain/agent sessions across pods.

CREATE TABLE IF NOT EXISTS automation_webhooks (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  server_id        TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  session_name     TEXT NOT NULL,
  name             TEXT NOT NULL,
  provider         TEXT NOT NULL CHECK (provider IN ('github', 'generic')),
  secret_encrypted TEXT NOT NULL,
  filters_json     TEXT NOT NULL DEFAULT '{}',
  prompt_template  TEXT NOT NULL DEFAULT '',
  enabled          BOOLEAN NOT NULL DEFAULT TRUE,
  trigger_count    INTEGER NOT NULL DEFAULT 0,
  last_triggered_at BIGINT,
  last_status      TEXT,
  last_delivery_id TEXT,
  created_at       BIGINT NOT NULL,
  updated_at       BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS automation_webhook_deliveries (
  trigger_id  TEXT NOT NULL REFERENCES automation_webhooks(id) ON DELETE CASCADE,
  delivery_id TEXT NOT NULL,
  expires_at  BIGINT NOT NULL,
  created_at  BIGINT NOT NULL,
  PRIMARY KEY (trigger_id, delivery_id)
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
         'idx_automation_webhooks_user_created',
         'idx_automation_webhooks_server',
         'idx_automation_webhook_deliveries_expires'
       )
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_automation_webhooks_user_created
  ON automation_webhooks (user_id, created_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_automation_webhooks_server
  ON automation_webhooks (server_id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_automation_webhook_deliveries_expires
  ON automation_webhook_deliveries (expires_at);
