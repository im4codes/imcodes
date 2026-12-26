import { Hono } from 'hono';
import type { Env } from '../env.js';
import { randomHex, sha256Hex, signJwt } from '../security/crypto.js';
import { createServer, getServerById, updateServerToken } from '../db/queries.js';
import {
  checkEnterpriseAccountBindingLimitInTx,
  getLoadedEnterpriseServerPlugin,
  isEnterpriseSchemaGuardHttpError,
  withEnterpriseGuardedTransaction,
} from '../enterprise-host.js';
import { logAudit } from '../security/audit.js';
import { scheduleDeviceBindNotification } from '../services/device-bind-notification.js';
import { requireAuth } from '../security/authorization.js';
import { rateLimiter } from '../security/lockout.js';
import { activeUserExistsSql, alignedSessionIssuedAt, loadUserAccess } from '../security/user-status.js';
import { isUserStatusActive, USER_STATUS, userStatusDenialCode } from '../../../shared/user-status.js';
import {
  EPHEMERAL_BIND_TOKEN_SUBROUTE,
  EPHEMERAL_BIND_TOKEN_TTL_SECONDS,
} from '../../../shared/api-key-bind.js';
import { EPHEMERAL_BIND_JWT_TYPE } from '../../../shared/auth-token-types.js';
import { WsBridge } from '../ws/bridge.js';
import { invalidateMachineAdmissionCacheAndNotify } from '../share/machine-admission-cache.js';
import { NODE_ROLE, NODE_ROLE_REFUSAL } from '../../../shared/remote-exec.js';
import { z } from 'zod';

export const bindRoutes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();

const BIND_CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes

// POST /api/bind/initiate — user starts bind flow, gets a short code
bindRoutes.post('/initiate', requireAuth(), async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = z.object({ serverName: z.string() }).safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);

  const userId = c.get('userId' as never) as string;
  const { serverName } = parsed.data;
  const code = randomHex(4).toUpperCase(); // 8-char hex code
  const expiresAt = Date.now() + BIND_CODE_TTL_MS;

  await c.env.DB.execute(
    'INSERT INTO pending_binds (code, user_id, server_name, expires_at, created_at) VALUES ($1, $2, $3, $4, $5)',
    [code, userId, serverName, expiresAt, Date.now()],
  );

  return c.json({ code, expiresAt });
});

// POST /api/bind/confirm — daemon confirms the bind code and receives auth token
bindRoutes.post('/confirm', async (c) => {
  const ip = c.get('clientIp' as never) as string ?? 'unknown';
  if (!(await rateLimiter.checkAsync(`bind-confirm:${ip}`, 20, 60_000))) {
    return c.json({ error: 'rate_limited', retryAfter: 60 }, 429);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = z.object({ code: z.string() }).safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);

  const { code } = parsed.data;
  const rawToken = randomHex(32);
  const tokenHash = sha256Hex(rawToken);
  const serverId = randomHex(16);

  const hasLimitHook = Boolean(getLoadedEnterpriseServerPlugin()?.checkAccountBindingLimitInTx);
  let confirmResult:
    | { kind: 'ok'; row: { code: string; user_id: string; server_name: string } }
    | { kind: 'invalid' }
    | { kind: 'denied'; status: 400 | 403 | 404 | 409; error: string; reason?: string };
  try {
    confirmResult = await withEnterpriseGuardedTransaction(c.env.DB, async (tx) => {
      const now = Date.now();
      if (hasLimitHook) {
        const candidate = await tx.queryOne<{ code: string; user_id: string; server_name: string }>(
          `SELECT code, user_id, server_name FROM pending_binds WHERE code = $1 AND expires_at > $2 AND ${activeUserExistsSql('user_id')} FOR UPDATE`,
          [code, now],
        );
        if (!candidate) return { kind: 'invalid' as const };
        const limitDecision = await checkEnterpriseAccountBindingLimitInTx(tx, {
          userId: candidate.user_id,
          nodeRole: NODE_ROLE.FULL,
          source: 'bind_confirm',
        });
        if (!limitDecision.allowed) {
          return {
            kind: 'denied' as const,
            status: limitDecision.status,
            error: limitDecision.error,
            ...(limitDecision.reason ? { reason: limitDecision.reason } : {}),
          };
        }
      }
      const row = await tx.queryOne<{ code: string; user_id: string; server_name: string }>(
        `DELETE FROM pending_binds WHERE code = $1 AND expires_at > $2 AND ${activeUserExistsSql('user_id')} RETURNING code, user_id, server_name`,
        [code, now],
      );
      if (!row) return { kind: 'invalid' as const };
      await createServer(tx, serverId, row.user_id, row.server_name, tokenHash);
      return { kind: 'ok' as const, row };
    });
  } catch (err) {
    const guardErr = isEnterpriseSchemaGuardHttpError(err);
    if (guardErr) return c.json({ error: guardErr.code }, guardErr.status);
    throw err;
  }

  if (confirmResult.kind === 'denied') {
    return c.json(
      { error: confirmResult.error, ...(confirmResult.reason ? { reason: confirmResult.reason } : {}) },
      confirmResult.status,
    );
  }
  if (confirmResult.kind === 'invalid') return c.json({ error: 'invalid_code' }, 404);
  const pending = confirmResult.row;

  await logAudit({ userId: pending.user_id, action: 'bind.confirm', ip, details: { serverId } }, c.env.DB);
  scheduleDeviceBindNotification(c.env.DB, c.env, {
    userId: pending.user_id,
    serverId,
    deviceName: pending.server_name,
    source: 'daemon_confirm',
    clientIp: ip,
  });

  return c.json({ serverId, token: rawToken });
});

// POST /api/bind/ephemeral-token — mint short-lived bind credential without writing to api_keys
bindRoutes.post(
  EPHEMERAL_BIND_TOKEN_SUBROUTE,
  requireAuth({
    refuseDaemonCredential: true,
    refuseCompanionCredential: true,
    allowedCredentialKinds: ['interactive'],
  }),
  async (c) => {
    if (!c.env.JWT_SIGNING_KEY) {
      return c.json({ error: 'server_misconfigured' }, 500);
    }
    const userId = c.get('userId' as never) as string;
    const authSva = c.get('authSessionsValidAfter' as never) as number | undefined;
    const authIssuedAt = c.get('authIssuedAt' as never) as number | undefined;
    const access = await loadUserAccess(c.env.DB, userId);
    if (!access || !isUserStatusActive(access.status)) {
      return c.json({ error: 'unauthorized' }, 401);
    }
    if (
      (authSva !== undefined && access.sessionsValidAfter !== authSva)
      || (authIssuedAt !== undefined && access.sessionsValidAfter > 0 && authIssuedAt * 1000 < access.sessionsValidAfter)
    ) {
      return c.json({ error: userStatusDenialCode(USER_STATUS.DISABLED) }, 403);
    }

    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const iat = alignedSessionIssuedAt(access.sessionsValidAfter, nowMs);
    const exp = nowSec + EPHEMERAL_BIND_TOKEN_TTL_SECONDS;
    const token = signJwt(
      {
        type: EPHEMERAL_BIND_JWT_TYPE,
        sub: userId,
        sva: access.sessionsValidAfter,
        jti: randomHex(16),
        iat,
        exp,
      },
      c.env.JWT_SIGNING_KEY,
      EPHEMERAL_BIND_TOKEN_TTL_SECONDS,
    );
    const rawServerUrl = typeof c.env.SERVER_URL === 'string' ? c.env.SERVER_URL.trim() : '';
    const baseUrl = (rawServerUrl || new URL(c.req.url).origin).replace(/\/+$/, '');
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
    return c.json({
      token,
      expiresAt: exp * 1000,
      bindUrl: `${baseUrl}/bind/${token}`,
    }, 201);
  },
);

// POST /api/bind/direct — single-step bind for web-authenticated users (API key already in hand)
bindRoutes.post('/direct', requireAuth({ refuseDaemonCredential: true, refuseCompanionCredential: true, allowBindOnlyKey: true }), async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = z.object({ serverName: z.string().min(1).max(64) }).safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);

  const userId = c.get('userId' as never) as string;
  const keyId = c.get('keyId' as never) as string | undefined;
  const { serverName } = parsed.data;

  const rawToken = randomHex(32);
  const tokenHash = sha256Hex(rawToken);
  const serverId = randomHex(16);

  let directResult:
    | { kind: 'ok' }
    | { kind: 'denied'; status: 400 | 403 | 404 | 409; error: string; reason?: string };
  try {
    directResult = await withEnterpriseGuardedTransaction(c.env.DB, async (tx) => {
      const limitDecision = await checkEnterpriseAccountBindingLimitInTx(tx, {
        userId,
        nodeRole: NODE_ROLE.FULL,
        source: 'bind_direct',
      });
      if (!limitDecision.allowed) {
        return {
          kind: 'denied' as const,
          status: limitDecision.status,
          error: limitDecision.error,
          ...(limitDecision.reason ? { reason: limitDecision.reason } : {}),
        };
      }
      await createServer(tx, serverId, userId, serverName, tokenHash, keyId);
      return { kind: 'ok' as const };
    });
  } catch (err) {
    const guardErr = isEnterpriseSchemaGuardHttpError(err);
    if (guardErr) return c.json({ error: guardErr.code }, guardErr.status);
    throw err;
  }
  if (directResult.kind === 'denied') {
    return c.json(
      { error: directResult.error, ...(directResult.reason ? { reason: directResult.reason } : {}) },
      directResult.status,
    );
  }

  const ip = c.get('clientIp' as never) as string ?? 'unknown';
  await logAudit({ userId, action: 'bind.direct', ip, details: { serverId } }, c.env.DB);
  scheduleDeviceBindNotification(c.env.DB, c.env, {
    userId,
    serverId,
    deviceName: serverName,
    source: 'daemon_bind',
    keyId,
    clientIp: ip,
  });

  return c.json({ serverId, token: rawToken, serverName }, 201);
});

// POST /api/bind/rebind — replace token for an existing server (--force re-bind)
// Authenticated via Bearer API key (same as /direct). Requires serverId to match the caller's user.
bindRoutes.post('/rebind', requireAuth({ refuseDaemonCredential: true, refuseCompanionCredential: true, allowBindOnlyKey: true }), async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = z.object({ serverId: z.string(), serverName: z.string().min(1).max(64) }).safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);

  const userId = c.get('userId' as never) as string;
  const keyId = c.get('keyId' as never) as string | undefined;
  const { serverId, serverName } = parsed.data;

  const rawToken = randomHex(32);
  const tokenHash = sha256Hex(rawToken);

  const updated = await updateServerToken(c.env.DB, serverId, userId, tokenHash, serverName, keyId);
  if (!updated) return c.json({ error: 'not_found' }, 404);
  await invalidateMachineAdmissionCacheAndNotify(c.env.DB, { serverId, userId, reason: 'token_rotated' });

  // Evict the existing daemon WebSocket so it must reconnect with the new token
  try { WsBridge.get(serverId).kickDaemon(); } catch { /* bridge may not exist yet */ }

  const ip = c.get('clientIp' as never) as string ?? 'unknown';
  await logAudit({ userId, action: 'bind.rebind', ip, details: { serverId } }, c.env.DB);
  scheduleDeviceBindNotification(c.env.DB, c.env, {
    userId,
    serverId,
    deviceName: serverName,
    source: 'daemon_rebind',
    keyId,
    clientIp: ip,
  });

  return c.json({ token: rawToken });
});

// POST /api/bind/verify — verify a daemon auth token
bindRoutes.post('/verify', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = z.object({ serverId: z.string(), token: z.string() }).safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);

  const { serverId, token } = parsed.data;
  const server = await getServerById(c.env.DB, serverId);

  // An unknown server, a wrong token and a revoked credential are one answer.
  // Distinguishing them told an unauthenticated caller whether a serverId
  // exists and whether its token was ever real; `not_found` did exactly that.
  if (!server
    || sha256Hex(token) !== server.token_hash
    || server.revoked_at != null) {
    return c.json({ error: 'unauthorized' }, 401);
  }

  // Role is checked only after the token verifies, so this cannot be used to
  // probe which serverIds are controlled nodes.
  if (server.node_role === NODE_ROLE.CONTROLLED) {
    return c.json({ error: 'forbidden', reason: NODE_ROLE_REFUSAL.CONTROLLED_NODE }, 403);
  }

  // The sole caller (src/bind/bind-flow.ts) checks `response.ok` and never
  // reads the body. Returning the owner's user id handed account identity to
  // anyone holding a machine token.
  return c.json({ ok: true });
});
