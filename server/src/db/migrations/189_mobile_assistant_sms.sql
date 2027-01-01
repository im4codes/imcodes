-- imcodes:no-transaction
-- 189_mobile_assistant_sms.sql
-- Generic personal mobile assistant SMS inbox, per-user ingest webhooks,
-- unified filter settings, and optional SMS-to-session automation rules.

CREATE TABLE IF NOT EXISTS mobile_assistant_sms_webhooks (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                TEXT NOT NULL,
  token_hash          TEXT NOT NULL UNIQUE,
  token_prefix        TEXT NOT NULL,
  device_label        TEXT,
  block_otp           BOOLEAN NOT NULL DEFAULT TRUE,
  filter_config_json  TEXT,
  enabled             BOOLEAN NOT NULL DEFAULT TRUE,
  last_received_at    BIGINT,
  receive_count       INTEGER NOT NULL DEFAULT 0,
  created_at          BIGINT NOT NULL,
  updated_at          BIGINT NOT NULL
);

ALTER TABLE mobile_assistant_sms_webhooks
  ADD COLUMN IF NOT EXISTS filter_config_json TEXT;

CREATE TABLE IF NOT EXISTS mobile_assistant_sms_settings (
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope_key           TEXT NOT NULL,
  device_id           TEXT,
  filter_config_json  TEXT NOT NULL,
  updated_at          BIGINT NOT NULL,
  PRIMARY KEY (user_id, scope_key)
);

CREATE TABLE IF NOT EXISTS mobile_assistant_sms_messages (
  seq            BIGSERIAL NOT NULL,
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source         TEXT NOT NULL CHECK (source IN ('android_push', 'android_pull', 'ios_shortcut', 'webhook')),
  device_id      TEXT,
  device_name    TEXT,
  webhook_id     TEXT,
  source_msg_id  TEXT,
  dedup_hash     TEXT NOT NULL,
  sender         TEXT NOT NULL,
  body           TEXT NOT NULL,
  received_at    BIGINT NOT NULL,
  created_at     BIGINT NOT NULL,
  UNIQUE (user_id, dedup_hash)
);

CREATE TABLE IF NOT EXISTS mobile_assistant_sms_rules (
  id                   TEXT PRIMARY KEY,
  user_id              TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                 TEXT NOT NULL,
  enabled              BOOLEAN NOT NULL DEFAULT TRUE,
  device_id            TEXT,
  webhook_id           TEXT,
  sender_contains      TEXT,
  body_contains        TEXT,
  skip_otp             BOOLEAN NOT NULL DEFAULT TRUE,
  target_server_id     TEXT NOT NULL,
  target_session_name  TEXT NOT NULL,
  prompt               TEXT NOT NULL,
  last_triggered_at    BIGINT,
  last_status          TEXT,
  trigger_count        INTEGER NOT NULL DEFAULT 0,
  created_at           BIGINT NOT NULL,
  updated_at           BIGINT NOT NULL
);

-- Drop ONLY INVALID interrupted concurrent index builds so retries recover cleanly.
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
         'idx_mobile_assistant_sms_webhooks_user',
         'idx_mobile_assistant_sms_messages_user_received',
         'idx_mobile_assistant_sms_messages_user_seq',
         'idx_mobile_assistant_sms_rules_user_enabled'
       )
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mobile_assistant_sms_webhooks_user
  ON mobile_assistant_sms_webhooks (user_id, created_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mobile_assistant_sms_messages_user_received
  ON mobile_assistant_sms_messages (user_id, received_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mobile_assistant_sms_messages_user_seq
  ON mobile_assistant_sms_messages (user_id, seq DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mobile_assistant_sms_rules_user_enabled
  ON mobile_assistant_sms_rules (user_id, enabled);
