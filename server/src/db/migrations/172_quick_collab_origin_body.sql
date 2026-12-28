-- imcodes:no-transaction
ALTER TABLE quick_collab_messages
  ADD COLUMN IF NOT EXISTS origin_body TEXT,
  ADD COLUMN IF NOT EXISTS origin_display_text TEXT,
  ADD COLUMN IF NOT EXISTS origin_attachments JSONB;
