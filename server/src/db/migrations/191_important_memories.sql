-- imcodes:no-transaction
-- 191_important_memories.sql
-- Cloud-authoritative 3-tier Important Memory (`user` | `org_unit` | `project`)
-- plus per-scope revision / compaction lease table for future async consolidation.

CREATE TABLE IF NOT EXISTS important_memories (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('user', 'org_unit', 'project')),
  scope_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'other',
  topic_key TEXT,
  tier TEXT NOT NULL DEFAULT 'always' CHECK (tier IN ('always', 'on_demand')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived', 'superseded', 'trashed')),
  locked BOOLEAN NOT NULL DEFAULT FALSE,
  authority TEXT NOT NULL DEFAULT 'user_explicit'
    CHECK (authority IN ('user_locked', 'user_explicit', 'agent_inferred')),
  expires_at BIGINT,
  source_doc_id TEXT,
  source_doc_version INTEGER,
  source_doc_sha256 TEXT,
  superseded_by_id TEXT,
  conflict_group_id TEXT,
  legacy_source_id TEXT,
  hit_count INTEGER NOT NULL DEFAULT 0,
  last_hit_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  trashed_at BIGINT
);

CREATE TABLE IF NOT EXISTS important_memory_scopes (
  user_id TEXT NOT NULL,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('user', 'org_unit', 'project')),
  scope_id TEXT NOT NULL DEFAULT '',
  revision BIGINT NOT NULL DEFAULT 0,
  dirty_count INTEGER NOT NULL DEFAULT 0,
  last_compacted_at BIGINT,
  lease_owner TEXT,
  lease_expires_at BIGINT,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (user_id, scope_type, scope_id)
);

-- Drop ONLY invalid interrupted concurrent builds so retries recover cleanly.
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
         'idx_important_memories_active_topic',
         'idx_important_memories_legacy_source',
         'idx_important_memories_scope_lookup',
         'idx_important_memories_source_doc'
       )
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_important_memories_active_topic
  ON important_memories (user_id, scope_type, scope_id, topic_key)
  WHERE topic_key IS NOT NULL AND status = 'active';

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_important_memories_legacy_source
  ON important_memories (user_id, scope_type, scope_id, legacy_source_id)
  WHERE legacy_source_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_important_memories_scope_lookup
  ON important_memories (user_id, scope_type, scope_id, status, tier, updated_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_important_memories_source_doc
  ON important_memories (user_id, source_doc_id)
  WHERE source_doc_id IS NOT NULL;
