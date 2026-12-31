import { NODE_ROLE } from '../../../shared/remote-exec.js';
import type { Database } from '../db/client.js';

/** Node roles admitted to host and advertise local External MCP v1 catalogs over WS. */
export const EXTERNAL_MCP_HOST_ROLES = [NODE_ROLE.CONTROLLED, NODE_ROLE.FULL] as const;

export function isExternalMcpHostRole(role: string | null | undefined): boolean {
  return role === NODE_ROLE.CONTROLLED || role === NODE_ROLE.FULL;
}

export async function allocateExternalMcpCatalogEpochDb(db: Database): Promise<string | null> {
  const row = await db.queryOne<{ epoch?: string | number | null }>(
    `SELECT nextval('external_mcp_catalog_epoch_seq')::text AS epoch`,
  );
  const raw = row?.epoch;
  if (raw === undefined || raw === null) return null;
  const normalized = String(raw).trim();
  return /^\d+$/.test(normalized) ? normalized : null;
}

/**
 * Atomically claim cross-pod DB ownership for a controlled node OR FULL daemon connection.
 * Uses a strictly monotonic epoch so delayed claims from stale pods affect 0 rows.
 */
export async function claimExternalMcpCatalogOwnershipDb(
  db: Database,
  serverId: string,
  ownerToken: string,
  claimEpoch: string,
): Promise<boolean> {
  const rows = await db.query<{ external_mcp_catalog_owner?: string | null }>(
    `UPDATE servers
        SET external_mcp_catalog = NULL,
            external_mcp_catalog_owner = $2,
            external_mcp_catalog_epoch = $3::bigint
      WHERE id = $1
        AND node_role = ANY($4::text[])
        AND revoked_at IS NULL
        AND $3::bigint > COALESCE(external_mcp_catalog_epoch, 0)
      RETURNING external_mcp_catalog_owner`,
    [serverId, ownerToken, claimEpoch, EXTERNAL_MCP_HOST_ROLES],
  );
  return rows.length > 0;
}

/** Owner-token + epoch guarded persistence for `servers.external_mcp_catalog`. */
export async function persistExternalMcpCatalogDb(
  db: Database,
  serverId: string,
  ownerToken: string,
  claimEpoch: string,
  catalogJson: string | null,
): Promise<void> {
  if (catalogJson === null) {
    await db.query(
      `UPDATE servers
          SET external_mcp_catalog = NULL
        WHERE id = $1
          AND node_role = ANY($2::text[])
          AND revoked_at IS NULL
          AND external_mcp_catalog_owner = $3
          AND external_mcp_catalog_epoch = $4::bigint`,
      [serverId, EXTERNAL_MCP_HOST_ROLES, ownerToken, claimEpoch],
    );
    return;
  }
  await db.query(
    `UPDATE servers
        SET external_mcp_catalog = $2::jsonb
      WHERE id = $1
        AND node_role = ANY($3::text[])
        AND revoked_at IS NULL
        AND external_mcp_catalog_owner = $4
        AND external_mcp_catalog_epoch = $5::bigint`,
    [serverId, catalogJson, EXTERNAL_MCP_HOST_ROLES, ownerToken, claimEpoch],
  );
}

/**
 * Owner-token + epoch guarded clear on disconnect/revoke so a stale connection never wipes
 * a newer connection's catalog. Leaves `external_mcp_catalog_epoch` untouched.
 */
export async function clearExternalMcpCatalogDb(
  db: Database,
  serverId: string,
  ownerToken: string,
  claimEpoch: string,
): Promise<void> {
  await db.query(
    `UPDATE servers
        SET external_mcp_catalog = NULL,
            external_mcp_catalog_owner = NULL
      WHERE id = $1
        AND node_role = ANY($2::text[])
        AND external_mcp_catalog_owner = $3
        AND external_mcp_catalog_epoch = $4::bigint`,
    [serverId, EXTERNAL_MCP_HOST_ROLES, ownerToken, claimEpoch],
  );
}
