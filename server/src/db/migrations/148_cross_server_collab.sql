-- imcodes:no-transaction
-- Same-account cross-machine collaboration messages for private, non-shared FULL daemons.
CREATE TABLE IF NOT EXISTS cross_server_collab_messages (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  from_server_id      TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  from_server_name    TEXT NOT NULL,
  from_session        TEXT NOT NULL,
  from_project        TEXT NOT NULL DEFAULT '',
  to_server_id        TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  to_session          TEXT NOT NULL,
  to_project          TEXT NOT NULL DEFAULT '',
  correlation_id      TEXT NOT NULL,
  reply_to_message_id TEXT,
  reply_to_session    TEXT,
  idempotency_key     TEXT,
  body                TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'pending',
  created_at          BIGINT NOT NULL,
  delivered_at        BIGINT,
  expires_at          BIGINT NOT NULL
);

ALTER TABLE cross_server_collab_messages
  ADD COLUMN IF NOT EXISTS reply_to_session TEXT;

-- If a prior interrupted `CREATE [UNIQUE] INDEX CONCURRENTLY` left either index INVALID in
-- pg_index, `CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS` would skip by name and leave
-- ON CONFLICT / queries broken on retry. Drop only INVALID indexes on `cross_server_collab_messages`
-- in the current schema so healthy valid indexes stay intact while interrupted retries recover cleanly.
DO $$
DECLARE
  idx RECORD;
BEGIN
  FOR idx IN
    SELECT n.nspname, c.relname
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_class t ON t.oid = i.indrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = current_schema()
       AND t.relname = 'cross_server_collab_messages'
       AND c.relname IN (
         'idx_collab_messages_idempotency',
         'idx_collab_messages_to_pending'
       )
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_collab_messages_idempotency
  ON cross_server_collab_messages (from_server_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_collab_messages_to_pending
  ON cross_server_collab_messages (to_server_id, status, created_at, id);
