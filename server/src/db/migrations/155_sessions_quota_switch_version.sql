-- Record one-shot quota switch epoch so same-millisecond post-switch quota
-- commits succeed without weakening explicit NULL clear watermarks.
ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS quota_switch_version BIGINT;

ALTER TABLE sub_sessions
  ADD COLUMN IF NOT EXISTS quota_switch_version BIGINT;
