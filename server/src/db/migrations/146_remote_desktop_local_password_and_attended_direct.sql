-- imcodes:no-transaction
-- Local single-machine connection passwords (lifetime + single-use with
-- flash-disconnect recovery) and passwordless direct attended connections via
-- active public IDs.

ALTER TABLE remote_desktop_unattended_passwords
  ADD COLUMN IF NOT EXISTS expires_at BIGINT,
  ADD COLUMN IF NOT EXISTS use_policy TEXT NOT NULL DEFAULT 'reusable',
  ADD COLUMN IF NOT EXISTS claimed_browser_key_hash TEXT,
  ADD COLUMN IF NOT EXISTS claimed_actor_user_id TEXT,
  ADD COLUMN IF NOT EXISTS claimed_at BIGINT,
  ADD COLUMN IF NOT EXISTS flash_recover_until BIGINT,
  ADD COLUMN IF NOT EXISTS password_source TEXT NOT NULL DEFAULT 'owner_web';

ALTER TABLE remote_desktop_unattended_passwords
  DROP CONSTRAINT IF EXISTS rd_unattended_password_use_policy;
ALTER TABLE remote_desktop_unattended_passwords
  ADD CONSTRAINT rd_unattended_password_use_policy
  CHECK (use_policy IN ('reusable', 'single_use'));

ALTER TABLE remote_desktop_unattended_passwords
  DROP CONSTRAINT IF EXISTS rd_unattended_password_claimed_key;
ALTER TABLE remote_desktop_unattended_passwords
  ADD CONSTRAINT rd_unattended_password_claimed_key
  CHECK (claimed_browser_key_hash IS NULL OR claimed_browser_key_hash ~ '^[0-9a-f]{64}$');

ALTER TABLE remote_desktop_unattended_passwords
  DROP CONSTRAINT IF EXISTS rd_unattended_password_source;
ALTER TABLE remote_desktop_unattended_passwords
  ADD CONSTRAINT rd_unattended_password_source
  CHECK (password_source IN ('owner_web', 'local_machine'));

ALTER TABLE remote_desktop_guest_sessions
  ADD COLUMN IF NOT EXISTS actor_user_id TEXT;

-- Relax the legacy `node_password <=> (link_id IS NULL)` constraint so direct
-- public-ID attended connections can also create guest sessions with `link_id = NULL`
-- and `actor_kind = 'attended_link'`, while keeping `unattended_link` tied to a link
-- and `node_password` linkless.
DO $$
DECLARE
  rec RECORD;
BEGIN
  FOR rec IN
    SELECT c.conname
      FROM pg_constraint c
     WHERE c.conrelid = 'remote_desktop_guest_sessions'::regclass
       AND c.contype = 'c'
       AND c.conname <> 'rd_guest_sessions_actor_link_check'
       AND pg_get_constraintdef(c.oid) LIKE '%node_password%'
       AND pg_get_constraintdef(c.oid) LIKE '%link_id%'
  LOOP
    EXECUTE format(
      'ALTER TABLE remote_desktop_guest_sessions DROP CONSTRAINT IF EXISTS %I',
      rec.conname
    );
  END LOOP;
END $$;

ALTER TABLE remote_desktop_guest_sessions
  DROP CONSTRAINT IF EXISTS rd_guest_sessions_actor_link_check;
ALTER TABLE remote_desktop_guest_sessions
  ADD CONSTRAINT rd_guest_sessions_actor_link_check
  CHECK (
    (actor_kind = 'unattended_link' AND link_id IS NOT NULL)
    OR (actor_kind = 'node_password' AND link_id IS NULL)
    OR (actor_kind = 'attended_link')
  );

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_rd_guest_sessions_one_live_direct_attended
  ON remote_desktop_guest_sessions(host_id, browser_key_hash)
  WHERE link_id IS NULL
    AND actor_kind = 'attended_link'
    AND browser_key_hash IS NOT NULL
    AND state IN ('admitting', 'active');
