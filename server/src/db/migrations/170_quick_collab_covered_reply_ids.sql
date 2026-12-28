-- imcodes:no-transaction
-- 170_quick_collab_covered_reply_ids.sql
-- Persist exact reply message IDs included in a fan-in wakeup body inside the
-- same transaction that renders the body, so live/cross-pod//pending delivery
-- never mis-marks late replies that arrived after timeout flush.

ALTER TABLE quick_collab_messages
  ADD COLUMN IF NOT EXISTS covered_reply_ids JSONB;
