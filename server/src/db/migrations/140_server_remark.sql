-- Add optional short remark subtitle for servers and controlled nodes (max 20 codepoints, nullable).
ALTER TABLE servers ADD COLUMN IF NOT EXISTS remark TEXT;
