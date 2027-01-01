-- imcodes:no-transaction
-- 192_knowledge_mounts.sql
-- Cloud-authoritative 3-layer Knowledge Base / Cloud Docs mounting
-- (`user` -> `org_unit` ancestor chain -> `project`) plus per-scope
-- `inherit_user_mounts` preference toggle.

CREATE TABLE IF NOT EXISTS knowledge_mounts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('user', 'org_unit', 'project')),
  scope_id TEXT NOT NULL DEFAULT '',
  target_type TEXT NOT NULL CHECK (target_type IN ('cloud_doc', 'cloud_folder')),
  target_id TEXT NOT NULL,
  mount_mode TEXT NOT NULL DEFAULT 'active' CHECK (mount_mode IN ('active', 'exclude')),
  note TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (user_id, scope_type, scope_id, target_type, target_id)
);

CREATE TABLE IF NOT EXISTS knowledge_scope_prefs (
  user_id TEXT NOT NULL,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('user', 'org_unit', 'project')),
  scope_id TEXT NOT NULL DEFAULT '',
  inherit_user_mounts BOOLEAN NOT NULL DEFAULT TRUE,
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
         'idx_knowledge_mounts_scope_lookup',
         'idx_knowledge_mounts_target_lookup'
       )
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_knowledge_mounts_scope_lookup
  ON knowledge_mounts (user_id, scope_type, scope_id, mount_mode, updated_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_knowledge_mounts_target_lookup
  ON knowledge_mounts (user_id, target_type, target_id);
