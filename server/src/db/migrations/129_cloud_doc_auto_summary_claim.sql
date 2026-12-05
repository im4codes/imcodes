-- 129_cloud_doc_auto_summary_claim.sql
-- Track single-winner cross-pod async auto-summary dispatch claims with owner fencing token per content revision.

ALTER TABLE cloud_docs
  ADD COLUMN IF NOT EXISTS ai_summary_claimed_sha256 TEXT,
  ADD COLUMN IF NOT EXISTS ai_summary_claimed_at BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS ai_summary_claim_token TEXT;
