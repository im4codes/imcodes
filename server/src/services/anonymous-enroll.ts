import type { Database } from '../db/client.js';
import { preserveWorkReportServerNamesTx } from '../work-reports/server-counts.js';
import type { Env } from '../env.js';
import {
  ANONYMOUS_ENROLL_GLOBAL_ACTIVE_CAP,
  ANONYMOUS_ENROLL_PER_IP_DAILY,
  ANONYMOUS_ENROLL_PER_IP_HOURLY,
  ANONYMOUS_NODE_TTL_MS,
  ANONYMOUS_USER_ID,
  SERVER_CLAIM_STATE,
} from '../../../shared/anonymous-qr-auth.js';
import {
  CONTROLLED_NODE_ABI_MODERN,
  isControlledNodeAbiTarget,
  normalizeControlledNodeAbiProfile,
} from '../../../shared/controlled-node-abi.js';
import {
  isControlledNodeArch,
  isControlledNodeOs,
  isControlledNodeRuntimePair,
} from '../../../shared/controlled-node-artifacts.js';
import {
  PUBLIC_NODE_ID_ALLOCATION_ATTEMPTS,
  samplePublicNodeId,
  HOST_ENDPOINT_ROLE,
  HOST_MERGE_STATE,
} from './remote-desktop-host-identity.js';
import { normalizeControlledNodeOsAlias } from './windows-controlled-node-transition.js';
import { NODE_ROLE, type NodeRole } from '../../../shared/remote-exec.js';
import { deleteTokenUsageFactsForServer } from '../db/token-usage-queries.js';
import { randomHex, sha256Hex } from '../security/crypto.js';
import { rateLimiter } from '../security/lockout.js';
import { logAudit } from '../security/audit.js';
import { randomUUID } from 'node:crypto';

export interface AnonymousEnrollInput {
  os?: string;
  arch?: string;
  abiProfile?: unknown;
  nodeRole?: NodeRole;
  deviceName?: string;
  installId?: string;
  clientIp: string;
  serverUrl: string;
  now?: number;
  skipMemoryRateLimit?: boolean;
  quotaOverrides?: {
    hourly?: number;
    daily?: number;
    globalActiveCap?: number;
  };
}

export type AnonymousEnrollResult =
  | {
    ok: true;
    serverId: string;
    token: string;
    nodeId: string;
    serverUrl: string;
    claimState: typeof SERVER_CLAIM_STATE.UNCLAIMED;
    nodeRole: NodeRole;
    anonymousExpiresAt: number;
  }
  | {
    ok: false;
    status: 400 | 429 | 503;
    error: string;
    retryAfter?: number;
  };

function sanitizeDeviceName(raw: string | undefined, fallbackNodeId: string): string {
  const cleaned = typeof raw === 'string'
    ? raw.replace(/[\r\n\0\t]+/g, ' ').trim().slice(0, 64)
    : '';
  return cleaned.length > 0 ? cleaned : `Node ${fallbackNodeId}`;
}

export async function enrollAnonymousNode(
  db: Database,
  _env: Env,
  input: AnonymousEnrollInput,
): Promise<AnonymousEnrollResult> {
  const now = input.now ?? Date.now();
  const nodeRole: NodeRole = input.nodeRole === NODE_ROLE.FULL ? NODE_ROLE.FULL : NODE_ROLE.CONTROLLED;

  let storedOs: string | null = null;
  let storedArch: string | null = null;
  let storedAbi: string | null = null;

  if (nodeRole === NODE_ROLE.CONTROLLED) {
    const normalizedOs = normalizeControlledNodeOsAlias(input.os);
    const normalizedAbi = normalizeControlledNodeAbiProfile(
      input.abiProfile ?? CONTROLLED_NODE_ABI_MODERN,
    );
    const arch = typeof input.arch === 'string' ? input.arch.trim() : '';
    if (
      !normalizedOs
      || !normalizedAbi
      || !isControlledNodeOs(normalizedOs)
      || !isControlledNodeArch(arch)
      || !isControlledNodeRuntimePair(normalizedOs, arch, normalizedAbi)
      || !isControlledNodeAbiTarget(normalizedOs, arch, normalizedAbi)
    ) {
      return { ok: false, status: 400, error: 'invalid_body' };
    }
    storedOs = normalizedOs;
    storedArch = arch;
    storedAbi = normalizedAbi;
  } else {
    storedOs = typeof input.os === 'string' && input.os.trim().length > 0
      ? input.os.trim().slice(0, 32)
      : null;
    storedArch = typeof input.arch === 'string' && input.arch.trim().length > 0
      ? input.arch.trim().slice(0, 32)
      : null;
  }

  const installId = typeof input.installId === 'string' && input.installId.trim().length > 0
    ? input.installId.trim().slice(0, 128)
    : null;
  const ipKey = input.clientIp.trim() || 'unknown';
  const ipHash = sha256Hex(`imcodes.anonymous-enroll.ip.v1:${ipKey}`);

  const hourlyLimit = input.quotaOverrides?.hourly ?? ANONYMOUS_ENROLL_PER_IP_HOURLY;
  const dailyLimit = input.quotaOverrides?.daily ?? ANONYMOUS_ENROLL_PER_IP_DAILY;
  const globalActiveCap = input.quotaOverrides?.globalActiveCap ?? ANONYMOUS_ENROLL_GLOBAL_ACTIVE_CAP;

  if (!input.skipMemoryRateLimit) {
    if (!rateLimiter.check(`anon-enroll:1h:${ipKey}`, hourlyLimit, 3_600_000)) {
      return { ok: false, status: 429, error: 'rate_limited', retryAfter: 3600 };
    }
    if (!rateLimiter.check(`anon-enroll:24h:${ipKey}`, dailyLimit, 86_400_000)) {
      return { ok: false, status: 429, error: 'rate_limited', retryAfter: 86_400 };
    }
  }

  const serverId = randomHex(16);
  const rawToken = randomHex(32);
  const tokenHash = sha256Hex(rawToken);
  const anonymousExpiresAt = now + ANONYMOUS_NODE_TTL_MS;
  const ipLockKey = Buffer.from(ipHash.slice(0, 8), 'hex').readInt32BE(0);

  const outcome = await db.transaction(async (tx) => {
    // Acquire global then per-IP transaction advisory locks in canonical order
    // so concurrent requests across replicas serialize cleanly without deadlocks
    // and can never over-admit hourly, daily, or global active quotas.
    await tx.execute('SELECT pg_advisory_xact_lock($1, $2)', [71042001, 0]);
    await tx.execute('SELECT pg_advisory_xact_lock($1, $2)', [71042002, ipLockKey]);

    const hourlyRow = await tx.queryOne<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
         FROM servers
        WHERE anonymous_enroll_ip_hash = $1
          AND created_at > $2`,
      [ipHash, now - 3_600_000],
    );
    if ((hourlyRow?.cnt ?? 0) >= hourlyLimit) {
      return { kind: 'rate_limited' as const, retryAfter: 3600 };
    }

    const dailyRow = await tx.queryOne<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
         FROM servers
        WHERE anonymous_enroll_ip_hash = $1
          AND created_at > $2`,
      [ipHash, now - 86_400_000],
    );
    if ((dailyRow?.cnt ?? 0) >= dailyLimit) {
      return { kind: 'rate_limited' as const, retryAfter: 86_400 };
    }

    const globalRow = await tx.queryOne<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
         FROM servers
        WHERE claim_state = $1`,
      [SERVER_CLAIM_STATE.UNCLAIMED],
    );
    if ((globalRow?.cnt ?? 0) >= globalActiveCap) {
      return { kind: 'cap_exceeded' as const };
    }

    for (let attempt = 0; attempt < PUBLIC_NODE_ID_ALLOCATION_ATTEMPTS; attempt += 1) {
      const candidate = samplePublicNodeId(undefined, 1);
      if (!candidate) continue;

      const existingPublicId = await tx.queryOne<{ public_id: string }>(
        'SELECT public_id FROM remote_desktop_public_ids WHERE public_id = $1 LIMIT 1',
        [candidate],
      );
      if (existingPublicId) continue;

      const displayName = sanitizeDeviceName(input.deviceName, candidate);
      if (nodeRole === NODE_ROLE.CONTROLLED) {
        const insertedServer = await tx.queryOne<{ id: string }>(
          `INSERT INTO servers
             (id, user_id, name, token_hash, status, created_at, node_role, exec_enabled,
              display_name, os, arch, abi_profile, node_id, claim_state,
              anonymous_expires_at, anonymous_enroll_ip_hash, anonymous_install_id)
           VALUES ($1, $2, $3, $4, 'offline', $5, 'controlled', FALSE,
                   $6, $7, $8, $9, $10, 'unclaimed',
                   $11, $12, $13)
           ON CONFLICT (node_id) WHERE node_role = 'controlled' DO NOTHING
           RETURNING id`,
          [
            serverId,
            ANONYMOUS_USER_ID,
            displayName,
            tokenHash,
            now,
            displayName,
            storedOs,
            storedArch,
            storedAbi,
            candidate,
            anonymousExpiresAt,
            ipHash,
            installId,
          ],
        );
        if (!insertedServer) continue;
      } else {
        await tx.execute(
          `INSERT INTO servers
             (id, user_id, name, token_hash, status, created_at, node_role, exec_enabled,
              display_name, os, arch, claim_state,
              anonymous_expires_at, anonymous_enroll_ip_hash, anonymous_install_id)
           VALUES ($1, $2, $3, $4, 'offline', $5, 'full', FALSE,
                   $6, $7, $8, 'unclaimed',
                   $9, $10, $11)`,
          [
            serverId,
            ANONYMOUS_USER_ID,
            displayName,
            tokenHash,
            now,
            displayName,
            storedOs,
            storedArch,
            anonymousExpiresAt,
            ipHash,
            installId,
          ],
        );
      }

      const hostId = randomUUID();
      await tx.execute(
        `INSERT INTO remote_desktop_hosts (id, owner_user_id, merge_state, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $4)`,
        [hostId, ANONYMOUS_USER_ID, HOST_MERGE_STATE.RESOLVED, now],
      );
      await tx.execute(
        `INSERT INTO remote_desktop_management_privacy (host_id, created_at, updated_at)
         VALUES ($1, $2, $2)
         ON CONFLICT (host_id) DO NOTHING`,
        [hostId, now],
      );
      await tx.execute(
        `INSERT INTO remote_desktop_host_endpoints
           (server_id, host_id, owner_user_id, endpoint_role, linked_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          serverId,
          hostId,
          ANONYMOUS_USER_ID,
          nodeRole === NODE_ROLE.CONTROLLED ? HOST_ENDPOINT_ROLE.CONTROLLED : HOST_ENDPOINT_ROLE.FULL,
          now,
        ],
      );
      const insertedPublicId = await tx.queryOne<{ public_id: string }>(
        `INSERT INTO remote_desktop_public_ids (public_id, host_id, status, activated_at)
         VALUES ($1, $2, 'active', $3)
         ON CONFLICT DO NOTHING
         RETURNING public_id`,
        [candidate, hostId, now],
      );
      if (!insertedPublicId) {
        throw new Error('anonymous_enroll_public_id_raced');
      }

      return { kind: 'ok' as const, nodeId: insertedPublicId.public_id };
    }

    throw new Error('anonymous_enroll_node_id_exhausted');
  });

  if (outcome.kind === 'rate_limited') {
    return { ok: false, status: 429, error: 'rate_limited', retryAfter: outcome.retryAfter };
  }
  if (outcome.kind === 'cap_exceeded') {
    return { ok: false, status: 503, error: 'anonymous_capacity_exceeded' };
  }

  await logAudit(
    {
      userId: ANONYMOUS_USER_ID,
      serverId,
      action: 'enroll.anonymous',
      details: { nodeRole, nodeId: outcome.nodeId, anonymousExpiresAt },
      ip: ipKey,
    },
    db,
  ).catch(() => {});

  return {
    ok: true,
    serverId,
    token: rawToken,
    nodeId: outcome.nodeId,
    serverUrl: input.serverUrl,
    claimState: SERVER_CLAIM_STATE.UNCLAIMED,
    nodeRole,
    anonymousExpiresAt,
  };
}

/**
 * Clean up expired offline unclaimed anonymous servers and stale QR sessions.
 * Permanently retires any associated public IDs before removing orphaned anonymous hosts.
 */
export async function cleanupExpiredAnonymousServers(
  db: Database,
  now = Date.now(),
  batchLimit = 100,
): Promise<{ deletedServers: number; expiredQrSessions: number }> {
  const candidates = await db.query<{ id: string }>(
    `SELECT id
       FROM servers
      WHERE claim_state = $1
        AND user_id = $2
        AND status = 'offline'
        AND anonymous_expires_at IS NOT NULL
        AND anonymous_expires_at < $3
      ORDER BY anonymous_expires_at ASC
      LIMIT $4`,
    [SERVER_CLAIM_STATE.UNCLAIMED, ANONYMOUS_USER_ID, now, Math.max(1, batchLimit)],
  );

  let deletedServers = 0;
  for (const candidate of candidates) {
    const deleted = await db.transaction(async (tx) => {
      const server = await tx.queryOne<{ id: string }>(
        `SELECT id
           FROM servers
          WHERE id = $1
            AND claim_state = $2
            AND user_id = $3
            AND status = 'offline'
            AND anonymous_expires_at IS NOT NULL
            AND anonymous_expires_at < $4
          FOR UPDATE`,
        [candidate.id, SERVER_CLAIM_STATE.UNCLAIMED, ANONYMOUS_USER_ID, now],
      );
      if (!server) return false;

      const endpoint = await tx.queryOne<{ host_id: string }>(
        'SELECT host_id FROM remote_desktop_host_endpoints WHERE server_id = $1',
        [server.id],
      );

      await deleteTokenUsageFactsForServer(tx, server.id);
      await tx.execute('DELETE FROM cron_jobs WHERE server_id = $1', [server.id]);
      await tx.execute('DELETE FROM channel_bindings WHERE server_id = $1', [server.id]);
      await tx.execute('DELETE FROM sessions WHERE server_id = $1', [server.id]);
      await preserveWorkReportServerNamesTx(tx, [server.id]);
      await tx.execute('UPDATE servers SET host_server_id = NULL WHERE host_server_id = $1', [server.id]);
      const res = await tx.execute(
        'DELETE FROM servers WHERE id = $1 AND claim_state = $2 AND user_id = $3',
        [server.id, SERVER_CLAIM_STATE.UNCLAIMED, ANONYMOUS_USER_ID],
      );
      if (res.changes <= 0) return false;

      if (endpoint?.host_id) {
        const remaining = await tx.queryOne<{ server_id: string }>(
          'SELECT server_id FROM remote_desktop_host_endpoints WHERE host_id = $1 LIMIT 1',
          [endpoint.host_id],
        );
        if (!remaining) {
          await tx.execute(
            `UPDATE remote_desktop_public_ids
                SET status = 'retired', retired_at = COALESCE(retired_at, $2)
              WHERE host_id = $1 AND status = 'active'`,
            [endpoint.host_id, now],
          );
          await tx.execute(
            'DELETE FROM remote_desktop_hosts WHERE id = $1 AND owner_user_id = $2',
            [endpoint.host_id, ANONYMOUS_USER_ID],
          );
        }
      }
      return true;
    });
    if (deleted) deletedServers += 1;
  }

  const qrRetentionCutoff = now - 24 * 3_600_000;
  const expiredQr = await db.execute(
    'DELETE FROM qr_auth_sessions WHERE expires_at < $1',
    [qrRetentionCutoff],
  );

  return {
    deletedServers,
    expiredQrSessions: expiredQr.changes ?? 0,
  };
}
