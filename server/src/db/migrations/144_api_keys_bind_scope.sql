-- Scope API keys between full account access ('full', legacy default) and
-- device-binding-only credentials ('bind_only'), and store encrypted plaintext
-- for on-demand install+bind command retrieval on bind_only keys.
ALTER TABLE api_keys
  ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'full',
  ADD COLUMN IF NOT EXISTS encrypted_key TEXT;
