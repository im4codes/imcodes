-- 125_cloud_doc_live_ops.sql
-- Phase 2 L2 recoverable single-cell live rendering ops state machine and exclusive in-flight guard.
-- imcodes:no-transaction

CREATE SEQUENCE IF NOT EXISTS cloud_doc_live_room_seq;

CREATE TABLE IF NOT EXISTS cloud_doc_live_ops (
  doc_id TEXT NOT NULL REFERENCES cloud_docs(id) ON DELETE CASCADE,
  actor_user_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  expected_version INTEGER NOT NULL,
  request_digest TEXT NOT NULL,
  op_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN (
    'pending_dispatch', 'dispatched', 'fallback_in_progress', 'outcome_unknown',
    'applied_live', 'fallback_phase1', 'reconciled_applied',
    'expired_unexecuted', 'expired_unknown', 'rejected'
  )),
  target_pod_id TEXT,
  target_conn_id TEXT,
  editor_session_key TEXT,
  editor_room_id TEXT,
  editor_generation BIGINT,
  created_seq BIGINT NOT NULL DEFAULT nextval('cloud_doc_live_room_seq'),
  dispatch_deadline_at BIGINT NOT NULL,
  dispatched_ack_deadline_at BIGINT,
  fallback_lease_token TEXT,
  fallback_lease_expires_at BIGINT,
  staged_storage_key TEXT,
  client_ack_at BIGINT,
  server_save_confirmed_at BIGINT,
  room_put_file_version INTEGER,
  final_committed_version INTEGER,
  final_storage_key TEXT,
  room_closed_at BIGINT,
  result_json TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (doc_id, actor_user_id, idempotency_key)
);

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_cloud_doc_active_live_op
  ON cloud_doc_live_ops (doc_id)
  WHERE status IN ('pending_dispatch', 'dispatched', 'fallback_in_progress', 'outcome_unknown');

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cloud_doc_live_ops_active_sweep
  ON cloud_doc_live_ops (updated_at, op_id)
  WHERE status IN ('pending_dispatch', 'dispatched', 'fallback_in_progress', 'outcome_unknown');

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cloud_doc_live_ops_outcome_unknown
  ON cloud_doc_live_ops (updated_at, op_id)
  WHERE status = 'outcome_unknown';

ALTER TABLE cloud_doc_editor_sessions
  DROP CONSTRAINT IF EXISTS cloud_doc_editor_sessions_status_check;
ALTER TABLE cloud_doc_editor_sessions
  ADD CONSTRAINT cloud_doc_editor_sessions_status_check
  CHECK (status IN ('admitted', 'room_active', 'closed'));
ALTER TABLE cloud_doc_editor_sessions
  ADD COLUMN IF NOT EXISTS room_id TEXT;
ALTER TABLE cloud_doc_editor_sessions
  ADD COLUMN IF NOT EXISTS closed_at BIGINT;
ALTER TABLE cloud_doc_editor_sessions
  ADD COLUMN IF NOT EXISTS closed_seq BIGINT;
ALTER TABLE cloud_doc_editor_sessions
  ADD COLUMN IF NOT EXISTS put_file_at BIGINT;
ALTER TABLE cloud_doc_editor_sessions
  ADD COLUMN IF NOT EXISTS put_file_seq BIGINT;
ALTER TABLE cloud_doc_editor_sessions
  ADD COLUMN IF NOT EXISTS final_committed_version INTEGER;
ALTER TABLE cloud_doc_editor_sessions
  ADD COLUMN IF NOT EXISTS final_storage_key TEXT;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cloud_doc_editor_sessions_room
  ON cloud_doc_editor_sessions (doc_id, room_id)
  WHERE room_id IS NOT NULL;

ALTER TABLE cloud_doc_live_sockets
  ADD COLUMN IF NOT EXISTS editor_room_id TEXT;

ALTER TABLE cloud_doc_wopi_locks
  ADD COLUMN IF NOT EXISTS lock_instance_id TEXT;
ALTER TABLE cloud_doc_wopi_locks
  ADD COLUMN IF NOT EXISTS put_file_version INTEGER;
ALTER TABLE cloud_doc_wopi_locks
  ADD COLUMN IF NOT EXISTS put_file_storage_key TEXT;
ALTER TABLE cloud_doc_wopi_locks
  ADD COLUMN IF NOT EXISTS put_file_at BIGINT;
ALTER TABLE cloud_doc_wopi_locks
  ADD COLUMN IF NOT EXISTS put_file_seq BIGINT;
