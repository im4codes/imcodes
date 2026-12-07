-- ActivityKit Live Activity remote push-to-update and push-to-start tokens
CREATE TABLE IF NOT EXISTS live_activity_tokens (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token TEXT NOT NULL,
  token_kind TEXT NOT NULL CHECK (token_kind IN ('update', 'push_to_start')),
  bundle_id TEXT NOT NULL,
  locale TEXT,
  updated_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  UNIQUE (user_id, token)
);

CREATE INDEX IF NOT EXISTS idx_live_activity_tokens_user ON live_activity_tokens(user_id);
