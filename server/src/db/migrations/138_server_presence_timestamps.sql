ALTER TABLE servers ADD COLUMN IF NOT EXISTS last_online_at BIGINT;
ALTER TABLE servers ADD COLUMN IF NOT EXISTS last_offline_at BIGINT;

-- For existing rows only the last observed heartbeat is known.
UPDATE servers
   SET last_online_at = last_heartbeat_at
 WHERE status = 'online' AND last_online_at IS NULL AND last_heartbeat_at IS NOT NULL;
UPDATE servers
   SET last_offline_at = last_heartbeat_at
 WHERE status = 'offline' AND last_offline_at IS NULL AND last_heartbeat_at IS NOT NULL;
