-- imcodes:no-transaction
-- 181_mobile_assistant.sql
-- Generic personal mobile device assistant device registry and command queue.

CREATE TABLE IF NOT EXISTS mobile_assistant_devices (
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id             TEXT NOT NULL,
  platform              TEXT NOT NULL,
  device_name           TEXT NOT NULL,
  os_version            TEXT,
  capabilities_json     TEXT NOT NULL DEFAULT '{}',
  push_token            TEXT,
  push_bundle_id        TEXT,
  cached_location_json  TEXT,
  cached_location_at    BIGINT,
  last_seen_at          BIGINT NOT NULL,
  created_at            BIGINT NOT NULL,
  updated_at            BIGINT NOT NULL,
  PRIMARY KEY (user_id, device_id)
);

CREATE TABLE IF NOT EXISTS mobile_assistant_commands (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id      TEXT NOT NULL,
  command        TEXT NOT NULL,
  payload_json   TEXT NOT NULL DEFAULT '{}',
  status         TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed', 'expired')),
  result_json    TEXT,
  error_code     TEXT,
  error_message  TEXT,
  created_at     BIGINT NOT NULL,
  expires_at     BIGINT NOT NULL,
  completed_at   BIGINT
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
       AND c.relname IN ('idx_mobile_assistant_commands_pending')
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mobile_assistant_commands_pending
  ON mobile_assistant_commands (user_id, device_id, status, expires_at);
