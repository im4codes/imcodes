-- imcodes:no-transaction
-- Ephemeral cross-pod RPC coordination table for cross-server collab reads (`GET /task`, `GET /session-history`).
CREATE TABLE IF NOT EXISTS cross_server_collab_rpc (
  id               TEXT PRIMARY KEY,
  target_server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  kind             TEXT NOT NULL,
  request_json     TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'pending',
  response_json    TEXT,
  created_at       BIGINT NOT NULL,
  expires_at       BIGINT NOT NULL,
  completed_at     BIGINT
);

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
       AND t.relname = 'cross_server_collab_rpc'
       AND c.relname = 'idx_collab_rpc_expires'
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_collab_rpc_expires
  ON cross_server_collab_rpc (expires_at);
