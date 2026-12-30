-- imcodes:no-transaction
-- 174_channel_plugins.sql
-- Phase 1 unified channel plugin host schema extensions.
-- Extends platform_bots with transport/scope/allowlist/notification/runtime fields
-- and adds atomic single-use approval tokens + multi-pod webhook inbound dedup.

ALTER TABLE platform_bots
  ADD COLUMN IF NOT EXISTS transport             TEXT    NOT NULL DEFAULT 'webhook',
  ADD COLUMN IF NOT EXISTS enabled               BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS default_server_id     TEXT    REFERENCES servers(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS default_session_name  TEXT,
  ADD COLUMN IF NOT EXISTS allowed_channels_json TEXT    NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS allowed_users_json    TEXT    NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS notify_config_json    TEXT    NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS runtime_status        TEXT    NOT NULL DEFAULT 'idle',
  ADD COLUMN IF NOT EXISTS runtime_error         TEXT,
  ADD COLUMN IF NOT EXISTS last_event_at         BIGINT;

CREATE TABLE IF NOT EXISTS channel_approval_tokens (
  token                 TEXT   PRIMARY KEY,
  user_id               TEXT   NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id                TEXT   NOT NULL REFERENCES platform_bots(id) ON DELETE CASCADE,
  server_id             TEXT   NOT NULL,
  session_name          TEXT   NOT NULL,
  tool_use_id           TEXT,
  ask_question_event_id TEXT,
  channel_id            TEXT   NOT NULL,
  reply_to_id           TEXT,
  options_json          TEXT   NOT NULL DEFAULT '[]',
  expires_at            BIGINT NOT NULL,
  answered_at           BIGINT,
  answered_by           TEXT,
  answer_text           TEXT,
  created_at            BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS channel_inbound_dedup (
  bot_id     TEXT   NOT NULL REFERENCES platform_bots(id) ON DELETE CASCADE,
  message_id TEXT   NOT NULL,
  expires_at BIGINT NOT NULL,
  PRIMARY KEY (bot_id, message_id)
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
         'idx_platform_bots_default_server',
         'idx_channel_approval_tokens_channel_active',
         'idx_channel_approval_tokens_expires',
         'idx_channel_inbound_dedup_expires'
       )
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_platform_bots_default_server
  ON platform_bots(default_server_id)
  WHERE default_server_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_channel_approval_tokens_channel_active
  ON channel_approval_tokens(bot_id, channel_id, created_at DESC)
  WHERE answered_at IS NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_channel_approval_tokens_expires
  ON channel_approval_tokens(expires_at);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_channel_inbound_dedup_expires
  ON channel_inbound_dedup(expires_at);
