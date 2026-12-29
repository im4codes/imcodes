-- imcodes:no-transaction
-- 167_work_reports.sql
-- User-owned structured Work Reports inbox (manual/MCP reports, task-pair results,
-- meaningful cron execution reports, alerts, decision requests, and digests).

CREATE TABLE IF NOT EXISTS work_reports (
  id                   TEXT PRIMARY KEY,
  user_id              TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  server_id            TEXT REFERENCES servers(id) ON DELETE SET NULL,
  server_name          TEXT,
  session_name         TEXT,
  session_label        TEXT,
  project_name         TEXT,
  project_dir          TEXT,
  source_kind          TEXT NOT NULL CHECK (source_kind IN ('mcp', 'task_pair', 'cron_job', 'webhook', 'digest')),
  source_ref           TEXT,
  subject_kind         TEXT,
  subject_id           TEXT,
  category             TEXT NOT NULL CHECK (category IN ('task_result', 'cron_report', 'publish_report', 'incident_alert', 'decision_request', 'digest')),
  outcome              TEXT NOT NULL CHECK (outcome IN ('success', 'partial', 'attention', 'blocked', 'failed')),
  title                TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  summary              TEXT NOT NULL DEFAULT '' CHECK (char_length(summary) <= 2000),
  structured_body_json TEXT NOT NULL DEFAULT '{}',
  deliverable_ids_json TEXT NOT NULL DEFAULT '[]',
  tags_json            TEXT NOT NULL DEFAULT '[]',
  dedup_key            TEXT CHECK (dedup_key IS NULL OR char_length(dedup_key) BETWEEN 1 AND 255),
  review_status        TEXT NOT NULL DEFAULT 'unread' CHECK (review_status IN ('unread', 'read', 'starred', 'archived')),
  starred              BOOLEAN NOT NULL DEFAULT FALSE,
  starred_at           BIGINT,
  user_note            TEXT NOT NULL DEFAULT '' CHECK (char_length(user_note) <= 2000),
  reported_at          BIGINT NOT NULL,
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
         'idx_work_reports_user_order',
         'idx_work_reports_user_dedup',
         'idx_work_reports_user_review_outcome',
         'idx_work_reports_user_server_project',
         'idx_work_reports_user_subject'
       )
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_work_reports_user_order
  ON work_reports (user_id, starred DESC, reported_at DESC, id DESC);

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_work_reports_user_dedup
  ON work_reports (user_id, dedup_key)
  WHERE dedup_key IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_work_reports_user_review_outcome
  ON work_reports (user_id, review_status, outcome, reported_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_work_reports_user_server_project
  ON work_reports (user_id, server_id, project_name, reported_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_work_reports_user_subject
  ON work_reports (user_id, subject_kind, subject_id)
  WHERE subject_id IS NOT NULL;

-- Safe JSON string-array ILIKE matcher that tolerates legacy malformed/NUL-escaped rows
-- without aborting search queries on jsonb cast errors.
CREATE OR REPLACE FUNCTION work_report_text_json_match_ilike(raw_json TEXT, pattern TEXT)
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

-- Safe predicate to detect non-empty structured_body_json->risksOrDecisions arrays
-- without aborting queries on legacy malformed JSON rows.
CREATE OR REPLACE FUNCTION work_report_has_risks_or_decisions(raw_json TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  parsed JSONB;
  risks JSONB;
BEGIN
  IF raw_json IS NULL OR raw_json = '' OR raw_json = '{}' THEN
    RETURN FALSE;
  END IF;
  BEGIN
    parsed := raw_json::jsonb;
  EXCEPTION WHEN OTHERS THEN
    RETURN FALSE;
  END;
  IF jsonb_typeof(parsed) <> 'object' THEN
    RETURN FALSE;
  END IF;
  risks := parsed -> 'risksOrDecisions';
  IF risks IS NULL OR jsonb_typeof(risks) <> 'array' THEN
    RETURN FALSE;
  END IF;
  RETURN jsonb_array_length(risks) > 0;
END;
$$;

-- Safe predicate to check whether any deliverable_id referenced by a work report
-- matches a search pattern among deliverables owned by the given user_id.
CREATE OR REPLACE FUNCTION work_report_extract_deliverable_ids(raw_json TEXT)
RETURNS TEXT[]
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  parsed JSONB;
BEGIN
  IF raw_json IS NULL OR raw_json = '' OR raw_json = '[]' THEN
    RETURN ARRAY[]::TEXT[];
  END IF;
  BEGIN
    parsed := raw_json::jsonb;
  EXCEPTION WHEN OTHERS THEN
    RETURN ARRAY[]::TEXT[];
  END;
  IF jsonb_typeof(parsed) <> 'array' THEN
    RETURN ARRAY[]::TEXT[];
  END IF;
  RETURN COALESCE(
    ARRAY(
      SELECT elem #>> '{}'
        FROM jsonb_array_elements(parsed) AS elem
       WHERE jsonb_typeof(elem) = 'string'
    ),
    ARRAY[]::TEXT[]
  );
END;
$$;
