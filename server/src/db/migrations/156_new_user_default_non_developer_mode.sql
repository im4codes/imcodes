-- New users default to Non-Developer Mode (`"non_developer"`).
-- Existing users keep their current preference state unchanged (never backfilled).
CREATE OR REPLACE FUNCTION seed_new_user_default_preferences()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.id IS NOT NULL AND NEW.id <> 'anonymous' THEN
    INSERT INTO user_preferences (user_id, key, value, updated_at)
    VALUES (
      NEW.id,
      'non_developer_mode',
      '"non_developer"',
      (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT
    )
    ON CONFLICT (user_id, key) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_seed_new_user_default_preferences ON users;
CREATE TRIGGER trg_seed_new_user_default_preferences
  AFTER INSERT ON users
  FOR EACH ROW
  EXECUTE FUNCTION seed_new_user_default_preferences();
