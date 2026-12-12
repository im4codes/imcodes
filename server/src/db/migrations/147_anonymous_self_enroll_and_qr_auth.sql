-- imcodes:no-transaction
-- Anonymous device self-enrollment (`unclaimed` nodes) and QR-code mobile login/claim sessions.

-- Non-loginable sentinel user preserving all existing NOT NULL / FK constraints on `servers`,
-- `remote_desktop_hosts`, and `remote_desktop_host_endpoints`.
-- `status = 'disabled'`, `is_admin = FALSE`, `username = NULL`, `password_hash = NULL` guarantees
-- `activeUserExistsSql` and every login/auth/admin path excludes it cleanly.
INSERT INTO users (id, created_at, status, is_admin, password_must_change)
VALUES ('__imcodes_anonymous__', 0, 'disabled', FALSE, FALSE)
ON CONFLICT (id) DO UPDATE SET
  status = 'disabled',
  is_admin = FALSE,
  username = NULL,
  password_hash = NULL,
  email = NULL,
  email_verified_at = NULL;

ALTER TABLE servers
  ADD COLUMN IF NOT EXISTS claim_state TEXT NOT NULL DEFAULT 'claimed',
  ADD COLUMN IF NOT EXISTS anonymous_expires_at BIGINT,
  ADD COLUMN IF NOT EXISTS anonymous_enroll_ip_hash TEXT,
  ADD COLUMN IF NOT EXISTS anonymous_install_id TEXT;

ALTER TABLE servers
  DROP CONSTRAINT IF EXISTS servers_claim_state_check;
ALTER TABLE servers
  ADD CONSTRAINT servers_claim_state_check
  CHECK (claim_state IN ('unclaimed', 'claimed'));

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_servers_unclaimed_expiry
  ON servers(claim_state, anonymous_expires_at)
  WHERE claim_state = 'unclaimed';

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_servers_anonymous_ip_created
  ON servers(anonymous_enroll_ip_hash, created_at)
  WHERE anonymous_enroll_ip_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS qr_auth_sessions (
  id                   TEXT PRIMARY KEY,
  secret_hash          TEXT NOT NULL,
  poll_secret_hash     TEXT NOT NULL,
  mode                 TEXT NOT NULL CHECK (mode IN ('claim_only', 'login_and_claim')),
  target_server_id     TEXT REFERENCES servers(id) ON DELETE SET NULL,
  expected_claim_state TEXT CHECK (expected_claim_state IS NULL OR expected_claim_state IN ('unclaimed', 'claimed')),
  status               TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'consumed', 'expired', 'cancelled')),
  claimed_by_user_id   TEXT REFERENCES users(id) ON DELETE SET NULL,
  claimed_team_id      TEXT REFERENCES teams(id) ON DELETE SET NULL,
  device_label         TEXT,
  login_exchange_hash  TEXT,
  expires_at           BIGINT NOT NULL,
  confirmed_at         BIGINT,
  consumed_at          BIGINT,
  exchanged_at         BIGINT,
  created_at           BIGINT NOT NULL,
  ip                   TEXT
);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_qr_auth_sessions_expires
  ON qr_auth_sessions(expires_at);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_qr_auth_sessions_target
  ON qr_auth_sessions(target_server_id, status);
