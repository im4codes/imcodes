-- Durable auth generation token proving that a transition-gated Windows
-- controlled node's persisted `daemon_version` was confirmed by an active
-- authenticated connection generation (cleared on offline or missing-version
-- auth so cross-pod HTTP never serves `latest` from an unproven stale row).
ALTER TABLE servers
  ADD COLUMN IF NOT EXISTS controlled_transition_auth_generation TEXT;
