-- Make install_command downloads unlimited during their 10-year lifetime
-- and allow enrollment tickets/links/commands to optionally auto-assign
-- newly enrolled controlled nodes to an authorized machine group.

UPDATE controlled_node_enrollments_v2
   SET max_consumes = NULL
 WHERE delivery = 'install_command'
   AND max_consumes IS NOT NULL;

ALTER TABLE controlled_node_enrollments_v2
  ADD COLUMN IF NOT EXISTS target_team_id TEXT REFERENCES teams(id) ON DELETE SET NULL;

-- Non-FK deduplication key and encrypted ticket column for grouped stable
-- remote_link bindings. Kept separate from encrypted_ticket and the baseline
-- idx_enrollments_v2_stable_remote_binding so:
--   1. Rolling-upgrade old replicas continue using the unchanged 4-column
--      idx_enrollments_v2_stable_remote_binding for ungrouped links.
--   2. ON DELETE SET NULL when a target team is deleted never collides with
--      native ungrouped links or other deleted-group links.
ALTER TABLE controlled_node_enrollments_v2
  ADD COLUMN IF NOT EXISTS stable_remote_binding_team_key TEXT;

ALTER TABLE controlled_node_enrollments_v2
  ADD COLUMN IF NOT EXISTS encrypted_group_ticket TEXT;

ALTER TABLE controlled_node_enrollments_v2
  DROP CONSTRAINT IF EXISTS controlled_node_enrollments_v2_stable_ticket_shape;

ALTER TABLE controlled_node_enrollments_v2
  ADD CONSTRAINT controlled_node_enrollments_v2_stable_ticket_shape
  CHECK (
    (encrypted_ticket IS NULL AND encrypted_group_ticket IS NULL AND ticket_expires_at IS NOT NULL)
    OR (
      encrypted_ticket IS NOT NULL
      AND encrypted_group_ticket IS NULL
      AND delivery = 'remote_link'
      AND ticket_expires_at IS NULL
      AND stable_remote_binding_team_key IS NULL
    )
    OR (
      encrypted_ticket IS NULL
      AND encrypted_group_ticket IS NOT NULL
      AND delivery = 'remote_link'
      AND ticket_expires_at IS NULL
      AND stable_remote_binding_team_key IS NOT NULL
      AND length(stable_remote_binding_team_key) > 0
    )
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_enrollments_v2_stable_remote_group_binding
  ON controlled_node_enrollments_v2
    (owner_user_id, os, arch, (COALESCE(host_server_id, '')), stable_remote_binding_team_key)
  WHERE delivery = 'remote_link'
    AND revoked_at IS NULL
    AND encrypted_group_ticket IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_enrollments_v2_target_team_id
  ON controlled_node_enrollments_v2 (target_team_id)
  WHERE target_team_id IS NOT NULL;

COMMENT ON COLUMN controlled_node_enrollments_v2.target_team_id IS
  'Optional team/group ID to automatically bind newly enrolled nodes into (NULL if ungrouped or if target group was deleted).';
COMMENT ON COLUMN controlled_node_enrollments_v2.stable_remote_binding_team_key IS
  'Non-FK deduplication key (NULL for ungrouped/non-remote_link, original teamId for grouped remote_link); prevents FK ON DELETE SET NULL collisions while keeping the baseline 4-col index intact.';
COMMENT ON COLUMN controlled_node_enrollments_v2.encrypted_group_ticket IS
  'AES-GCM encrypted raw bearer for grouped stable remote links; NULL for ungrouped and non-remote_link rows.';
