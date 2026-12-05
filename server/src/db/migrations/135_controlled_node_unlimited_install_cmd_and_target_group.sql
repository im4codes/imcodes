-- imcodes:no-transaction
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
  ) NOT VALID;

ALTER TABLE controlled_node_enrollments_v2
  VALIDATE CONSTRAINT controlled_node_enrollments_v2_stable_ticket_shape;

-- If a prior interrupted `CREATE INDEX CONCURRENTLY` left either index INVALID in
-- pg_index, `CREATE INDEX CONCURRENTLY IF NOT EXISTS` would skip by name and leave
-- ON CONFLICT / queries broken on retry. Drop only INVALID indexes here so healthy
-- indexes stay intact while interrupted retries recover cleanly.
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
         'idx_enrollments_v2_stable_remote_group_binding',
         'idx_enrollments_v2_target_team_id'
       )
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_enrollments_v2_stable_remote_group_binding
  ON controlled_node_enrollments_v2
    (owner_user_id, os, arch, (COALESCE(host_server_id, '')), stable_remote_binding_team_key)
  WHERE delivery = 'remote_link'
    AND revoked_at IS NULL
    AND encrypted_group_ticket IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_enrollments_v2_target_team_id
  ON controlled_node_enrollments_v2 (target_team_id)
  WHERE target_team_id IS NOT NULL;

-- Normalize install_command max_consumes even when a rolling-upgrade older replica
-- still passes legacy finite limit (500) during a mixed-version deployment.
CREATE OR REPLACE FUNCTION controlled_node_enrollments_v2_normalize_install_cmd()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.delivery = 'install_command' AND NEW.max_consumes IS NOT NULL THEN
    NEW.max_consumes := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enrollments_v2_install_cmd_unlimited ON controlled_node_enrollments_v2;
CREATE TRIGGER trg_enrollments_v2_install_cmd_unlimited
  BEFORE INSERT ON controlled_node_enrollments_v2
  FOR EACH ROW
  EXECUTE FUNCTION controlled_node_enrollments_v2_normalize_install_cmd();

-- Prevent an older replica (that does not read target_team_id during /v2/redeem)
-- from permanently claiming a grouped enrollment without binding machine_groups.
-- Updated replicas set transaction-local GUC `imcodes.enroll_v2_target_group_redeem = 'on'`.
CREATE OR REPLACE FUNCTION controlled_node_enrollment_installs_guard_target_group()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  parent_target_team_id TEXT;
BEGIN
  SELECT target_team_id
    INTO parent_target_team_id
    FROM controlled_node_enrollments_v2
   WHERE id = NEW.enrollment_id;

  IF parent_target_team_id IS NOT NULL
     AND COALESCE(current_setting('imcodes.enroll_v2_target_group_redeem', true), '') <> 'on' THEN
    RAISE EXCEPTION 'controlled_node_target_group_redeem_unsupported_on_legacy_replica'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enroll_installs_require_group_redeem_support ON controlled_node_enrollment_installs;
CREATE TRIGGER trg_enroll_installs_require_group_redeem_support
  BEFORE INSERT ON controlled_node_enrollment_installs
  FOR EACH ROW
  EXECUTE FUNCTION controlled_node_enrollment_installs_guard_target_group();

COMMENT ON COLUMN controlled_node_enrollments_v2.target_team_id IS
  'Optional team/group ID to automatically bind newly enrolled nodes into (NULL if ungrouped or if target group was deleted).';
COMMENT ON COLUMN controlled_node_enrollments_v2.stable_remote_binding_team_key IS
  'Non-FK deduplication key (NULL for ungrouped/non-remote_link, original teamId for grouped remote_link); prevents FK ON DELETE SET NULL collisions while keeping the baseline 4-col index intact.';
COMMENT ON COLUMN controlled_node_enrollments_v2.encrypted_group_ticket IS
  'AES-GCM encrypted raw bearer for grouped stable remote links; NULL for ungrouped and non-remote_link rows.';

-- Two-stage rollout state: keep grouped ticket minting fail-closed (while ungrouped
-- installs remain compatible across mixed old/new replicas) until all redeem replicas
-- are upgraded to support target_team_id.
CREATE TABLE IF NOT EXISTS controlled_node_rollout_state (
  id                         INTEGER PRIMARY KEY CHECK (id = 1),
  target_group_redeem_ready  BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at                 BIGINT NOT NULL
);

INSERT INTO controlled_node_rollout_state (id, target_group_redeem_ready, updated_at)
VALUES (1, FALSE, 0)
ON CONFLICT (id) DO NOTHING;
