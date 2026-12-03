-- Preserve optional authenticated issuer user ID on post-proof remote-desktop bootstrap tickets
-- so final WebSocket route admission enforces share policy against the same bound actor.
ALTER TABLE remote_desktop_guest_bootstraps
  ADD COLUMN IF NOT EXISTS actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL;
