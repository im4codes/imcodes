-- imcodes:no-transaction
-- 128_shared_context_acl_invalidation_outbox.sql
-- Durable cross-pod outbox and receiver leases for shared_context.acl_invalidated
-- so brief PG LISTEN disconnects, reconnects, or startup gaps never drop invalidations.

CREATE TABLE IF NOT EXISTS shared_context_acl_receivers (
  id TEXT PRIMARY KEY,
  expires_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS shared_context_acl_invalidations (
  id TEXT PRIMARY KEY,
  created_at BIGINT NOT NULL,
  payload_json JSONB NOT NULL,
  recipients TEXT[] NOT NULL,
  acknowledgements TEXT[] NOT NULL DEFAULT '{}'
);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_shared_context_acl_invalidations_pending
  ON shared_context_acl_invalidations USING GIN (recipients)
  WHERE NOT recipients <@ acknowledgements;
