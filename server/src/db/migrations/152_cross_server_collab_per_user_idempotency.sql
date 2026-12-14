-- imcodes:no-transaction
-- Scope cross-server collab idempotency keys per acting user so distinct accounts
-- sharing a source server cannot collide on or replay each other's idempotencyKey.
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
       AND c.relname = 'idx_collab_messages_user_idempotency'
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_collab_messages_user_idempotency
  ON cross_server_collab_messages (from_server_id, user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

DROP INDEX CONCURRENTLY IF EXISTS idx_collab_messages_idempotency;
