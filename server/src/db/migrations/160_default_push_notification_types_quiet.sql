-- Quiet push notification defaults: keep only waiting_input (ask.question) and remote_desktop enabled by default.
-- Update the column default so future inserts without explicit notification_types do not inherit the migration-104 6-type set.
ALTER TABLE push_tokens
  ALTER COLUMN notification_types SET DEFAULT ARRAY['waiting_input', 'remote_desktop']::text[];

-- Normalize existing rows that still carry the exact unmodified migration-104 default while users.push_notification_types IS NULL.
-- Users with explicit users.push_notification_types (non-NULL) or customized pre-112 push_tokens.notification_types are left untouched.
UPDATE push_tokens pt
   SET notification_types = ARRAY['waiting_input', 'remote_desktop']::text[]
  FROM users u
 WHERE pt.user_id = u.id
   AND u.push_notification_types IS NULL
   AND pt.notification_types = ARRAY['task_complete', 'waiting_input', 'session_error', 'task_pair_done', 'task_pair_paused', 'remote_desktop']::text[];
