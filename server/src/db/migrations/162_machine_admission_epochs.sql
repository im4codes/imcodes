-- 162_machine_admission_epochs.sql
-- Monotonic per-scope authority version table backing cross-pod machine admission cache coherency.
-- Writers bump the affected scope_key rows and emit pg_notify inside the same DB statement/transaction.
-- Readers verify the cached epoch inside the existing machine_exec_audit intent INSERT ... RETURNING.

CREATE TABLE IF NOT EXISTS machine_admission_epochs (
  scope_key  TEXT PRIMARY KEY,
  epoch      BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL
);

INSERT INTO machine_admission_epochs (scope_key, epoch, updated_at)
VALUES ('__global__', 0, (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint)
ON CONFLICT (scope_key) DO NOTHING;
