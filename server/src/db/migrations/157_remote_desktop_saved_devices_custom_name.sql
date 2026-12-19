-- Optional guest-defined alias for password-proofed saved remote desktop locators.
-- Existing rows keep custom_name = NULL and fall back to public_node_id / server display name.
ALTER TABLE remote_desktop_saved_devices
  ADD COLUMN IF NOT EXISTS custom_name TEXT;
