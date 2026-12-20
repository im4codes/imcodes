-- imcodes:no-transaction
-- 159_memory_orphan_trigger_and_autovacuum.sql
-- Guarantee projection deletes (including FK cascades from servers/teams) never
-- leave orphan embeddings, tune autovacuum thresholds on shared_context_embeddings,
-- and add monotonic watermarks plus a generation-versioned pending queue so
-- late/out-of-order writes, same-ms updates, lock skips, and transient embedding
-- failures are never lost or shadowed by clock skew.

CREATE SEQUENCE IF NOT EXISTS memory_maintenance_generation_seq;

CREATE TABLE IF NOT EXISTS memory_maintenance_watermarks (
  name                 TEXT PRIMARY KEY,
  watermark_updated_at BIGINT NOT NULL DEFAULT 0,
  watermark_id         TEXT NOT NULL DEFAULT '',
  updated_at           BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS memory_maintenance_pending (
  task_kind      TEXT NOT NULL,
  projection_id  TEXT NOT NULL,
  generation     BIGINT NOT NULL DEFAULT nextval('memory_maintenance_generation_seq'),
  enqueued_at    BIGINT NOT NULL DEFAULT 0,
  attempts       INTEGER NOT NULL DEFAULT 0,
  next_retry_at  BIGINT NOT NULL DEFAULT 0,
  last_error     TEXT,
  PRIMARY KEY (task_kind, projection_id)
);

-- Upgrade safety if an earlier partial/prior revision created the table without generation.
ALTER TABLE memory_maintenance_pending
  ADD COLUMN IF NOT EXISTS generation BIGINT NOT NULL DEFAULT nextval('memory_maintenance_generation_seq');

-- Drop ONLY an INVALID interrupted concurrent build of the pending queue index so retries recover cleanly.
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
       AND c.relname = 'idx_memory_maintenance_pending_due'
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_memory_maintenance_pending_due
  ON memory_maintenance_pending (task_kind, next_retry_at ASC, generation ASC, projection_id ASC);

CREATE OR REPLACE FUNCTION trg_delete_projection_embedding()
RETURNS TRIGGER AS $$
BEGIN
  DELETE FROM shared_context_embeddings
  WHERE source_kind = 'projection'
    AND source_id = OLD.id;
  DELETE FROM memory_maintenance_pending
  WHERE projection_id = OLD.id;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_shared_context_projections_delete_embedding
  ON shared_context_projections;

CREATE TRIGGER trg_shared_context_projections_delete_embedding
  AFTER DELETE ON shared_context_projections
  FOR EACH ROW
  EXECUTE FUNCTION trg_delete_projection_embedding();

CREATE OR REPLACE FUNCTION trg_enqueue_projection_maintenance()
RETURNS TRIGGER AS $$
DECLARE
  v_now BIGINT := (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint;
BEGIN
  IF NEW.status = 'active' AND NEW.summary IS NOT NULL AND NEW.summary != '' THEN
    INSERT INTO memory_maintenance_pending (task_kind, projection_id, generation, enqueued_at, attempts, next_retry_at)
    VALUES
      ('noise_cleanup', NEW.id, nextval('memory_maintenance_generation_seq'), v_now, 0, 0),
      ('embedding_backfill', NEW.id, nextval('memory_maintenance_generation_seq'), v_now, 0, 0)
    ON CONFLICT (task_kind, projection_id) DO UPDATE SET
      generation = EXCLUDED.generation,
      enqueued_at = GREATEST(memory_maintenance_pending.enqueued_at, EXCLUDED.enqueued_at),
      attempts = 0,
      next_retry_at = 0,
      last_error = NULL;
  ELSE
    DELETE FROM memory_maintenance_pending
    WHERE projection_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_shared_context_projections_enqueue_maintenance
  ON shared_context_projections;

CREATE TRIGGER trg_shared_context_projections_enqueue_maintenance
  AFTER INSERT OR UPDATE OF summary, status ON shared_context_projections
  FOR EACH ROW
  EXECUTE FUNCTION trg_enqueue_projection_maintenance();

ALTER TABLE shared_context_embeddings
  SET (
    autovacuum_analyze_scale_factor = 0.02,
    autovacuum_vacuum_scale_factor = 0.05
  );
