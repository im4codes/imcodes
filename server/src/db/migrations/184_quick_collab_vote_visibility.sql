-- 184_quick_collab_vote_visibility.sql
-- Add visibility mode ('blind' default, opt-in 'public') to Quick-Collab votes.

ALTER TABLE quick_collab_votes
  ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'blind'
  CHECK (visibility IN ('blind', 'public'));
