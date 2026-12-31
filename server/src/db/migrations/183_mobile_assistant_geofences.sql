-- imcodes:no-transaction
-- 183_mobile_assistant_geofences.sql
-- Server-managed geofence triggers evaluated on mobile assistant location updates.

CREATE TABLE IF NOT EXISTS mobile_assistant_geofences (
  id                   TEXT PRIMARY KEY,
  user_id              TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                 TEXT NOT NULL,
  device_id            TEXT,
  latitude             DOUBLE PRECISION NOT NULL,
  longitude            DOUBLE PRECISION NOT NULL,
  radius_meters        INTEGER NOT NULL,
  event_type           TEXT NOT NULL CHECK (event_type IN ('enter', 'exit', 'both')),
  target_server_id     TEXT NOT NULL,
  target_session_name  TEXT NOT NULL,
  prompt               TEXT NOT NULL,
  cooldown_seconds     INTEGER NOT NULL DEFAULT 900,
  enabled              BOOLEAN NOT NULL DEFAULT TRUE,
  last_state           TEXT NOT NULL DEFAULT 'unknown' CHECK (last_state IN ('unknown', 'inside', 'outside')),
  last_triggered_at    BIGINT,
  last_status          TEXT,
  trigger_count        INTEGER NOT NULL DEFAULT 0,
  created_at           BIGINT NOT NULL,
  updated_at           BIGINT NOT NULL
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
       AND c.relname IN ('idx_mobile_assistant_geofences_user_enabled')
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mobile_assistant_geofences_user_enabled
  ON mobile_assistant_geofences (user_id, enabled);
