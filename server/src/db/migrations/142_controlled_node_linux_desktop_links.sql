-- imcodes:no-transaction
-- Distinguish Linux x64 Headless Edition vs Remote Desktop Edition on
-- controlled-node enrollment tickets and durable remote-install links while
-- preserving rolling-upgrade compatibility with existing headless indexes.

ALTER TABLE controlled_node_enrollments_v2
  ADD COLUMN IF NOT EXISTS with_remote_desktop BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS encrypted_desktop_ticket TEXT;

COMMENT ON COLUMN controlled_node_enrollments_v2.with_remote_desktop IS
  'Linux x64 edition selection: TRUE when installing with Remote Desktop worker, FALSE for headless.';
COMMENT ON COLUMN controlled_node_enrollments_v2.encrypted_desktop_ticket IS
  'AES-GCM encrypted raw bearer for Linux x64 Remote Desktop Edition durable remote links (ungrouped or grouped).';

ALTER TABLE controlled_node_enrollments_v2
  DROP CONSTRAINT IF EXISTS controlled_node_enrollments_v2_stable_ticket_shape;

ALTER TABLE controlled_node_enrollments_v2
  ADD CONSTRAINT controlled_node_enrollments_v2_stable_ticket_shape
  CHECK (
    (
      encrypted_ticket IS NULL
      AND encrypted_group_ticket IS NULL
      AND encrypted_desktop_ticket IS NULL
      AND ticket_expires_at IS NOT NULL
    )
    OR (
      encrypted_ticket IS NOT NULL
      AND encrypted_group_ticket IS NULL
      AND encrypted_desktop_ticket IS NULL
      AND delivery = 'remote_link'
      AND ticket_expires_at IS NULL
      AND stable_remote_binding_team_key IS NULL
      AND with_remote_desktop = FALSE
    )
    OR (
      encrypted_ticket IS NULL
      AND encrypted_group_ticket IS NOT NULL
      AND encrypted_desktop_ticket IS NULL
      AND delivery = 'remote_link'
      AND ticket_expires_at IS NULL
      AND stable_remote_binding_team_key IS NOT NULL
      AND length(stable_remote_binding_team_key) > 0
      AND with_remote_desktop = FALSE
    )
    OR (
      encrypted_ticket IS NULL
      AND encrypted_group_ticket IS NULL
      AND encrypted_desktop_ticket IS NOT NULL
      AND delivery = 'remote_link'
      AND ticket_expires_at IS NULL
      AND with_remote_desktop = TRUE
      AND (stable_remote_binding_team_key IS NULL OR length(stable_remote_binding_team_key) > 0)
    )
  ) NOT VALID;

ALTER TABLE controlled_node_enrollments_v2
  VALIDATE CONSTRAINT controlled_node_enrollments_v2_stable_ticket_shape;

-- Drop ONLY an INVALID interrupted concurrent build of the new desktop index so retries recover cleanly.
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
       AND c.relname = 'idx_enrollments_v2_stable_remote_desktop_binding'
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_enrollments_v2_stable_remote_desktop_binding
  ON controlled_node_enrollments_v2
    (owner_user_id, os, arch, (COALESCE(host_server_id, '')), (COALESCE(stable_remote_binding_team_key, '')))
  WHERE delivery = 'remote_link'
    AND revoked_at IS NULL
    AND encrypted_desktop_ticket IS NOT NULL;
