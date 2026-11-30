-- 124_cloud_doc_concurrency.sql
-- Multi-pod Cloud Doc concurrency fence: write lease / save_seq columns, DB-backed WOPI locks,
-- ONLYOFFICE/Collabora editor session tracking, live doc WS subscribers, and staged legacy drain state.
-- imcodes:no-transaction

ALTER TABLE cloud_docs
  ADD COLUMN IF NOT EXISTS save_seq INTEGER NOT NULL DEFAULT 0;

ALTER TABLE cloud_docs
  ADD COLUMN IF NOT EXISTS write_lease_token TEXT;

ALTER TABLE cloud_docs
  ADD COLUMN IF NOT EXISTS write_lease_epoch INTEGER NOT NULL DEFAULT 0;

ALTER TABLE cloud_docs
  ADD COLUMN IF NOT EXISTS write_lease_expires_at BIGINT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS cloud_doc_wopi_locks (
  file_id      TEXT PRIMARY KEY,
  doc_id       TEXT REFERENCES cloud_docs(id) ON DELETE CASCADE,
  lock_id      TEXT NOT NULL,
  base_version INTEGER,
  expires_at   BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL
);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cloud_doc_wopi_locks_doc_expires
  ON cloud_doc_wopi_locks (doc_id, expires_at);

CREATE TABLE IF NOT EXISTS cloud_doc_editor_sessions (
  doc_id       TEXT NOT NULL REFERENCES cloud_docs(id) ON DELETE CASCADE,
  session_key  TEXT NOT NULL,
  session_id   TEXT NOT NULL,
  engine       TEXT NOT NULL CHECK (engine IN ('onlyoffice', 'collabora')),
  status       TEXT NOT NULL CHECK (status IN ('admitted', 'room_active')),
  policy_v     INTEGER NOT NULL DEFAULT 1,
  expires_at   BIGINT NOT NULL,
  last_seen_at BIGINT NOT NULL,
  PRIMARY KEY (doc_id, session_key, session_id)
);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cloud_doc_editor_sessions_doc_expires
  ON cloud_doc_editor_sessions (doc_id, expires_at);

CREATE TABLE IF NOT EXISTS cloud_doc_live_sockets (
  doc_id             TEXT NOT NULL,
  pod_id             TEXT NOT NULL,
  conn_id            TEXT NOT NULL,
  user_id            TEXT NOT NULL,
  role               TEXT NOT NULL,
  editor_generation  BIGINT NOT NULL DEFAULT 0,
  editor_session_key TEXT,
  engine             TEXT,
  mode               TEXT,
  expires_at         BIGINT NOT NULL,
  last_seen_at       BIGINT NOT NULL,
  PRIMARY KEY (pod_id, conn_id, doc_id)
);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cloud_doc_live_sockets_doc_expires
  ON cloud_doc_live_sockets (doc_id, expires_at);

CREATE TABLE IF NOT EXISTS cloud_doc_rollout_state (
  id                  INTEGER PRIMARY KEY CHECK (id = 1),
  wopi_db_locks_ready BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at          BIGINT NOT NULL
);

INSERT INTO cloud_doc_rollout_state (id, wopi_db_locks_ready, updated_at)
VALUES (1, FALSE, 0)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS cloud_doc_ws_tickets (
  token_hash  TEXT PRIMARY KEY,
  claims_json TEXT NOT NULL,
  expires_at  BIGINT NOT NULL
);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cloud_doc_ws_tickets_expires
  ON cloud_doc_ws_tickets (expires_at);
