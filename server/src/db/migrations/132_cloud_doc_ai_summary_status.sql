ALTER TABLE cloud_docs
  ADD COLUMN IF NOT EXISTS ai_summary_error TEXT;
