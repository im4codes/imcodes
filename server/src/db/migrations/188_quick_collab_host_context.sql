-- 188_quick_collab_host_context.sql
-- Additive nullable column storing sanitized host recent conversation context per quick-collab send.
ALTER TABLE quick_collab_messages
  ADD COLUMN IF NOT EXISTS host_context_json TEXT;
