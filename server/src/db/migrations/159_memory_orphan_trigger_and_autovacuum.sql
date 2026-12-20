-- 159_memory_orphan_trigger_and_autovacuum.sql
-- Guarantee projection deletes (including FK cascades from servers/teams) never
-- leave orphan embeddings, tune autovacuum thresholds on shared_context_embeddings,
-- and add lightweight monotonic watermarks for bounded startup memory maintenance.

CREATE OR REPLACE FUNCTION trg_delete_projection_embedding()
RETURNS TRIGGER AS $$
BEGIN
  DELETE FROM shared_context_embeddings
  WHERE source_kind = 'projection'
    AND source_id = OLD.id;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_shared_context_projections_delete_embedding
  ON shared_context_projections;

CREATE TRIGGER trg_shared_context_projections_delete_embedding
  AFTER DELETE ON shared_context_projections
  FOR EACH ROW
  EXECUTE FUNCTION trg_delete_projection_embedding();

ALTER TABLE shared_context_embeddings
  SET (
    autovacuum_analyze_scale_factor = 0.02,
    autovacuum_vacuum_scale_factor = 0.05
  );

CREATE TABLE IF NOT EXISTS memory_maintenance_watermarks (
  name                 TEXT PRIMARY KEY,
  watermark_updated_at BIGINT NOT NULL DEFAULT 0,
  watermark_id         TEXT NOT NULL DEFAULT '',
  updated_at           BIGINT NOT NULL DEFAULT 0
);
