-- Preserve shared team, collaborative-sharing audit, and control-plane attribution rows when a user is deleted
-- by making attribution columns nullable (where needed) and converting FKs to ON DELETE SET NULL.

ALTER TABLE team_invites ALTER COLUMN invited_by DROP NOT NULL;
ALTER TABLE shared_context_workspaces ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE shared_context_repository_aliases ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE shared_project_enrollments ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE shared_project_members ALTER COLUMN added_by DROP NOT NULL;
ALTER TABLE shared_scope_policy_overrides ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE shared_context_documents ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE shared_context_document_versions ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE shared_context_document_bindings ALTER COLUMN created_by DROP NOT NULL;

DO $$
DECLARE
  spec RECORD;
  existing_con TEXT;
BEGIN
  FOR spec IN
    SELECT * FROM (VALUES
      ('servers', 'bound_with_key_id', 'api_keys', 'servers_bound_with_key_id_fkey'),
      ('team_invites', 'invited_by', 'users', 'team_invites_invited_by_fkey'),
      ('shared_context_workspaces', 'created_by', 'users', 'shared_context_workspaces_created_by_fkey'),
      ('shared_context_repository_aliases', 'created_by', 'users', 'shared_context_repository_aliases_created_by_fkey'),
      ('shared_project_enrollments', 'created_by', 'users', 'shared_project_enrollments_created_by_fkey'),
      ('shared_project_members', 'added_by', 'users', 'shared_project_members_added_by_fkey'),
      ('shared_scope_policy_overrides', 'created_by', 'users', 'shared_scope_policy_overrides_created_by_fkey'),
      ('shared_context_documents', 'created_by', 'users', 'shared_context_documents_created_by_fkey'),
      ('shared_context_document_versions', 'created_by', 'users', 'shared_context_document_versions_created_by_fkey'),
      ('shared_context_document_bindings', 'created_by', 'users', 'shared_context_document_bindings_created_by_fkey'),
      ('share_audit_events', 'actor_user_id', 'users', 'share_audit_events_actor_user_id_fkey'),
      ('share_audit_events', 'target_user_id', 'users', 'share_audit_events_target_user_id_fkey'),
      ('discussion_orchestration_runs', 'created_by_user_id', 'users', 'discussion_orchestration_runs_created_by_user_id_fkey')
    ) AS t(tbl, col, ref_tbl, target_fk_name)
  LOOP
    FOR existing_con IN
      SELECT c.conname
        FROM pg_constraint c
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
       WHERE c.conrelid = to_regclass(spec.tbl)
         AND c.contype = 'f'
         AND c.confrelid = to_regclass(spec.ref_tbl)
         AND a.attname = spec.col
         AND c.confdeltype <> 'n'
    LOOP
      EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I', spec.tbl, existing_con);
    END LOOP;

    IF NOT EXISTS (
      SELECT 1
        FROM pg_constraint c
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
       WHERE c.conrelid = to_regclass(spec.tbl)
         AND c.contype = 'f'
         AND c.confrelid = to_regclass(spec.ref_tbl)
         AND a.attname = spec.col
         AND c.confdeltype = 'n'
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %I(id) ON DELETE SET NULL NOT VALID',
        spec.tbl,
        spec.target_fk_name,
        spec.col,
        spec.ref_tbl
      );
    END IF;
  END LOOP;

  -- Allow actor_user_id to become NULL on historical share_audit_events after user deletion
  -- while still requiring actor_user_id IS NULL whenever actor_kind = 'system'.
  FOR existing_con IN
    SELECT c.conname
      FROM pg_constraint c
     WHERE c.conrelid = to_regclass('share_audit_events')
       AND c.contype = 'c'
       AND c.conname <> 'share_audit_events_actor_check'
       AND pg_get_constraintdef(c.oid) LIKE '%actor_user_id%'
  LOOP
    EXECUTE format('ALTER TABLE share_audit_events DROP CONSTRAINT IF EXISTS %I', existing_con);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint c
     WHERE c.conrelid = to_regclass('share_audit_events')
       AND c.conname = 'share_audit_events_actor_check'
  ) THEN
    ALTER TABLE share_audit_events
      ADD CONSTRAINT share_audit_events_actor_check
      CHECK ((actor_kind = 'system' AND actor_user_id IS NULL) OR actor_kind = 'user')
      NOT VALID;
  END IF;
END $$;
