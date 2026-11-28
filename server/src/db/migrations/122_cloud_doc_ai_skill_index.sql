-- 122_cloud_doc_ai_skill_index.sql
-- Add explicit AI skill auto-index controls (auto / pin / exclude) and zero-LLM summaries
-- for Cloud Docs folders and documents.

ALTER TABLE cloud_doc_folders
  ADD COLUMN IF NOT EXISTS ai_index_mode TEXT NOT NULL DEFAULT 'auto'
  CHECK (ai_index_mode IN ('auto', 'pin', 'exclude'));

ALTER TABLE cloud_docs
  ADD COLUMN IF NOT EXISTS ai_index_mode TEXT NOT NULL DEFAULT 'auto'
  CHECK (ai_index_mode IN ('auto', 'pin', 'exclude'));

ALTER TABLE cloud_docs
  ADD COLUMN IF NOT EXISTS ai_summary TEXT NOT NULL DEFAULT '';

ALTER TABLE cloud_docs
  ADD COLUMN IF NOT EXISTS ai_summary_source TEXT NOT NULL DEFAULT 'auto'
  CHECK (ai_summary_source IN ('auto', 'manual'));

CREATE INDEX IF NOT EXISTS idx_cloud_doc_folders_user_ai_pin
  ON cloud_doc_folders (user_id, ai_index_mode)
  WHERE ai_index_mode = 'pin';

CREATE INDEX IF NOT EXISTS idx_cloud_docs_user_ai_pin
  ON cloud_docs (user_id, ai_index_mode)
  WHERE ai_index_mode = 'pin';
