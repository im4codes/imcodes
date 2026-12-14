-- Persist latest session and sub-session quota telemetry so multi-pod
-- cross-server collab targets read authoritative 5h/7d usage from PostgreSQL.
ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS quota_label TEXT,
  ADD COLUMN IF NOT EXISTS quota_usage_label TEXT,
  ADD COLUMN IF NOT EXISTS quota_meta JSONB,
  ADD COLUMN IF NOT EXISTS quota_updated_at BIGINT;

ALTER TABLE sub_sessions
  ADD COLUMN IF NOT EXISTS quota_label TEXT,
  ADD COLUMN IF NOT EXISTS quota_usage_label TEXT,
  ADD COLUMN IF NOT EXISTS quota_meta JSONB,
  ADD COLUMN IF NOT EXISTS quota_updated_at BIGINT;
