import type { Database } from '../db/client.js';
import {
  ANONYMOUS_USER_ID,
  QR_AUTH_EXCHANGE_TTL_MS,
  QR_AUTH_MODE,
  QR_AUTH_SESSION_TTL_MS,
  QR_AUTH_STATUS,
  SERVER_CLAIM_STATE,
  buildQrAuthDeepLink,
  buildQrAuthUrl,
  isQrAuthMode,
  isValidQrAuthId,
  isValidQrAuthSecret,
  type QrAuthMode,
} from '../../../shared/anonymous-qr-auth.js';
import { isControlledNodeId } from '../../../shared/controlled-node-identity.js';
import { NODE_ROLE, type NodeRole } from '../../../shared/remote-exec.js';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { randomHex, sha256Hex } from '../security/crypto.js';
import { isUserActive } from '../security/user-status.js';
import { resolveEffectiveTeamMemberships } from '../security/effective-team-membership.js';
import {
  assertEnterpriseSchemaGuardInTx,
  checkEnterpriseAccountBindingLimitInTx,
  getLoadedEnterpriseServerPlugin,
  isEnterpriseSchemaGuardHttpError,
  withEnterpriseGuardedTransaction,
} from '../enterprise-host.js';
import { logAudit } from '../security/audit.js';
import { WsBridge } from '../ws/bridge.js';
import { daemonPodRebalancer } from '../ws/daemon-pod-rebalance.js';
import { globalTaskHub } from './global-task-hub.js';

function constantTimeHashMatch(expectedHex: string | null | undefined, secret: string): boolean {
  if (!expectedHex || typeof expectedHex !== 'string') return false;
  const actualHex = sha256Hex(secret);
  if (expectedHex.length !== actualHex.length) return false;
  try {
    return timingSafeEqual(Buffer.from(expectedHex, 'hex'), Buffer.from(actualHex, 'hex'));
  } catch {
    return false;
  }
}

export interface CreateQrAuthSessionInput {
  mode: QrAuthMode;
  targetServerId: string | null;
  expectedClaimState: typeof SERVER_CLAIM_STATE.UNCLAIMED | typeof SERVER_CLAIM_STATE.CLAIMED | null;
  origin: string;
  ip: string;
  now?: number;
}

export interface CreatedQrAuthSession {
  sessionId: string;
  qrSecret: string;
  pollSecret: string;
  qrUrl: string;
  qrDeepLink: string;
  expiresAt: number;
  mode: QrAuthMode;
}

export async function createQrAuthSession(
  db: Database,
  input: CreateQrAuthSessionInput,
): Promise<CreatedQrAuthSession> {
  const now = input.now ?? Date.now();
  const sessionId = randomHex(16);
  const qrSecret = randomBytes(24).toString('base64url');
  const pollSecret = randomBytes(24).toString('base64url');
  const expiresAt = now + QR_AUTH_SESSION_TTL_MS;

  await db.execute(
    `INSERT INTO qr_auth_sessions
       (id, secret_hash, poll_secret_hash, mode, target_server_id, expected_claim_state,
        status, expires_at, created_at, ip)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      sessionId,
      sha256Hex(qrSecret),
      sha256Hex(pollSecret),
      input.mode,
      input.targetServerId,
      input.expectedClaimState,
      QR_AUTH_STATUS.PENDING,
      expiresAt,
      now,
      input.ip,
    ],
  );

  return {
    sessionId,
    qrSecret,
    pollSecret,
    qrUrl: buildQrAuthUrl(input.origin, sessionId, qrSecret),
    qrDeepLink: buildQrAuthDeepLink(sessionId, qrSecret),
    expiresAt,
    mode: input.mode,
  };
}

export interface QrAuthInspectTeam {
  id: string;
  name: string;
  role: string;
}

export type InspectQrAuthResult =
  | {
    ok: true;
    sessionId: string;
    mode: QrAuthMode;
    status: typeof QR_AUTH_STATUS.PENDING;
    expiresAt: number;
    device: {
      serverId: string;
      nodeId: string | null;
      nodeRole: NodeRole;
      os: string | null;
      arch: string | null;
      name: string;
      claimState: typeof SERVER_CLAIM_STATE.UNCLAIMED | typeof SERVER_CLAIM_STATE.CLAIMED;
    } | null;
    teams: QrAuthInspectTeam[];
  }
  | { ok: false; status: 400 | 403 | 404 | 409 | 410; error: string; sessionMissing?: true };

interface QrSessionRow {
  id: string;
  secret_hash: string;
  poll_secret_hash: string;
  mode: string;
  target_server_id: string | null;
  expected_claim_state: string | null;
  status: string;
  claimed_by_user_id: string | null;
  claimed_team_id: string | null;
  device_label: string | null;
  login_exchange_hash: string | null;
  expires_at: number | string;
  confirmed_at: number | string | null;
  consumed_at: number | string | null;
  exchanged_at: number | string | null;
}

async function resolvePublicNodeIdForServer(db: Database, serverId: string, controlledNodeId: string | null): Promise<string | null> {
  if (isControlledNodeId(controlledNodeId)) return controlledNodeId;
  const row = await db.queryOne<{ public_id: string }>(
    `SELECT i.public_id
       FROM remote_desktop_host_endpoints e
       JOIN remote_desktop_public_ids i ON i.host_id = e.host_id AND i.status = 'active'
      WHERE e.server_id = $1
      LIMIT 1`,
    [serverId],
  );
  return row?.public_id ?? null;
}

export async function inspectQrAuthSession(
  db: Database,
  input: { sessionId: string; qrSecret: string; userId: string; now?: number },
): Promise<InspectQrAuthResult> {
  if (!isValidQrAuthId(input.sessionId) || !isValidQrAuthSecret(input.qrSecret)) {
    return { ok: false, status: 400, error: 'invalid_qr_payload' };
  }
  const now = input.now ?? Date.now();
  const row = await db.queryOne<QrSessionRow>(
    `SELECT id, secret_hash, poll_secret_hash, mode, target_server_id, expected_claim_state,
            status, claimed_by_user_id, claimed_team_id, device_label, login_exchange_hash,
            expires_at, confirmed_at, consumed_at, exchanged_at
       FROM qr_auth_sessions
      WHERE id = $1`,
    [input.sessionId],
  );
  if (!row) {
    return { ok: false, status: 404, error: 'invalid_qr_session', sessionMissing: true };
  }
  if (!constantTimeHashMatch(row.secret_hash, input.qrSecret)) {
    return { ok: false, status: 404, error: 'invalid_qr_session' };
  }
  const expiresAt = Number(row.expires_at);
  if (row.status === QR_AUTH_STATUS.EXPIRED || (row.status === QR_AUTH_STATUS.PENDING && expiresAt <= now)) {
    return { ok: false, status: 410, error: 'qr_session_expired' };
  }
  if (row.status !== QR_AUTH_STATUS.PENDING) {
    return { ok: false, status: 409, error: 'qr_session_already_used' };
  }
  if (!isQrAuthMode(row.mode)) {
    return { ok: false, status: 404, error: 'invalid_qr_session' };
  }

  let device: Extract<InspectQrAuthResult, { ok: true }>['device'] = null;
  if (row.target_server_id) {
    const server = await db.queryOne<{
      id: string;
      user_id: string;
      name: string;
      display_name: string | null;
      node_role: string | null;
      os: string | null;
      arch: string | null;
      node_id: string | null;
      claim_state: string | null;
      revoked_at: number | null;
    }>(
      `SELECT id, user_id, name, display_name, node_role, os, arch, node_id, claim_state, revoked_at
         FROM servers
        WHERE id = $1`,
      [row.target_server_id],
    );
    if (!server || server.revoked_at != null) {
      return { ok: false, status: 404, error: 'target_device_not_found' };
    }
    if (server.node_role === NODE_ROLE.CONTROLLED && row.mode !== QR_AUTH_MODE.CLAIM_ONLY) {
      return { ok: false, status: 403, error: 'controlled_node_claim_only' };
    }
    const claimState = server.claim_state === SERVER_CLAIM_STATE.UNCLAIMED
      ? SERVER_CLAIM_STATE.UNCLAIMED
      : SERVER_CLAIM_STATE.CLAIMED;
    if (claimState === SERVER_CLAIM_STATE.CLAIMED && server.user_id !== input.userId) {
      return { ok: false, status: 409, error: 'device_already_claimed' };
    }
    if (claimState === SERVER_CLAIM_STATE.CLAIMED && row.mode === QR_AUTH_MODE.CLAIM_ONLY) {
      return { ok: false, status: 409, error: 'device_already_claimed' };
    }
    const publicNodeId = await resolvePublicNodeIdForServer(db, server.id, server.node_id);
    device = {
      serverId: server.id,
      nodeId: publicNodeId,
      nodeRole: server.node_role === NODE_ROLE.CONTROLLED ? NODE_ROLE.CONTROLLED : NODE_ROLE.FULL,
      os: server.os ?? null,
      arch: server.arch ?? null,
      name: server.display_name ?? server.name,
      claimState,
    };
  }

  const directTeams = await db.query<{ id: string; name: string; role: string }>(
    `SELECT t.id, t.name, tm.role
       FROM teams t
       JOIN team_members tm ON tm.team_id = t.id
      WHERE tm.user_id = $1
      ORDER BY t.name ASC`,
    [input.userId],
  );
  const plugin = getLoadedEnterpriseServerPlugin();
  const teams = plugin?.enrichTeamList
    ? await plugin.enrichTeamList(db, input.userId, directTeams)
    : directTeams;

  return {
    ok: true,
    sessionId: row.id,
    mode: row.mode,
    status: QR_AUTH_STATUS.PENDING,
    expiresAt,
    device,
    teams,
  };
}

class QrConfirmAbortError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 410 | 503,
    readonly code: string,
    readonly reason?: string,
    readonly sessionMissing = false,
  ) {
    super(code);
  }
}

export type ConfirmQrAuthResult =
  | {
    ok: true;
    claimed: boolean;
    serverId: string | null;
    nodeId: string | null;
    teamId: string | null;
    mode: QrAuthMode;
  }
  | { ok: false; status: 400 | 403 | 404 | 409 | 410 | 503; error: string; reason?: string; sessionMissing?: true };

export async function confirmQrAuthSession(
  db: Database,
  input: {
    sessionId: string;
    qrSecret: string;
    userId: string;
    teamId?: string | null;
    deviceLabel?: string | null;
    ip: string;
    now?: number;
  },
): Promise<ConfirmQrAuthResult> {
  if (!isValidQrAuthId(input.sessionId) || !isValidQrAuthSecret(input.qrSecret)) {
    return { ok: false, status: 400, error: 'invalid_qr_payload' };
  }
  const now = input.now ?? Date.now();
  const normalizedTeamId = typeof input.teamId === 'string' && input.teamId.trim().length > 0
    ? input.teamId.trim()
    : null;
  const normalizedLabel = typeof input.deviceLabel === 'string'
    ? input.deviceLabel.replace(/[\r\n\0\t]+/g, ' ').trim().slice(0, 64) || null
    : null;

  let committed: {
    claimed: boolean;
    serverId: string | null;
    nodeId: string | null;
    teamId: string | null;
    mode: QrAuthMode;
    serverName: string | null;
  };

  try {
    committed = await withEnterpriseGuardedTransaction(db, async (tx) => {
      const plugin = getLoadedEnterpriseServerPlugin();
      await assertEnterpriseSchemaGuardInTx(tx, plugin);

      const userActive = await isUserActive(tx, input.userId);
      if (!userActive) {
        throw new QrConfirmAbortError(403, 'account_not_active');
      }

      if (normalizedTeamId) {
        await tx.queryOne<{ id: string }>(
          'SELECT id FROM teams WHERE id = $1 FOR KEY SHARE',
          [normalizedTeamId],
        );
        const directMember = await tx.queryOne<{ role: string }>(
          'SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2 FOR SHARE',
          [normalizedTeamId, input.userId],
        );
        let teamAllowed = Boolean(directMember);
        if (!teamAllowed) {
          const memberships = await resolveEffectiveTeamMemberships(tx, input.userId);
          teamAllowed = memberships.some((m) => m.teamId === normalizedTeamId);
        }
        if (!teamAllowed) {
          throw new QrConfirmAbortError(403, 'team_forbidden');
        }
      }

      const qrRow = await tx.queryOne<QrSessionRow>(
        `SELECT id, secret_hash, poll_secret_hash, mode, target_server_id, expected_claim_state,
                status, claimed_by_user_id, claimed_team_id, device_label, login_exchange_hash,
                expires_at, confirmed_at, consumed_at, exchanged_at
           FROM qr_auth_sessions
          WHERE id = $1
          FOR UPDATE`,
        [input.sessionId],
      );
      if (!qrRow) {
        throw new QrConfirmAbortError(404, 'invalid_qr_session', undefined, true);
      }
      if (!constantTimeHashMatch(qrRow.secret_hash, input.qrSecret)) {
        throw new QrConfirmAbortError(404, 'invalid_qr_session');
      }
      if (qrRow.status === QR_AUTH_STATUS.EXPIRED || (qrRow.status === QR_AUTH_STATUS.PENDING && Number(qrRow.expires_at) <= now)) {
        await tx.execute(
          `UPDATE qr_auth_sessions SET status = $2 WHERE id = $1 AND status = $3`,
          [qrRow.id, QR_AUTH_STATUS.EXPIRED, QR_AUTH_STATUS.PENDING],
        );
        throw new QrConfirmAbortError(410, 'qr_session_expired');
      }
      if (qrRow.status !== QR_AUTH_STATUS.PENDING) {
        throw new QrConfirmAbortError(409, 'qr_session_already_used');
      }
      if (!isQrAuthMode(qrRow.mode)) {
        throw new QrConfirmAbortError(404, 'invalid_qr_session');
      }

      let claimed = false;
      let resolvedNodeId: string | null = null;
      let resolvedServerName: string | null = null;
      let resolvedTeamId = normalizedTeamId;

      if (qrRow.target_server_id) {
        const server = await tx.queryOne<{
          id: string;
          user_id: string;
          team_id: string | null;
          name: string;
          display_name: string | null;
          node_role: string | null;
          node_id: string | null;
          claim_state: string | null;
          revoked_at: number | null;
        }>(
          `SELECT id, user_id, team_id, name, display_name, node_role, node_id, claim_state, revoked_at
             FROM servers
            WHERE id = $1
            FOR UPDATE`,
          [qrRow.target_server_id],
        );
        if (!server || server.revoked_at != null) {
          throw new QrConfirmAbortError(404, 'target_device_not_found');
        }
        if (server.node_role === NODE_ROLE.CONTROLLED && qrRow.mode !== QR_AUTH_MODE.CLAIM_ONLY) {
          throw new QrConfirmAbortError(403, 'controlled_node_claim_only');
        }

        const isUnclaimed = server.claim_state === SERVER_CLAIM_STATE.UNCLAIMED;
        if (!isUnclaimed) {
          if (server.user_id !== input.userId) {
            throw new QrConfirmAbortError(409, 'device_already_claimed');
          }
          if (qrRow.mode === QR_AUTH_MODE.CLAIM_ONLY) {
            throw new QrConfirmAbortError(409, 'device_already_claimed');
          }
          resolvedServerName = server.display_name ?? server.name;
          resolvedTeamId = server.team_id;
          resolvedNodeId = await resolvePublicNodeIdForServer(tx, server.id, server.node_id);
        } else {
          if (server.user_id !== ANONYMOUS_USER_ID) {
            throw new QrConfirmAbortError(409, 'device_already_claimed');
          }
          const limitDecision = await checkEnterpriseAccountBindingLimitInTx(tx, {
            userId: input.userId,
            nodeRole: server.node_role === NODE_ROLE.CONTROLLED ? NODE_ROLE.CONTROLLED : NODE_ROLE.FULL,
            source: 'qr_claim',
          });
          if (!limitDecision.allowed) {
            throw new QrConfirmAbortError(
              limitDecision.status,
              limitDecision.error,
              limitDecision.reason,
            );
          }
          const finalName = normalizedLabel ?? server.display_name ?? server.name;

          // Delete endpoint temporarily inside transaction before transferring composite FKs
          // (`remote_desktop_host_endpoints` references both `(owner_user_id, host_id)` and `(user_id, id)`).
          const endpoint = await tx.queryOne<{ host_id: string; endpoint_role: string; linked_at: number | string }>(
            `DELETE FROM remote_desktop_host_endpoints
              WHERE server_id = $1
              RETURNING host_id, endpoint_role, linked_at`,
            [server.id],
          );

          const updatedServer = await tx.queryOne<{ id: string; name: string; node_id: string | null }>(
            `UPDATE servers
                SET user_id = $2,
                    team_id = $3,
                    name = $4,
                    display_name = $4,
                    claim_state = $5,
                    anonymous_expires_at = NULL
              WHERE id = $1
                AND claim_state = $6
                AND user_id = $7
                AND revoked_at IS NULL
              RETURNING id, name, node_id`,
            [
              server.id,
              input.userId,
              normalizedTeamId,
              finalName,
              SERVER_CLAIM_STATE.CLAIMED,
              SERVER_CLAIM_STATE.UNCLAIMED,
              ANONYMOUS_USER_ID,
            ],
          );
          if (!updatedServer) {
            throw new QrConfirmAbortError(409, 'device_already_claimed');
          }

          if (endpoint) {
            await tx.execute(
              `UPDATE remote_desktop_hosts
                  SET owner_user_id = $2, updated_at = $3
                WHERE id = $1 AND owner_user_id = $4`,
              [endpoint.host_id, input.userId, now, ANONYMOUS_USER_ID],
            );
            await tx.execute(
              `INSERT INTO remote_desktop_host_endpoints
                 (server_id, host_id, owner_user_id, endpoint_role, linked_at)
               VALUES ($1, $2, $3, $4, $5)`,
              [server.id, endpoint.host_id, input.userId, endpoint.endpoint_role, Number(endpoint.linked_at)],
            );
          }

          claimed = true;
          resolvedServerName = updatedServer.name;
          resolvedNodeId = await resolvePublicNodeIdForServer(tx, updatedServer.id, updatedServer.node_id);
        }
      }

      const confirmed = await tx.execute(
        `UPDATE qr_auth_sessions
            SET status = $2,
                claimed_by_user_id = $3,
                claimed_team_id = $4,
                device_label = $5,
                confirmed_at = $6
          WHERE id = $1 AND status = $7`,
        [
          qrRow.id,
          QR_AUTH_STATUS.CONFIRMED,
          input.userId,
          resolvedTeamId,
          normalizedLabel,
          now,
          QR_AUTH_STATUS.PENDING,
        ],
      );
      if (confirmed.changes !== 1) {
        throw new QrConfirmAbortError(409, 'qr_session_already_used');
      }

      return {
        claimed,
        serverId: qrRow.target_server_id,
        nodeId: resolvedNodeId,
        teamId: resolvedTeamId,
        mode: qrRow.mode,
        serverName: resolvedServerName,
      };
    });
  } catch (err) {
    if (err instanceof QrConfirmAbortError) {
      return {
        ok: false,
        status: err.status,
        error: err.code,
        ...(err.reason ? { reason: err.reason } : {}),
        ...(err.sessionMissing ? { sessionMissing: true as const } : {}),
      };
    }
    const guardErr = isEnterpriseSchemaGuardHttpError(err);
    if (guardErr) {
      return { ok: false, status: guardErr.status, error: guardErr.code };
    }
    throw err;
  }

  if (committed.claimed && committed.serverId) {
    const payload = {
      serverId: committed.serverId,
      userId: input.userId,
      teamId: committed.teamId,
      nodeId: committed.nodeId ?? undefined,
      serverName: committed.serverName ?? undefined,
    };
    WsBridge.find(committed.serverId)?.applyClaimTransition(payload);
    void daemonPodRebalancer.publishClaimStatePush(db, payload).catch(() => {});
    void globalTaskHub.notifyAccessChanged(db, { serverId: committed.serverId }).catch(() => {});
  }

  await logAudit(
    {
      userId: input.userId,
      serverId: committed.serverId ?? undefined,
      action: committed.claimed ? 'qr_auth.claim_confirm' : 'qr_auth.login_confirm',
      details: { sessionId: input.sessionId, mode: committed.mode, teamId: committed.teamId },
      ip: input.ip,
    },
    db,
  ).catch(() => {});

  return {
    ok: true,
    claimed: committed.claimed,
    serverId: committed.serverId,
    nodeId: committed.nodeId,
    teamId: committed.teamId,
    mode: committed.mode,
  };
}

export type PollQrAuthResult =
  | { ok: true; status: typeof QR_AUTH_STATUS.PENDING; expiresAt: number }
  | { ok: true; status: typeof QR_AUTH_STATUS.EXPIRED | typeof QR_AUTH_STATUS.CONSUMED | typeof QR_AUTH_STATUS.CANCELLED }
  | {
    ok: true;
    status: typeof QR_AUTH_STATUS.CONFIRMED;
    claimed: boolean;
    serverId: string | null;
    nodeId: string | null;
    teamId: string | null;
    loginExchangeCode?: string;
  }
  | { ok: false; status: 400 | 404; error: string };

export async function pollQrAuthSession(
  db: Database,
  input: { sessionId: string; pollSecret: string; now?: number },
): Promise<PollQrAuthResult> {
  if (!isValidQrAuthId(input.sessionId) || !isValidQrAuthSecret(input.pollSecret)) {
    return { ok: false, status: 400, error: 'invalid_qr_payload' };
  }
  const now = input.now ?? Date.now();

  return db.transaction(async (tx) => {
    const row = await tx.queryOne<QrSessionRow>(
      `SELECT id, secret_hash, poll_secret_hash, mode, target_server_id, expected_claim_state,
              status, claimed_by_user_id, claimed_team_id, device_label, login_exchange_hash,
              expires_at, confirmed_at, consumed_at, exchanged_at
         FROM qr_auth_sessions
        WHERE id = $1
        FOR UPDATE`,
      [input.sessionId],
    );
    if (!row || !constantTimeHashMatch(row.poll_secret_hash, input.pollSecret)) {
      return { ok: false, status: 404, error: 'invalid_qr_session' };
    }

    const expiresAt = Number(row.expires_at);
    if (row.status === QR_AUTH_STATUS.PENDING) {
      if (expiresAt <= now) {
        await tx.execute('UPDATE qr_auth_sessions SET status = $2 WHERE id = $1', [row.id, QR_AUTH_STATUS.EXPIRED]);
        return { ok: true, status: QR_AUTH_STATUS.EXPIRED };
      }
      return { ok: true, status: QR_AUTH_STATUS.PENDING, expiresAt };
    }

    if (row.status === QR_AUTH_STATUS.EXPIRED || row.status === QR_AUTH_STATUS.CANCELLED || row.status === QR_AUTH_STATUS.CONSUMED) {
      return { ok: true, status: row.status };
    }

    if (row.status !== QR_AUTH_STATUS.CONFIRMED) {
      return { ok: false, status: 404, error: 'invalid_qr_session' };
    }

    let nodeId: string | null = null;
    let targetNodeRole: string | null = null;
    if (row.target_server_id) {
      const server = await tx.queryOne<{ node_id: string | null; node_role: string | null }>(
        'SELECT node_id, node_role FROM servers WHERE id = $1',
        [row.target_server_id],
      );
      targetNodeRole = server?.node_role ?? null;
      nodeId = await resolvePublicNodeIdForServer(tx, row.target_server_id, server?.node_id ?? null);
    }

    const canIssueExchange = row.mode === QR_AUTH_MODE.LOGIN_AND_CLAIM
      && targetNodeRole !== NODE_ROLE.CONTROLLED;
    const rawExchangeCode = canIssueExchange
      ? randomBytes(32).toString('base64url')
      : null;
    const exchangeHash = rawExchangeCode ? sha256Hex(rawExchangeCode) : null;

    const updated = await tx.execute(
      `UPDATE qr_auth_sessions
          SET status = $2,
              consumed_at = $3,
              login_exchange_hash = $4
        WHERE id = $1 AND status = $5`,
      [row.id, QR_AUTH_STATUS.CONSUMED, now, exchangeHash, QR_AUTH_STATUS.CONFIRMED],
    );
    if (updated.changes !== 1) {
      return { ok: true, status: QR_AUTH_STATUS.CONSUMED };
    }

    return {
      ok: true,
      status: QR_AUTH_STATUS.CONFIRMED,
      claimed: Boolean(row.target_server_id),
      serverId: row.target_server_id,
      nodeId,
      teamId: row.claimed_team_id,
      ...(rawExchangeCode ? { loginExchangeCode: rawExchangeCode } : {}),
    };
  });
}

export type ExchangeQrAuthResult =
  | {
    ok: true;
    apiKey: string | null;
    userId: string;
    keyId: string | null;
    serverId: string | null;
    nodeId: string | null;
  }
  | { ok: false; status: 400 | 401 | 403 | 404 | 409; error: string };

export async function exchangeQrAuthSession(
  db: Database,
  input: {
    sessionId: string;
    pollSecret: string;
    loginExchangeCode: string;
    browserSession?: boolean;
    ip: string;
    now?: number;
  },
): Promise<ExchangeQrAuthResult> {
  if (
    !isValidQrAuthId(input.sessionId)
    || !isValidQrAuthSecret(input.pollSecret)
    || !isValidQrAuthSecret(input.loginExchangeCode)
  ) {
    return { ok: false, status: 400, error: 'invalid_qr_payload' };
  }
  const now = input.now ?? Date.now();
  const exchangeHash = sha256Hex(input.loginExchangeCode);

  const txOutcome = await db.transaction(async (tx) => {
    const row = await tx.queryOne<QrSessionRow>(
      `SELECT id, secret_hash, poll_secret_hash, mode, target_server_id, expected_claim_state,
              status, claimed_by_user_id, claimed_team_id, device_label, login_exchange_hash,
              expires_at, confirmed_at, consumed_at, exchanged_at
         FROM qr_auth_sessions
        WHERE id = $1
        FOR UPDATE`,
      [input.sessionId],
    );
    if (!row || !constantTimeHashMatch(row.poll_secret_hash, input.pollSecret)) {
      return { ok: false as const, status: 404 as const, error: 'invalid_qr_session' };
    }
    if (row.mode !== QR_AUTH_MODE.LOGIN_AND_CLAIM || !row.claimed_by_user_id) {
      return { ok: false as const, status: 400 as const, error: 'login_exchange_unsupported' };
    }
    if (row.target_server_id) {
      const targetServer = await tx.queryOne<{ node_role: string | null }>(
        'SELECT node_role FROM servers WHERE id = $1 FOR KEY SHARE',
        [row.target_server_id],
      );
      if (targetServer?.node_role === NODE_ROLE.CONTROLLED) {
        return { ok: false as const, status: 403 as const, error: 'controlled_node_claim_only' };
      }
    }
    if (row.exchanged_at != null || row.status !== QR_AUTH_STATUS.CONSUMED || !row.login_exchange_hash) {
      return { ok: false as const, status: 409 as const, error: 'exchange_already_used' };
    }
    if (!constantTimeHashMatch(row.login_exchange_hash, input.loginExchangeCode)
      || Number(row.consumed_at ?? 0) + QR_AUTH_EXCHANGE_TTL_MS <= now) {
      return { ok: false as const, status: 401 as const, error: 'invalid_or_expired_exchange_code' };
    }
    if (!await isUserActive(tx, row.claimed_by_user_id)) {
      return { ok: false as const, status: 403 as const, error: 'account_not_active' };
    }

    const claimedExchange = await tx.execute(
      `UPDATE qr_auth_sessions
          SET exchanged_at = $2, login_exchange_hash = NULL
        WHERE id = $1 AND exchanged_at IS NULL AND login_exchange_hash = $3`,
      [row.id, now, exchangeHash],
    );
    if (claimedExchange.changes !== 1) {
      return { ok: false as const, status: 409 as const, error: 'exchange_already_used' };
    }

    let rawApiKey: string | null = null;
    let keyId: string | null = null;
    if (!input.browserSession) {
      rawApiKey = `deck_${randomHex(32)}`;
      const keyHash = sha256Hex(rawApiKey);
      keyId = randomHex(16);
      const label = row.device_label?.trim() || 'Desktop QR login';

      await tx.execute(
        'INSERT INTO api_keys (id, user_id, key_hash, label, created_at) VALUES ($1, $2, $3, $4, $5)',
        [keyId, row.claimed_by_user_id, keyHash, label, now],
      );
    }

    let nodeId: string | null = null;
    if (row.target_server_id) {
      const server = await tx.queryOne<{ node_id: string | null }>(
        'SELECT node_id FROM servers WHERE id = $1',
        [row.target_server_id],
      );
      nodeId = await resolvePublicNodeIdForServer(tx, row.target_server_id, server?.node_id ?? null);
    }

    return {
      ok: true as const,
      apiKey: rawApiKey,
      userId: row.claimed_by_user_id,
      keyId,
      serverId: row.target_server_id,
      nodeId,
    };
  });

  if (txOutcome.ok) {
    await logAudit(
      {
        userId: txOutcome.userId,
        serverId: txOutcome.serverId ?? undefined,
        action: 'qr_auth.exchange',
        details: {
          sessionId: input.sessionId,
          ...(txOutcome.keyId ? { keyId: txOutcome.keyId } : { browserSession: true }),
        },
        ip: input.ip,
      },
      db,
    ).catch(() => {});
  }
  return txOutcome;
}
