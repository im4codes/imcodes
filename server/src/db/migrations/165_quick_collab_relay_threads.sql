-- imcodes:no-transaction
-- 165_quick_collab_relay_threads.sql
-- Phase 3 Quick-Collab relay threads, fan-in batching, and force-termination.
-- Zero arbitrary hop caps: Host Brain or user autonomously concludes or closes threads.

CREATE TABLE IF NOT EXISTS quick_collab_threads (
  thread_id        TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_server_id   TEXT NOT NULL,
  host_session_key TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
  closed_by        TEXT,
  closed_reason    TEXT,
  created_at       BIGINT NOT NULL,
  closed_at        BIGINT
);

ALTER TABLE quick_collab_messages
  ADD COLUMN IF NOT EXISTS thread_id TEXT;

ALTER TABLE quick_collab_messages
  ADD COLUMN IF NOT EXISTS batch_id TEXT;

ALTER TABLE quick_collab_messages
  ADD COLUMN IF NOT EXISTS wake_host_on_reply BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE quick_collab_messages
  ADD COLUMN IF NOT EXISTS turn_seq INTEGER NOT NULL DEFAULT 1;

ALTER TABLE quick_collab_messages
  ADD COLUMN IF NOT EXISTS fan_in_deadline_at BIGINT;

ALTER TABLE quick_collab_messages
  ADD COLUMN IF NOT EXISTS fan_in_flushed_at BIGINT;

ALTER TABLE quick_collab_messages
  ADD COLUMN IF NOT EXISTS claim_token TEXT;

ALTER TABLE quick_collab_messages
  ADD COLUMN IF NOT EXISTS claim_expires_at BIGINT;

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
         'idx_quick_collab_threads_host',
         'idx_quick_collab_messages_thread',
         'idx_quick_collab_messages_wakeup_dedup',
         'idx_quick_collab_messages_fanin_due'
       )
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_quick_collab_threads_host
  ON quick_collab_threads (user_id, host_server_id, host_session_key, status);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_quick_collab_messages_thread
  ON quick_collab_messages (thread_id, batch_id, created_at);

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_quick_collab_messages_wakeup_dedup
  ON quick_collab_messages (thread_id, batch_id, target_server_id, target_session_key)
  WHERE thread_id IS NOT NULL
    AND batch_id IS NOT NULL
    AND (batch_id LIKE 'fanin:%' OR batch_id LIKE 'wakeup:%');

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_quick_collab_messages_fanin_due
  ON quick_collab_messages (fan_in_deadline_at)
  WHERE wake_host_on_reply = TRUE
    AND fan_in_flushed_at IS NULL
    AND fan_in_deadline_at IS NOT NULL;
