-- imcodes:no-transaction
-- 168_work_plans.sql
-- User-owned structured Work Plans linked to Work Reports (subject_kind='work_plan',
-- subject_id=work_plans.id) for closed-loop Plan -> Execute -> Feedback tracking.

CREATE TABLE IF NOT EXISTS work_plans (
  id                   TEXT PRIMARY KEY,
  user_id              TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  server_id            TEXT REFERENCES servers(id) ON DELETE SET NULL,
  server_name          TEXT,
  session_name         TEXT,
  session_label        TEXT,
  project_name         TEXT,
  project_dir          TEXT,
  title                TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  goal                 TEXT NOT NULL DEFAULT '' CHECK (char_length(goal) <= 4000),
  cadence              TEXT NOT NULL DEFAULT 'one_shot' CHECK (cadence IN ('one_shot', 'recurring')),
  status               TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'proposed', 'active', 'paused', 'completed', 'cancelled')),
  steps_json           TEXT NOT NULL DEFAULT '[]',
  deliverable_ids_json TEXT NOT NULL DEFAULT '[]',
  tags_json            TEXT NOT NULL DEFAULT '[]',
  subject_kind         TEXT,
  subject_id           TEXT,
  dedup_key            TEXT CHECK (dedup_key IS NULL OR char_length(dedup_key) BETWEEN 1 AND 255),
  starred              BOOLEAN NOT NULL DEFAULT FALSE,
  starred_at           BIGINT,
  user_note            TEXT NOT NULL DEFAULT '' CHECK (char_length(user_note) <= 2000),
  executed_at          BIGINT,
  completed_at         BIGINT,
  created_at           BIGINT NOT NULL,
  updated_at           BIGINT NOT NULL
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
         'idx_work_plans_user_order',
         'idx_work_plans_user_dedup',
         'idx_work_plans_user_status',
         'idx_work_plans_user_server_project'
       )
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_work_plans_user_order
  ON work_plans (user_id, starred DESC, updated_at DESC, id DESC);

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_work_plans_user_dedup
  ON work_plans (user_id, dedup_key)
  WHERE dedup_key IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_work_plans_user_status
  ON work_plans (user_id, status, updated_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_work_plans_user_server_project
  ON work_plans (user_id, server_id, project_name, updated_at DESC);

-- Safe JSON string-array ILIKE matcher for tags_json (tolerates malformed rows).
CREATE OR REPLACE FUNCTION work_plan_tags_match_ilike(raw_json TEXT, pattern TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  parsed JSONB;
BEGIN
  IF raw_json IS NULL OR raw_json = '' OR raw_json = '[]' THEN
    RETURN FALSE;
  END IF;
  BEGIN
    parsed := raw_json::jsonb;
  EXCEPTION WHEN OTHERS THEN
    RETURN FALSE;
  END;
  IF jsonb_typeof(parsed) <> 'array' THEN
    RETURN FALSE;
  END IF;
  RETURN EXISTS (
    SELECT 1
      FROM jsonb_array_elements(parsed) AS elem
     WHERE jsonb_typeof(elem) = 'string'
       AND (elem #>> '{}') ILIKE pattern ESCAPE '\'
  );
END;
$$;

-- Safe JSON step-object ILIKE matcher for steps_json (tolerates malformed rows).
CREATE OR REPLACE FUNCTION work_plan_steps_match_ilike(raw_json TEXT, pattern TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  parsed JSONB;
BEGIN
  IF raw_json IS NULL OR raw_json = '' OR raw_json = '[]' THEN
    RETURN FALSE;
  END IF;
  BEGIN
    parsed := raw_json::jsonb;
  EXCEPTION WHEN OTHERS THEN
    RETURN FALSE;
  END;
  IF jsonb_typeof(parsed) <> 'array' THEN
    RETURN FALSE;
  END IF;
  RETURN EXISTS (
    SELECT 1
      FROM jsonb_array_elements(parsed) AS elem
     WHERE jsonb_typeof(elem) = 'object'
       AND (
         COALESCE(elem ->> 'title', '') ILIKE pattern ESCAPE '\'
         OR COALESCE(elem ->> 'detail', '') ILIKE pattern ESCAPE '\'
         OR COALESCE(elem ->> 'note', '') ILIKE pattern ESCAPE '\'
       )
  );
END;
$$;
