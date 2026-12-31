-- Cross-replica storage for per-conversation channel routing state (e.g. Teams Bot Framework serviceUrl).
-- Ensures webhook receipt on pod A is immediately visible to outbound replies and approvals sent from pod B.

CREATE TABLE IF NOT EXISTS channel_conversation_routes (
  bot_id      TEXT   NOT NULL REFERENCES platform_bots(id) ON DELETE CASCADE,
  channel_id  TEXT   NOT NULL,
  service_url TEXT   NOT NULL,
  updated_at  BIGINT NOT NULL,
  PRIMARY KEY (bot_id, channel_id)
);
