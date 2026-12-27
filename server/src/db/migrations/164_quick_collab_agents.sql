-- imcodes:no-transaction
-- 164_quick_collab_agents.sql
-- Quick-Collab @Agent per-window directory and 1-hop delivery/mirror ledger.
-- Immutable routing identity: (target_server_id, target_session_key) + target_session_id.
-- Mutable display names (servers.name, sessions.label, sub_sessions.label, custom_alias)
-- never break routing; NULL custom_alias resolves dynamically from live DB rows.

CREATE TABLE IF NOT EXISTS quick_collab_agents (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_server_id     TEXT NOT NULL,
  host_session_key   TEXT NOT NULL,
  target_server_id   TEXT NOT NULL,
  target_session_key TEXT NOT NULL,
  target_session_id  TEXT,
  target_kind        TEXT NOT NULL CHECK (target_kind IN ('main', 'sub')),
  custom_alias       TEXT,
  sort_order         INTEGER NOT NULL DEFAULT 0,
  created_at         BIGINT NOT NULL,
  updated_at         BIGINT NOT NULL,
  UNIQUE (user_id, host_server_id, host_session_key, target_server_id, target_session_key)
);

CREATE TABLE IF NOT EXISTS quick_collab_messages (
  id                  TEXT PRIMARY KEY,
  correlation_id      TEXT NOT NULL,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  origin_server_id    TEXT NOT NULL,
  origin_server_name  TEXT NOT NULL DEFAULT '',
  origin_session_key  TEXT NOT NULL,
  origin_alias        TEXT NOT NULL DEFAULT '',
  target_server_id    TEXT NOT NULL,
  target_session_key  TEXT NOT NULL,
  target_kind         TEXT NOT NULL CHECK (target_kind IN ('main', 'sub')),
  target_alias        TEXT NOT NULL,
  body                TEXT NOT NULL,
  reply_text          TEXT,
  status              TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'mirrored', 'expired')),
  hop_count           INTEGER NOT NULL DEFAULT 1 CHECK (hop_count = 1),
  mirrored_at           BIGINT,
  origin_reply_acked_at BIGINT,
  expires_at            BIGINT NOT NULL,
  created_at            BIGINT NOT NULL,
  updated_at            BIGINT NOT NULL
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
         'idx_quick_collab_agents_host',
         'idx_quick_collab_messages_pending',
         'idx_quick_collab_messages_origin_unacked',
         'idx_quick_collab_messages_corr'
       )
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_quick_collab_agents_host
  ON quick_collab_agents (user_id, host_server_id, host_session_key);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_quick_collab_messages_pending
  ON quick_collab_messages (target_server_id, status, expires_at, created_at, id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_quick_collab_messages_origin_unacked
  ON quick_collab_messages (origin_server_id, status, origin_reply_acked_at, expires_at, created_at, id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_quick_collab_messages_corr
  ON quick_collab_messages (correlation_id, target_server_id, target_session_key);
