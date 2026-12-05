ALTER TABLE cloud_doc_editor_sessions ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE cloud_doc_live_sockets ADD COLUMN IF NOT EXISTS editor_session_id TEXT;

UPDATE cloud_doc_live_sockets
SET expires_at = LEAST(expires_at, last_seen_at + 180000)
WHERE expires_at > last_seen_at + 180000;

UPDATE cloud_doc_editor_sessions
SET expires_at = LEAST(expires_at, last_seen_at + CASE
  WHEN status = 'admitted' THEN 60000
  WHEN engine = 'collabora' THEN 1800000
  ELSE 180000 END)
WHERE status IN ('admitted', 'room_active');
