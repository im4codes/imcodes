-- 158_memory_index_cleanup.sql
-- Drop unused/harmful giant memory indexes (HNSW 1.36 GiB, summary trgm 765 MiB)
-- and add active partial composite B-tree plus updated_at/id cursor B-tree for
-- bounded startup maintenance scans.
-- imcodes:no-transaction

-- Drop ONLY an INVALID interrupted concurrent build of the new indexes so retries recover cleanly.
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
         'idx_shared_context_projections_active_user_proj',
         'idx_shared_context_projections_updated_id'
       )
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_shared_context_projections_active_user_proj
  ON shared_context_projections (scope, user_id, project_id, updated_at DESC)
  WHERE status = 'active';

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_shared_context_projections_updated_id
  ON shared_context_projections (updated_at ASC, id ASC);

DROP INDEX CONCURRENTLY IF EXISTS idx_shared_context_embeddings_hnsw;

DROP INDEX CONCURRENTLY IF EXISTS idx_shared_context_projections_summary_trgm;
