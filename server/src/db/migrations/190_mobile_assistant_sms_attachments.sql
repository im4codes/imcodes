-- imcodes:no-transaction
-- 190_mobile_assistant_sms_attachments.sql
-- Attachment metadata table for personal mobile assistant SMS and Shortcuts messages.
-- Binary payloads are stored in BlobStorageService using 2-segment keys:
--   smsatt_<sha256(userId).slice(0,16)>/<attachmentId>

CREATE TABLE IF NOT EXISTS mobile_assistant_sms_attachments (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_id       TEXT NOT NULL REFERENCES mobile_assistant_sms_messages(id) ON DELETE CASCADE,
  filename         TEXT NOT NULL,
  mime_type        TEXT NOT NULL,
  size_bytes       INTEGER NOT NULL,
  sha256           TEXT NOT NULL,
  storage_backend  TEXT NOT NULL,
  storage_key      TEXT NOT NULL,
  created_at       BIGINT NOT NULL
);

-- Drop ONLY INVALID interrupted concurrent index builds so retries recover cleanly.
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
         'idx_mobile_assistant_sms_attachments_message',
         'idx_mobile_assistant_sms_attachments_user_id'
       )
       AND NOT i.indisvalid
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', idx.nspname, idx.relname);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mobile_assistant_sms_attachments_message
  ON mobile_assistant_sms_attachments (message_id, created_at ASC, id ASC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mobile_assistant_sms_attachments_user_id
  ON mobile_assistant_sms_attachments (user_id, id);
