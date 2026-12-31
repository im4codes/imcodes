-- imcodes:no-transaction
-- 183_org_units.sql
-- Recursive organization unit tree and target bindings for multi-level inherited identity.

CREATE TABLE IF NOT EXISTS org_units (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  parent_id         TEXT REFERENCES org_units(id) ON DELETE SET NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('group', 'subsidiary', 'division', 'department', 'team', 'custom')),
  name              TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  icon              TEXT CHECK (icon IS NULL OR char_length(icon) <= 32),
  sort_order        INTEGER NOT NULL DEFAULT 0,
  head_server_id    TEXT,
  head_session_key  TEXT,
  identity_content  TEXT NOT NULL DEFAULT '',
  identity_hash     TEXT NOT NULL DEFAULT '',
  identity_revision INTEGER NOT NULL DEFAULT 1,
  created_at        BIGINT NOT NULL,
  updated_at        BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS org_unit_state (
  user_id    TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  version    BIGINT NOT NULL DEFAULT 1,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS org_unit_bindings (
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL CHECK (target_type IN ('project', 'session')),
  target_key  TEXT NOT NULL CHECK (char_length(target_key) BETWEEN 1 AND 512),
  unit_id     TEXT NOT NULL REFERENCES org_units(id) ON DELETE CASCADE,
  updated_at  BIGINT NOT NULL,
  PRIMARY KEY (user_id, target_type, target_key)
);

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
         'idx_org_units_user_parent_order',
         'idx_org_unit_bindings_user_unit',
         'idx_org_units_user_head'
       )
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_org_units_user_parent_order
  ON org_units (user_id, parent_id, sort_order);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_org_unit_bindings_user_unit
  ON org_unit_bindings (user_id, unit_id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_org_units_user_head
  ON org_units (user_id, head_server_id, head_session_key)
  WHERE head_server_id IS NOT NULL AND head_session_key IS NOT NULL;

-- Persist daemon-reported canonical repository keys ('' = known none, NULL = unknown)
-- so cross-pod Quick-Collab subtree authorization applies consistent precedence.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS canonical_project_key TEXT;
