-- 175_automation_webhook_office_providers.sql
-- Relax automation_webhooks.provider enum CHECK to a safe identifier format check
-- so office/dev providers (gitlab, gitee, jira, sentry, feishu_bitable) and future
-- registry providers work without repeated DDL migrations.
-- Note: migration 174 is reserved by parallel Phase 1 work.

ALTER TABLE automation_webhooks
  DROP CONSTRAINT IF EXISTS automation_webhooks_provider_check;

DO $$
DECLARE
  con RECORD;
BEGIN
  FOR con IN
    SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = current_schema()
       AND t.relname = 'automation_webhooks'
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) ILIKE '%provider%'
       AND c.conname <> 'automation_webhooks_provider_format_check'
  LOOP
    EXECUTE format('ALTER TABLE automation_webhooks DROP CONSTRAINT IF EXISTS %I', con.conname);
  END LOOP;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = current_schema()
       AND t.relname = 'automation_webhooks'
       AND c.conname = 'automation_webhooks_provider_format_check'
  ) THEN
    ALTER TABLE automation_webhooks
      ADD CONSTRAINT automation_webhooks_provider_format_check
      CHECK (char_length(provider) BETWEEN 1 AND 64 AND provider ~ '^[a-z0-9_]+$') NOT VALID;
  END IF;
END $$;

ALTER TABLE automation_webhooks
  VALIDATE CONSTRAINT automation_webhooks_provider_format_check;
