-- 163_server_external_mcp_catalog.sql
-- Nullable JSONB column storing the latest validated external MCP tool catalog
-- advertised by an authenticated online controlled node over WebSocket, plus
-- a per-connection cross-pod ownership token and strictly monotonic claim epoch
-- so stale pods/generations can never overwrite, claim, or clear a newer connection's catalog.
-- Safe to re-run after partial DDL.

CREATE SEQUENCE IF NOT EXISTS external_mcp_catalog_epoch_seq;

ALTER TABLE servers
  ADD COLUMN IF NOT EXISTS external_mcp_catalog JSONB;

ALTER TABLE servers
  ADD COLUMN IF NOT EXISTS external_mcp_catalog_owner TEXT;

ALTER TABLE servers
  ADD COLUMN IF NOT EXISTS external_mcp_catalog_epoch BIGINT NOT NULL DEFAULT 0;
