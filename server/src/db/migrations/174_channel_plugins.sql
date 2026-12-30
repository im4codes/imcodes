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

CREATE INDEX IF NOT EXISTS idx_platform_bots_default_server
  ON platform_bots(default_server_id)
  WHERE default_server_id IS NOT NULL;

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

CREATE INDEX IF NOT EXISTS idx_channel_approval_tokens_channel_active
  ON channel_approval_tokens(bot_id, channel_id, created_at DESC)
  WHERE answered_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_channel_approval_tokens_expires
  ON channel_approval_tokens(expires_at);

CREATE TABLE IF NOT EXISTS channel_inbound_dedup (
  bot_id     TEXT   NOT NULL REFERENCES platform_bots(id) ON DELETE CASCADE,
  message_id TEXT   NOT NULL,
  expires_at BIGINT NOT NULL,
  PRIMARY KEY (bot_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_channel_inbound_dedup_expires
  ON channel_inbound_dedup(expires_at);
