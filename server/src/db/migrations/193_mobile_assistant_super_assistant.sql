-- imcodes:no-transaction
-- 193_mobile_assistant_super_assistant.sql
-- Upgrade mobile assistant SMS tables into multi-source event storage and add
-- reverse phone action settings and Pull-to-Run/push-tap action tables.

-- Replace existing inline source CHECK constraint dynamically via pg_constraint
-- so upgrades are idempotent regardless of PostgreSQL's generated constraint name.
DO $$
DECLARE
  con_rec RECORD;
BEGIN
  FOR con_rec IN
    SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = current_schema()
       AND t.relname = 'mobile_assistant_sms_messages'
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) ILIKE '%source%'
       AND pg_get_constraintdef(c.oid) ILIKE '%android_push%'
  LOOP
    EXECUTE format('ALTER TABLE mobile_assistant_sms_messages DROP CONSTRAINT IF EXISTS %I', con_rec.conname);
  END LOOP;
END $$;

ALTER TABLE mobile_assistant_sms_messages
  ADD CONSTRAINT mobile_assistant_sms_messages_source_check
  CHECK (source IN ('android_push', 'android_pull', 'android_notification', 'ios_shortcut', 'webhook'));

ALTER TABLE mobile_assistant_sms_messages
  ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'sms';

ALTER TABLE mobile_assistant_sms_messages
  ADD COLUMN IF NOT EXISTS title TEXT;

ALTER TABLE mobile_assistant_sms_messages
  ADD COLUMN IF NOT EXISTS app_name TEXT;

ALTER TABLE mobile_assistant_sms_messages
  ADD COLUMN IF NOT EXISTS package_name TEXT;

ALTER TABLE mobile_assistant_sms_messages
  ADD COLUMN IF NOT EXISTS metadata_json TEXT;

ALTER TABLE mobile_assistant_sms_rules
  ADD COLUMN IF NOT EXISTS categories_json TEXT;

ALTER TABLE mobile_assistant_sms_rules
  ADD COLUMN IF NOT EXISTS title_contains TEXT;

ALTER TABLE mobile_assistant_sms_rules
  ADD COLUMN IF NOT EXISTS app_contains TEXT;

CREATE TABLE IF NOT EXISTS mobile_assistant_action_settings (
  user_id       TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enabled       BOOLEAN NOT NULL DEFAULT FALSE,
  settings_json TEXT NOT NULL,
  updated_at    BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS mobile_assistant_actions (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id           TEXT,
  delivery            TEXT NOT NULL CHECK (delivery IN ('push_tap', 'queue')),
  status              TEXT NOT NULL CHECK (status IN ('pending', 'queued', 'claimed', 'executed', 'failed', 'cancelled', 'expired')),
  action_type         TEXT NOT NULL CHECK (action_type IN ('run_shortcut', 'open_navigation', 'dial_phone', 'compose_sms', 'compose_email', 'open_url', 'copy_clipboard', 'android_broadcast')),
  title               TEXT NOT NULL,
  body                TEXT NOT NULL DEFAULT '',
  payload_json        TEXT NOT NULL,
  tag                 TEXT,
  origin_server_id    TEXT,
  origin_session_name TEXT,
  result_json         TEXT,
  error_message       TEXT,
  created_at          BIGINT NOT NULL,
  expires_at          BIGINT NOT NULL,
  claimed_at          BIGINT,
  completed_at        BIGINT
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
         'idx_mobile_assistant_sms_messages_user_category',
         'idx_mobile_assistant_actions_user_created',
         'idx_mobile_assistant_actions_user_status_expires'
       )
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mobile_assistant_sms_messages_user_category
  ON mobile_assistant_sms_messages (user_id, category, received_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mobile_assistant_actions_user_created
  ON mobile_assistant_actions (user_id, created_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mobile_assistant_actions_user_status_expires
  ON mobile_assistant_actions (user_id, status, expires_at);
