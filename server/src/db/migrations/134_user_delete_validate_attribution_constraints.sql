-- imcodes:no-transaction
-- Validate each constraint added as NOT VALID in 133 in its own transaction so PostgreSQL
-- takes only SHARE UPDATE EXCLUSIVE per table (never blocking concurrent reads or writes)
-- and retries remain idempotent after any partial execution.

DO $$
DECLARE con_name TEXT;
BEGIN
  SELECT c.conname INTO con_name
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
   WHERE c.conrelid = to_regclass('servers')
     AND c.contype = 'f'
     AND c.confrelid = to_regclass('api_keys')
     AND a.attname = 'bound_with_key_id'
     AND c.confdeltype = 'n'
     AND NOT c.convalidated
   LIMIT 1;
  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', 'servers', con_name);
  END IF;
END $$;

DO $$
DECLARE con_name TEXT;
BEGIN
  SELECT c.conname INTO con_name
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
   WHERE c.conrelid = to_regclass('team_invites')
     AND c.contype = 'f'
     AND c.confrelid = to_regclass('users')
     AND a.attname = 'invited_by'
     AND c.confdeltype = 'n'
     AND NOT c.convalidated
   LIMIT 1;
  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', 'team_invites', con_name);
  END IF;
END $$;

DO $$
DECLARE con_name TEXT;
BEGIN
  SELECT c.conname INTO con_name
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
   WHERE c.conrelid = to_regclass('shared_context_workspaces')
     AND c.contype = 'f'
     AND c.confrelid = to_regclass('users')
     AND a.attname = 'created_by'
     AND c.confdeltype = 'n'
     AND NOT c.convalidated
   LIMIT 1;
  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', 'shared_context_workspaces', con_name);
  END IF;
END $$;

DO $$
DECLARE con_name TEXT;
BEGIN
  SELECT c.conname INTO con_name
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
   WHERE c.conrelid = to_regclass('shared_context_repository_aliases')
     AND c.contype = 'f'
     AND c.confrelid = to_regclass('users')
     AND a.attname = 'created_by'
     AND c.confdeltype = 'n'
     AND NOT c.convalidated
   LIMIT 1;
  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', 'shared_context_repository_aliases', con_name);
  END IF;
END $$;

DO $$
DECLARE con_name TEXT;
BEGIN
  SELECT c.conname INTO con_name
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
   WHERE c.conrelid = to_regclass('shared_project_enrollments')
     AND c.contype = 'f'
     AND c.confrelid = to_regclass('users')
     AND a.attname = 'created_by'
     AND c.confdeltype = 'n'
     AND NOT c.convalidated
   LIMIT 1;
  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', 'shared_project_enrollments', con_name);
  END IF;
END $$;

DO $$
DECLARE con_name TEXT;
BEGIN
  SELECT c.conname INTO con_name
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
   WHERE c.conrelid = to_regclass('shared_project_members')
     AND c.contype = 'f'
     AND c.confrelid = to_regclass('users')
     AND a.attname = 'added_by'
     AND c.confdeltype = 'n'
     AND NOT c.convalidated
   LIMIT 1;
  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', 'shared_project_members', con_name);
  END IF;
END $$;

DO $$
DECLARE con_name TEXT;
BEGIN
  SELECT c.conname INTO con_name
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
   WHERE c.conrelid = to_regclass('shared_scope_policy_overrides')
     AND c.contype = 'f'
     AND c.confrelid = to_regclass('users')
     AND a.attname = 'created_by'
     AND c.confdeltype = 'n'
     AND NOT c.convalidated
   LIMIT 1;
  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', 'shared_scope_policy_overrides', con_name);
  END IF;
END $$;

DO $$
DECLARE con_name TEXT;
BEGIN
  SELECT c.conname INTO con_name
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
   WHERE c.conrelid = to_regclass('shared_context_documents')
     AND c.contype = 'f'
     AND c.confrelid = to_regclass('users')
     AND a.attname = 'created_by'
     AND c.confdeltype = 'n'
     AND NOT c.convalidated
   LIMIT 1;
  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', 'shared_context_documents', con_name);
  END IF;
END $$;

DO $$
DECLARE con_name TEXT;
BEGIN
  SELECT c.conname INTO con_name
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
   WHERE c.conrelid = to_regclass('shared_context_document_versions')
     AND c.contype = 'f'
     AND c.confrelid = to_regclass('users')
     AND a.attname = 'created_by'
     AND c.confdeltype = 'n'
     AND NOT c.convalidated
   LIMIT 1;
  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', 'shared_context_document_versions', con_name);
  END IF;
END $$;

DO $$
DECLARE con_name TEXT;
BEGIN
  SELECT c.conname INTO con_name
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
   WHERE c.conrelid = to_regclass('shared_context_document_bindings')
     AND c.contype = 'f'
     AND c.confrelid = to_regclass('users')
     AND a.attname = 'created_by'
     AND c.confdeltype = 'n'
     AND NOT c.convalidated
   LIMIT 1;
  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', 'shared_context_document_bindings', con_name);
  END IF;
END $$;

DO $$
DECLARE con_name TEXT;
BEGIN
  SELECT c.conname INTO con_name
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
   WHERE c.conrelid = to_regclass('share_audit_events')
     AND c.contype = 'f'
     AND c.confrelid = to_regclass('users')
     AND a.attname = 'actor_user_id'
     AND c.confdeltype = 'n'
     AND NOT c.convalidated
   LIMIT 1;
  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', 'share_audit_events', con_name);
  END IF;
END $$;

DO $$
DECLARE con_name TEXT;
BEGIN
  SELECT c.conname INTO con_name
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
   WHERE c.conrelid = to_regclass('share_audit_events')
     AND c.contype = 'f'
     AND c.confrelid = to_regclass('users')
     AND a.attname = 'target_user_id'
     AND c.confdeltype = 'n'
     AND NOT c.convalidated
   LIMIT 1;
  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', 'share_audit_events', con_name);
  END IF;
END $$;

DO $$
DECLARE con_name TEXT;
BEGIN
  SELECT c.conname INTO con_name
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
   WHERE c.conrelid = to_regclass('discussion_orchestration_runs')
     AND c.contype = 'f'
     AND c.confrelid = to_regclass('users')
     AND a.attname = 'created_by_user_id'
     AND c.confdeltype = 'n'
     AND NOT c.convalidated
   LIMIT 1;
  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', 'discussion_orchestration_runs', con_name);
  END IF;
END $$;

DO $$
DECLARE con_name TEXT;
BEGIN
  SELECT c.conname INTO con_name
    FROM pg_constraint c
   WHERE c.conrelid = to_regclass('share_audit_events')
     AND c.contype = 'c'
     AND c.conname = 'share_audit_events_actor_check'
     AND NOT c.convalidated
   LIMIT 1;
  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', 'share_audit_events', con_name);
  END IF;
END $$;
