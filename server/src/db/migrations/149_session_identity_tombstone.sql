-- Authoritative cross-device PROJECT identity deletion tombstones.
-- content IS NULL AND deleted_at IS NULL     => legacy migrated NULL row (backfill-eligible once)
-- content IS NULL AND deleted_at IS NOT NULL => authoritative deletion tombstone (never backfilled)
ALTER TABLE session_identity_profiles
  ADD COLUMN IF NOT EXISTS deleted_at BIGINT;
