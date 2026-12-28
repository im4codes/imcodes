-- 170_quick_collab_votes.sql
-- Stream 5: Quick-Collab structured group voting.

CREATE TABLE IF NOT EXISTS quick_collab_votes (
  id                   TEXT PRIMARY KEY,
  thread_id            TEXT,
  user_id              TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_server_id       TEXT NOT NULL,
  host_session_key     TEXT NOT NULL,
  question             TEXT NOT NULL,
  options_json         TEXT NOT NULL,
  eligible_voters_json TEXT NOT NULL,
  ballots_json         TEXT NOT NULL DEFAULT '[]',
  status               TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  winner_index         INTEGER,
  version              BIGINT NOT NULL DEFAULT 1,
  created_at           BIGINT NOT NULL,
  closed_at            BIGINT
);

-- Idempotent upgrade path for databases created before version column existed.
ALTER TABLE quick_collab_votes
  ADD COLUMN IF NOT EXISTS version BIGINT NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS idx_quick_collab_votes_host_created
  ON quick_collab_votes (user_id, host_server_id, host_session_key, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_quick_collab_votes_thread
  ON quick_collab_votes (thread_id)
  WHERE thread_id IS NOT NULL;
