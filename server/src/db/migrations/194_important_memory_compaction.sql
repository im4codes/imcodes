-- imcodes:no-transaction
-- 194_important_memory_compaction.sql
-- Phase 3 async Important Memory governance run ledger for single-transaction
-- safe rollback (`memory_compaction_runs`).

CREATE TABLE IF NOT EXISTS memory_compaction_runs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('user', 'org_unit', 'project')),
  scope_id TEXT NOT NULL DEFAULT '',
  base_revision BIGINT NOT NULL,
  new_revision BIGINT NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('auto', 'manual')),
  status TEXT NOT NULL DEFAULT 'applied' CHECK (status IN ('applied', 'reverted')),
  before_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  after_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  superseded_pairs JSONB NOT NULL DEFAULT '[]'::jsonb,
  conflict_groups JSONB NOT NULL DEFAULT '[]'::jsonb,
  before_snapshots JSONB NOT NULL DEFAULT '[]'::jsonb,
  after_snapshots JSONB NOT NULL DEFAULT '[]'::jsonb,
  demoted_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  counts JSONB NOT NULL DEFAULT '{}'::jsonb,
  summary TEXT NOT NULL DEFAULT '',
  tokens_before INTEGER NOT NULL DEFAULT 0,
  tokens_after INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  reverted_at BIGINT
);

ALTER TABLE memory_compaction_runs ADD COLUMN IF NOT EXISTS after_snapshots JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE memory_compaction_runs ADD COLUMN IF NOT EXISTS demoted_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE memory_compaction_runs ADD COLUMN IF NOT EXISTS counts JSONB NOT NULL DEFAULT '{}'::jsonb;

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
       AND c.relname = 'idx_memory_compaction_runs_scope_lookup'
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_memory_compaction_runs_scope_lookup
  ON memory_compaction_runs (user_id, scope_type, scope_id, created_at DESC);
