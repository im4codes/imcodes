ALTER TABLE cloud_docs
  ADD COLUMN IF NOT EXISTS ai_summary_content_sha256 TEXT;

UPDATE cloud_docs
   SET ai_summary_content_sha256 = content_sha256
 WHERE COALESCE(BTRIM(ai_summary), '') <> ''
   AND ai_summary_content_sha256 IS NULL;
