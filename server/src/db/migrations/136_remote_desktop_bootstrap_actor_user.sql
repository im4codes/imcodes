-- Preserve optional authenticated issuer user ID on post-proof remote-desktop bootstrap tickets
-- and track whether the ticket was bound to an account user at issue time so account deletion
-- or revocation never degrades an authenticated ticket into an anonymous one.
ALTER TABLE remote_desktop_guest_bootstraps
  ADD COLUMN IF NOT EXISTS actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS actor_user_bound BOOLEAN NOT NULL DEFAULT FALSE;
