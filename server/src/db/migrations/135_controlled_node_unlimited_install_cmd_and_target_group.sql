-- Make install_command downloads unlimited during their 10-year lifetime
-- and allow enrollment tickets/links/commands to optionally auto-assign
-- newly enrolled controlled nodes to an authorized machine group.

UPDATE controlled_node_enrollments_v2
   SET max_consumes = NULL
 WHERE delivery = 'install_command'
   AND max_consumes IS NOT NULL;

ALTER TABLE controlled_node_enrollments_v2
  ADD COLUMN IF NOT EXISTS target_team_id TEXT REFERENCES teams(id) ON DELETE SET NULL;

-- Non-FK deduplication key for stable remote_link bindings. Kept independent
-- from target_team_id so ON DELETE SET NULL when a target team is deleted
-- never causes a unique-index collision with a native ungrouped remote_link
-- or with another deleted-group remote_link.
ALTER TABLE controlled_node_enrollments_v2
  ADD COLUMN IF NOT EXISTS stable_remote_binding_team_key TEXT;

UPDATE controlled_node_enrollments_v2
   SET stable_remote_binding_team_key = COALESCE(target_team_id, '')
 WHERE delivery = 'remote_link'
   AND stable_remote_binding_team_key IS NULL;

DROP INDEX IF EXISTS idx_enrollments_v2_stable_remote_binding;

CREATE UNIQUE INDEX IF NOT EXISTS idx_enrollments_v2_stable_remote_binding
  ON controlled_node_enrollments_v2
    (owner_user_id, os, arch, (COALESCE(host_server_id, '')), (COALESCE(stable_remote_binding_team_key, '')))
  WHERE delivery = 'remote_link'
    AND revoked_at IS NULL
    AND encrypted_ticket IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_enrollments_v2_target_team_id
  ON controlled_node_enrollments_v2 (target_team_id)
  WHERE target_team_id IS NOT NULL;

COMMENT ON COLUMN controlled_node_enrollments_v2.target_team_id IS
  'Optional team/group ID to automatically bind newly enrolled nodes into (NULL if ungrouped or if target group was deleted).';
COMMENT ON COLUMN controlled_node_enrollments_v2.stable_remote_binding_team_key IS
  'Non-FK deduplication key (empty string for ungrouped, original teamId for grouped) for stable remote_link uniqueness; prevents FK ON DELETE SET NULL collisions.';
