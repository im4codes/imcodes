-- 162_machine_admission_epochs.sql
-- Monotonic per-scope authority version table backing cross-pod machine admission cache coherency.
-- PostgreSQL AFTER triggers bump the affected scope_key rows (in sorted order to avoid deadlocks)
-- and emit transactional pg_notify inside the exact same transaction as every business write,
-- so rollback reverts both and a failed epoch update rolls back the permission mutation.
-- Readers verify the cached epoch sum inside the existing machine_exec_audit intent INSERT ... RETURNING.

CREATE TABLE IF NOT EXISTS machine_admission_epochs (
  scope_key  TEXT PRIMARY KEY,
  epoch      BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL
);

INSERT INTO machine_admission_epochs (scope_key, epoch, updated_at)
VALUES ('__global__', 0, (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint)
ON CONFLICT (scope_key) DO NOTHING;

-- Helper: atomically bump deduplicated, sorted scope_key rows and emit transactional pg_notify.
CREATE OR REPLACE FUNCTION bump_machine_admission_epochs(
  p_keys TEXT[],
  p_reason TEXT,
  p_notify_all BOOLEAN DEFAULT FALSE
) RETURNS VOID AS $$
DECLARE
  v_keys TEXT[];
  v_server_ids TEXT[];
  v_user_ids TEXT[];
  v_payload TEXT;
  v_now BIGINT;
BEGIN
  SELECT COALESCE(array_agg(DISTINCT k ORDER BY k), ARRAY[]::TEXT[])
    INTO v_keys
    FROM unnest(p_keys) AS k
   WHERE k IS NOT NULL AND k <> '';

  IF p_notify_all AND NOT ('__global__' = ANY(v_keys)) THEN
    v_keys := array_append(v_keys, '__global__');
    SELECT COALESCE(array_agg(DISTINCT k ORDER BY k), ARRAY[]::TEXT[])
      INTO v_keys
      FROM unnest(v_keys) AS k;
  END IF;

  IF array_length(v_keys, 1) IS NULL THEN
    RETURN;
  END IF;

  v_now := (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint;

  INSERT INTO machine_admission_epochs (scope_key, epoch, updated_at)
  SELECT k, 1, v_now
    FROM unnest(v_keys) AS k
  ON CONFLICT (scope_key) DO UPDATE
    SET epoch = machine_admission_epochs.epoch + 1,
        updated_at = EXCLUDED.updated_at;

  IF p_notify_all OR ('__global__' = ANY(v_keys)) THEN
    v_payload := json_build_object(
      'originPodId', 'pg_trigger',
      'ts', v_now,
      'all', TRUE,
      'reason', p_reason
    )::text;
  ELSE
    SELECT COALESCE(array_agg(substring(k FROM 8) ORDER BY k), ARRAY[]::TEXT[])
      INTO v_server_ids
      FROM unnest(v_keys) AS k
     WHERE k LIKE 'server:%';
    SELECT COALESCE(array_agg(substring(k FROM 6) ORDER BY k), ARRAY[]::TEXT[])
      INTO v_user_ids
      FROM unnest(v_keys) AS k
     WHERE k LIKE 'user:%';
    v_payload := json_build_object(
      'originPodId', 'pg_trigger',
      'ts', v_now,
      'serverIds', v_server_ids,
      'userIds', v_user_ids,
      'reason', p_reason
    )::text;
    IF octet_length(v_payload) >= 8000 THEN
      v_payload := json_build_object(
        'originPodId', 'pg_trigger',
        'ts', v_now,
        'all', TRUE,
        'reason', p_reason
      )::text;
    END IF;
  END IF;

  PERFORM pg_notify('imcodes_machine_admission_cache', v_payload);
END;
$$ LANGUAGE plpgsql;

-- 1. servers: INSERT / DELETE / permission-relevant UPDATE (heartbeats & status updates do NOT fire!).
CREATE OR REPLACE FUNCTION trg_machine_admission_servers() RETURNS TRIGGER AS $$
DECLARE
  v_keys TEXT[] := ARRAY[]::TEXT[];
  v_child_ids TEXT[];
BEGIN
  IF TG_OP = 'INSERT' OR TG_OP = 'UPDATE' THEN
    v_keys := v_keys || ARRAY['server:' || NEW.id, 'user:' || NEW.user_id];
    IF NEW.host_server_id IS NOT NULL THEN
      v_keys := v_keys || ARRAY['server:' || NEW.host_server_id];
    END IF;
  END IF;
  IF TG_OP = 'DELETE' OR TG_OP = 'UPDATE' THEN
    v_keys := v_keys || ARRAY['server:' || OLD.id, 'user:' || OLD.user_id];
    IF OLD.host_server_id IS NOT NULL THEN
      v_keys := v_keys || ARRAY['server:' || OLD.host_server_id];
    END IF;
  END IF;
  -- Include any controlled nodes linked to a changed host server.
  IF TG_OP <> 'INSERT' THEN
    SELECT COALESCE(array_agg('server:' || s.id), ARRAY[]::TEXT[])
      INTO v_child_ids
      FROM servers s
     WHERE s.host_server_id = OLD.id;
    v_keys := v_keys || v_child_ids;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    SELECT COALESCE(array_agg('server:' || s.id), ARRAY[]::TEXT[])
      INTO v_child_ids
      FROM servers s
     WHERE s.host_server_id = NEW.id;
    v_keys := v_keys || v_child_ids;
  END IF;

  PERFORM bump_machine_admission_epochs(v_keys, 'server_change', FALSE);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_mae_servers_ins_del ON servers;
CREATE TRIGGER trg_mae_servers_ins_del
  AFTER INSERT OR DELETE ON servers
  FOR EACH ROW EXECUTE FUNCTION trg_machine_admission_servers();

DROP TRIGGER IF EXISTS trg_mae_servers_upd ON servers;
CREATE TRIGGER trg_mae_servers_upd
  AFTER UPDATE ON servers
  FOR EACH ROW
  WHEN (
    OLD.user_id IS DISTINCT FROM NEW.user_id
    OR OLD.team_id IS DISTINCT FROM NEW.team_id
    OR OLD.token_hash IS DISTINCT FROM NEW.token_hash
    OR OLD.node_role IS DISTINCT FROM NEW.node_role
    OR OLD.node_id IS DISTINCT FROM NEW.node_id
    OR OLD.revoked_at IS DISTINCT FROM NEW.revoked_at
    OR OLD.exec_enabled IS DISTINCT FROM NEW.exec_enabled
    OR OLD.host_server_id IS DISTINCT FROM NEW.host_server_id
    OR OLD.cli_control_enabled IS DISTINCT FROM NEW.cli_control_enabled
    OR OLD.cli_control_team_ids IS DISTINCT FROM NEW.cli_control_team_ids
    OR OLD.cli_control_auto_unlock_enabled IS DISTINCT FROM NEW.cli_control_auto_unlock_enabled
  )
  EXECUTE FUNCTION trg_machine_admission_servers();

-- 2. server_shares / session_shares / sub_session_shares
CREATE OR REPLACE FUNCTION trg_machine_admission_shares() RETURNS TRIGGER AS $$
DECLARE
  v_keys TEXT[] := ARRAY[]::TEXT[];
BEGIN
  IF TG_OP = 'INSERT' OR TG_OP = 'UPDATE' THEN
    v_keys := v_keys || ARRAY['server:' || NEW.server_id, 'user:' || NEW.target_user_id];
  END IF;
  IF TG_OP = 'DELETE' OR TG_OP = 'UPDATE' THEN
    v_keys := v_keys || ARRAY['server:' || OLD.server_id, 'user:' || OLD.target_user_id];
  END IF;
  PERFORM bump_machine_admission_epochs(v_keys, 'share', FALSE);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_mae_server_shares ON server_shares;
CREATE TRIGGER trg_mae_server_shares
  AFTER INSERT OR UPDATE OR DELETE ON server_shares
  FOR EACH ROW EXECUTE FUNCTION trg_machine_admission_shares();

DROP TRIGGER IF EXISTS trg_mae_session_shares ON session_shares;
CREATE TRIGGER trg_mae_session_shares
  AFTER INSERT OR UPDATE OR DELETE ON session_shares
  FOR EACH ROW EXECUTE FUNCTION trg_machine_admission_shares();

DROP TRIGGER IF EXISTS trg_mae_sub_session_shares ON sub_session_shares;
CREATE TRIGGER trg_mae_sub_session_shares
  AFTER INSERT OR UPDATE OR DELETE ON sub_session_shares
  FOR EACH ROW EXECUTE FUNCTION trg_machine_admission_shares();

-- 3. server_private_device_blocks
CREATE OR REPLACE FUNCTION trg_machine_admission_private_device_blocks() RETURNS TRIGGER AS $$
DECLARE
  v_keys TEXT[] := ARRAY[]::TEXT[];
BEGIN
  IF TG_OP = 'INSERT' OR TG_OP = 'UPDATE' THEN
    v_keys := v_keys || ARRAY['server:' || NEW.server_id, 'user:' || NEW.user_id];
  END IF;
  IF TG_OP = 'DELETE' OR TG_OP = 'UPDATE' THEN
    v_keys := v_keys || ARRAY['server:' || OLD.server_id, 'user:' || OLD.user_id];
  END IF;
  PERFORM bump_machine_admission_epochs(v_keys, 'private_device_policy', FALSE);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_mae_private_device_blocks ON server_private_device_blocks;
CREATE TRIGGER trg_mae_private_device_blocks
  AFTER INSERT OR UPDATE OR DELETE ON server_private_device_blocks
  FOR EACH ROW EXECUTE FUNCTION trg_machine_admission_private_device_blocks();

-- 4. machine_groups (bump global so team-scoped CLI policies & shared hosts invalidate atomically)
CREATE OR REPLACE FUNCTION trg_machine_admission_machine_groups() RETURNS TRIGGER AS $$
DECLARE
  v_keys TEXT[] := ARRAY['__global__'];
BEGIN
  IF TG_OP = 'INSERT' OR TG_OP = 'UPDATE' THEN
    v_keys := v_keys || ARRAY['server:' || NEW.server_id];
  END IF;
  IF TG_OP = 'DELETE' OR TG_OP = 'UPDATE' THEN
    v_keys := v_keys || ARRAY['server:' || OLD.server_id];
  END IF;
  PERFORM bump_machine_admission_epochs(v_keys, 'machine_group', TRUE);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_mae_machine_groups ON machine_groups;
CREATE TRIGGER trg_mae_machine_groups
  AFTER INSERT OR UPDATE OR DELETE ON machine_groups
  FOR EACH ROW EXECUTE FUNCTION trg_machine_admission_machine_groups();

-- 5. teams & team_members (bump global so solo-owner CLI mode and group grants invalidate atomically)
CREATE OR REPLACE FUNCTION trg_machine_admission_teams() RETURNS TRIGGER AS $$
BEGIN
  PERFORM bump_machine_admission_epochs(ARRAY['__global__'], 'team', TRUE);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_mae_teams ON teams;
CREATE TRIGGER trg_mae_teams
  AFTER INSERT OR UPDATE OR DELETE ON teams
  FOR EACH ROW EXECUTE FUNCTION trg_machine_admission_teams();

DROP TRIGGER IF EXISTS trg_mae_team_members ON team_members;
CREATE TRIGGER trg_mae_team_members
  AFTER INSERT OR UPDATE OR DELETE ON team_members
  FOR EACH ROW EXECUTE FUNCTION trg_machine_admission_teams();

-- 6. users: only account status / admin / sessions_valid_after changes fire (never badge_count etc.)
CREATE OR REPLACE FUNCTION trg_machine_admission_users() RETURNS TRIGGER AS $$
DECLARE
  v_keys TEXT[] := ARRAY['__global__'];
BEGIN
  IF TG_OP = 'DELETE' OR TG_OP = 'UPDATE' THEN
    v_keys := v_keys || ARRAY['user:' || OLD.id];
  END IF;
  IF TG_OP = 'UPDATE' THEN
    v_keys := v_keys || ARRAY['user:' || NEW.id];
  END IF;
  PERFORM bump_machine_admission_epochs(v_keys, 'account_status', TRUE);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_mae_users_del ON users;
CREATE TRIGGER trg_mae_users_del
  AFTER DELETE ON users
  FOR EACH ROW EXECUTE FUNCTION trg_machine_admission_users();

DROP TRIGGER IF EXISTS trg_mae_users_upd ON users;
CREATE TRIGGER trg_mae_users_upd
  AFTER UPDATE ON users
  FOR EACH ROW
  WHEN (
    OLD.status IS DISTINCT FROM NEW.status
    OR OLD.is_admin IS DISTINCT FROM NEW.is_admin
    OR OLD.sessions_valid_after IS DISTINCT FROM NEW.sessions_valid_after
  )
  EXECUTE FUNCTION trg_machine_admission_users();

-- 7. sessions: only project_name / server_id changes fire (never state/updated_at churn)
CREATE OR REPLACE FUNCTION trg_machine_admission_sessions() RETURNS TRIGGER AS $$
DECLARE
  v_keys TEXT[] := ARRAY[]::TEXT[];
BEGIN
  IF TG_OP = 'DELETE' OR TG_OP = 'UPDATE' THEN
    v_keys := v_keys || ARRAY['server:' || OLD.server_id];
  END IF;
  IF TG_OP = 'UPDATE' THEN
    v_keys := v_keys || ARRAY['server:' || NEW.server_id];
  END IF;
  PERFORM bump_machine_admission_epochs(v_keys, 'session_change', FALSE);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_mae_sessions_del ON sessions;
CREATE TRIGGER trg_mae_sessions_del
  AFTER DELETE ON sessions
  FOR EACH ROW EXECUTE FUNCTION trg_machine_admission_sessions();

DROP TRIGGER IF EXISTS trg_mae_sessions_upd ON sessions;
CREATE TRIGGER trg_mae_sessions_upd
  AFTER UPDATE ON sessions
  FOR EACH ROW
  WHEN (
    OLD.project_name IS DISTINCT FROM NEW.project_name
    OR OLD.server_id IS DISTINCT FROM NEW.server_id
  )
  EXECUTE FUNCTION trg_machine_admission_sessions();

-- 8. VOLATILE post-INSERT epoch reader:
-- Under READ COMMITTED, `INSERT ... RETURNING (SELECT ...)` uses the snapshot taken when INSERT *started*,
-- missing revocations committed while INSERT waited on a lock/trigger.
-- In a VOLATILE PL/pgSQL function, separate SELECT statements executed *after* INSERT finishes each acquire
-- a fresh READ COMMITTED snapshot reflecting every commit completed before INSERT returned — in ONE round trip.
CREATE OR REPLACE FUNCTION record_machine_exec_intent_with_epochs(
  p_correlation_id TEXT,
  p_user_id TEXT,
  p_source_server_id TEXT,
  p_target_server_id TEXT,
  p_command_sha256 TEXT,
  p_command_length INTEGER,
  p_shell TEXT,
  p_now BIGINT,
  p_action TEXT,
  p_delegated_actor_user_id TEXT,
  p_access_source TEXT,
  p_admission_scope_keys TEXT[],
  p_auth_scope_keys TEXT[]
) RETURNS TABLE(admission_epoch BIGINT, auth_epoch BIGINT)
LANGUAGE plpgsql
VOLATILE
AS $$
DECLARE
  v_admission_epoch BIGINT;
  v_auth_epoch BIGINT;
BEGIN
  INSERT INTO machine_exec_audit
    (correlation_id, user_id, source_server_id, target_server_id,
     command_sha256, command_length, shell, outcome, created_at, updated_at,
     action, decision, delegated_actor_user_id, access_source)
  VALUES
    (p_correlation_id, p_user_id, p_source_server_id, p_target_server_id,
     p_command_sha256, p_command_length, p_shell, 'pending', p_now, p_now,
     p_action, 'allowed', p_delegated_actor_user_id, p_access_source);

  SELECT COALESCE(SUM(epoch), 0)::bigint
    INTO v_admission_epoch
    FROM machine_admission_epochs
   WHERE scope_key = ANY(p_admission_scope_keys);

  SELECT COALESCE(SUM(epoch), 0)::bigint
    INTO v_auth_epoch
    FROM machine_admission_epochs
   WHERE scope_key = ANY(p_auth_scope_keys);

  RETURN QUERY SELECT v_admission_epoch, v_auth_epoch;
END;
$$;
