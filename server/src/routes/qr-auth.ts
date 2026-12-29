import { Hono } from 'hono';
import { z } from 'zod';
import type { Env } from '../env.js';
import { requireAuth } from '../security/authorization.js';
import { sha256Hex } from '../security/crypto.js';
import { rateLimiter } from '../security/lockout.js';
import { isUserStatusActive } from '../../../shared/user-status.js';
import { SERVER_ID_HEADER } from '../../../shared/http-header-names.js';
import { NODE_ROLE } from '../../../shared/remote-exec.js';
import {
  ANONYMOUS_USER_ID,
  QR_AUTH_CREATE_PER_IP_MINUTELY,
  QR_AUTH_CREATE_PER_SERVER_MINUTELY,
  QR_AUTH_MODE,
  QR_AUTH_POLL_PER_IP_MINUTELY,
  QR_AUTH_STATUS,
  SERVER_CLAIM_STATE,
} from '../../../shared/anonymous-qr-auth.js';
import { getLoadedEnterpriseServerPlugin } from '../enterprise-host.js';
import {
  confirmQrAuthSession,
  createQrAuthSession,
  exchangeQrAuthSession,
  inspectQrAuthSession,
  pollQrAuthSession,
} from '../services/qr-auth.js';
import { resolveCanonicalServerUrl } from './enroll.js';
import { issueBrowserSessionForUser } from './passkey-auth.js';

export const qrAuthRoutes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();

const CREATE_SCHEMA = z.object({
  mode: z.enum([QR_AUTH_MODE.CLAIM_ONLY, QR_AUTH_MODE.LOGIN_AND_CLAIM]).optional(),
}).strict();

const CONFIRM_SCHEMA = z.object({
  sessionId: z.string().min(16).max(64),
  qrSecret: z.string().min(24).max(128),
  teamId: z.string().min(1).max(128).nullable().optional(),
  deviceLabel: z.string().min(1).max(64).nullable().optional(),
}).strict();

const POLL_SCHEMA = z.object({
  sessionId: z.string().min(16).max(64),
  pollSecret: z.string().min(24).max(128),
}).strict();

const EXCHANGE_SCHEMA = z.object({
  sessionId: z.string().min(16).max(64),
  pollSecret: z.string().min(24).max(128),
  loginExchangeCode: z.string().min(24).max(128),
  browserSession: z.boolean().optional(),
}).strict();

function resolveQrOrigin(c: { req: { url: string }; env: Env }): string | null {
  return resolveCanonicalServerUrl(c);
}

function extractPluginHttpError(err: unknown): { status: 400 | 401 | 403 | 404 | 409 | 410 | 429 | 500 | 502 | 503; error: string } | null {
  if (!err || typeof err !== 'object') return null;
  const rec = err as { status?: unknown; error?: unknown; code?: unknown };
  if (typeof rec.status !== 'number' || !Number.isInteger(rec.status) || rec.status < 400 || rec.status > 599) {
    return null;
  }
  const errorStr = typeof rec.error === 'string' && rec.error.trim().length > 0
    ? rec.error.trim()
    : typeof rec.code === 'string' && rec.code.trim().length > 0
      ? rec.code.trim()
      : null;
  if (!errorStr) return null;
  const status = (
    rec.status === 400 || rec.status === 401 || rec.status === 403 || rec.status === 404
    || rec.status === 409 || rec.status === 410 || rec.status === 429
    || rec.status === 500 || rec.status === 502 || rec.status === 503
  )
    ? rec.status
    : (rec.status >= 500 ? 500 : 400);
  return { status, error: errorStr };
}

// POST /api/qr-auth/create — initiated by daemon/node (`X-Server-Id` + `Bearer`) or desktop UI (`login_and_claim`)
qrAuthRoutes.post('/create', async (c) => {
  const ip = (c.get('clientIp' as never) as string | undefined) ?? 'unknown';
  if (!rateLimiter.check(`qr-create:ip:${ip}`, QR_AUTH_CREATE_PER_IP_MINUTELY, 60_000)) {
    return c.json({ error: 'rate_limited', retryAfter: 60 }, 429);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = CREATE_SCHEMA.safeParse(body ?? {});
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);

  const authHeader = c.req.header('Authorization');
  const daemonServerId = c.req.header(SERVER_ID_HEADER);
  let targetServerId: string | null = null;
  let targetNodeRole: string | null = null;
  let expectedClaimState: typeof SERVER_CLAIM_STATE.UNCLAIMED | typeof SERVER_CLAIM_STATE.CLAIMED | null = null;

  if (authHeader !== undefined || daemonServerId !== undefined) {
    if (!authHeader?.startsWith('Bearer ') || !daemonServerId) {
      return c.json({ error: 'unauthorized' }, 401);
    }
    const token = authHeader.slice(7);
    const server = await c.env.DB.queryOne<{
      id: string;
      token_hash: string;
      user_id: string;
      node_role: string | null;
      claim_state: string | null;
      revoked_at: number | null;
      owner_status: string | null;
    }>(
      `SELECT id, token_hash, user_id, node_role, claim_state, revoked_at,
              (SELECT u.status FROM users u WHERE u.id = servers.user_id) AS owner_status
         FROM servers
        WHERE id = $1`,
      [daemonServerId],
    );
    if (!server || sha256Hex(token) !== server.token_hash || server.revoked_at != null) {
      return c.json({ error: 'unauthorized' }, 401);
    }
    const isUnclaimed = server.claim_state === SERVER_CLAIM_STATE.UNCLAIMED
      && server.user_id === ANONYMOUS_USER_ID;
    if (!isUnclaimed && !isUserStatusActive(server.owner_status)) {
      return c.json({ error: 'unauthorized' }, 401);
    }
    if (!rateLimiter.check(`qr-create:srv:${server.id}`, QR_AUTH_CREATE_PER_SERVER_MINUTELY, 60_000)) {
      return c.json({ error: 'rate_limited', retryAfter: 60 }, 429);
    }
    targetServerId = server.id;
    targetNodeRole = server.node_role;
    expectedClaimState = isUnclaimed ? SERVER_CLAIM_STATE.UNCLAIMED : SERVER_CLAIM_STATE.CLAIMED;
  }

  const mode = parsed.data.mode ?? (targetServerId ? QR_AUTH_MODE.CLAIM_ONLY : QR_AUTH_MODE.LOGIN_AND_CLAIM);
  if (!targetServerId && mode !== QR_AUTH_MODE.LOGIN_AND_CLAIM) {
    return c.json({ error: 'device_credential_required' }, 401);
  }
  if (targetServerId && targetNodeRole === NODE_ROLE.CONTROLLED && mode !== QR_AUTH_MODE.CLAIM_ONLY) {
    return c.json({ error: 'controlled_node_claim_only' }, 403);
  }
  if (expectedClaimState === SERVER_CLAIM_STATE.CLAIMED && mode === QR_AUTH_MODE.CLAIM_ONLY) {
    return c.json({ error: 'device_already_claimed' }, 409);
  }

  const origin = resolveQrOrigin(c);
  if (!origin) return c.json({ error: 'canonical_server_url_required' }, 403);

  const created = await createQrAuthSession(c.env.DB, {
    mode,
    targetServerId,
    expectedClaimState,
    origin,
    ip,
  });

  return c.json(created, 201);
});

// GET /api/qr-auth/inspect — mobile app inspects QR payload before user confirms (does not consume)
qrAuthRoutes.get('/inspect', requireAuth({ refuseDaemonCredential: true, refuseCompanionCredential: true }), async (c) => {
  const userId = c.get('userId' as never) as string;
  const sessionId = c.req.query('s') ?? '';
  const qrSecret = c.req.query('t') ?? '';

  const res = await inspectQrAuthSession(c.env.DB, { sessionId, qrSecret, userId });
  if (!res.ok) {
    if (res.status === 404) {
      const plugin = getLoadedEnterpriseServerPlugin();
      if (typeof plugin?.inspectExternalQrClaim === 'function') {
        let ext: Awaited<ReturnType<NonNullable<typeof plugin.inspectExternalQrClaim>>>;
        try {
          ext = await plugin.inspectExternalQrClaim(c.env.DB, sessionId, qrSecret);
        } catch (err) {
          const mapped = extractPluginHttpError(err);
          if (mapped) return c.json({ error: mapped.error }, mapped.status);
          throw err;
        }
        if (ext.handled && ext.claim) {
          if (ext.claim.status !== QR_AUTH_STATUS.PENDING) {
            if (ext.claim.status === QR_AUTH_STATUS.EXPIRED) {
              return c.json({ error: 'qr_session_expired' }, 410);
            }
            return c.json({ error: 'qr_session_already_used' }, 409);
          }
          return c.json({
            ok: true as const,
            sessionId: ext.claim.claimId,
            mode: QR_AUTH_MODE.CLAIM_ONLY,
            status: QR_AUTH_STATUS.PENDING,
            expiresAt: typeof ext.claim.expiresAt === 'number' ? ext.claim.expiresAt : Date.now() + 300_000,
            device: {
              serverId: ext.claim.claimId,
              nodeId: null,
              nodeRole: NODE_ROLE.CONTROLLED,
              os: ext.claim.platform ?? null,
              arch: null,
              name: ext.claim.deviceLabel || ext.claim.claimId,
              claimState: SERVER_CLAIM_STATE.UNCLAIMED,
            },
            teams: [],
          });
        }
      }
    }
    return c.json({ error: res.error }, res.status);
  }
  return c.json(res);
});

// POST /api/qr-auth/confirm — authenticated mobile app confirms login and/or atomic device claiming
qrAuthRoutes.post('/confirm', requireAuth({ refuseDaemonCredential: true, refuseCompanionCredential: true }), async (c) => {
  const userId = c.get('userId' as never) as string;
  const ip = (c.get('clientIp' as never) as string | undefined) ?? 'unknown';
  const body = await c.req.json().catch(() => null);
  const parsed = CONFIRM_SCHEMA.safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);

  const res = await confirmQrAuthSession(c.env.DB, {
    sessionId: parsed.data.sessionId,
    qrSecret: parsed.data.qrSecret,
    userId,
    teamId: parsed.data.teamId,
    deviceLabel: parsed.data.deviceLabel,
    ip,
  });
  if (!res.ok) {
    if (res.status === 404) {
      const plugin = getLoadedEnterpriseServerPlugin();
      if (typeof plugin?.confirmExternalQrClaim === 'function') {
        let ext: Awaited<ReturnType<NonNullable<typeof plugin.confirmExternalQrClaim>>>;
        try {
          ext = await plugin.confirmExternalQrClaim(
            c.env.DB,
            userId,
            parsed.data.sessionId,
            parsed.data.qrSecret,
            resolveQrOrigin(c) ?? undefined,
          );
        } catch (err) {
          const mapped = extractPluginHttpError(err);
          if (mapped) return c.json({ error: mapped.error }, mapped.status);
          throw err;
        }
        if (ext.handled) {
          if (ext.result?.ok) {
            return c.json({
              ok: true as const,
              claimed: true,
              serverId: ext.result.controlledServerId ?? ext.result.deviceId ?? null,
              nodeId: ext.result.controlledNodeId ?? null,
              teamId: null,
              mode: QR_AUTH_MODE.CLAIM_ONLY,
            });
          }
          return c.json({ error: 'claim_failed' }, 409);
        }
      }
    }
    return c.json(
      { error: res.error, ...(res.reason ? { reason: res.reason } : {}) },
      res.status,
    );
  }
  return c.json(res);
});

// POST /api/qr-auth/poll — node/desktop local UI polls with sessionId + pollSecret
qrAuthRoutes.post('/poll', async (c) => {
  const ip = (c.get('clientIp' as never) as string | undefined) ?? 'unknown';
  if (!rateLimiter.check(`qr-poll:ip:${ip}`, QR_AUTH_POLL_PER_IP_MINUTELY, 60_000)) {
    return c.json({ error: 'rate_limited', retryAfter: 60 }, 429);
  }
  const body = await c.req.json().catch(() => null);
  const parsed = POLL_SCHEMA.safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);

  const res = await pollQrAuthSession(c.env.DB, parsed.data);
  if (!res.ok) return c.json({ error: res.error }, res.status);
  return c.json(res);
});

// POST /api/qr-auth/exchange — desktop local UI exchanges one-time loginExchangeCode for an API key or browser cookies
qrAuthRoutes.post('/exchange', async (c) => {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
  const ip = (c.get('clientIp' as never) as string | undefined) ?? 'unknown';
  if (!rateLimiter.check(`qr-exchange:ip:${ip}`, QR_AUTH_CREATE_PER_IP_MINUTELY, 60_000)) {
    return c.json({ error: 'rate_limited', retryAfter: 60 }, 429);
  }
  const body = await c.req.json().catch(() => null);
  const parsed = EXCHANGE_SCHEMA.safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);

  const browserSession = parsed.data.browserSession === true;
  const res = await exchangeQrAuthSession(c.env.DB, {
    sessionId: parsed.data.sessionId,
    pollSecret: parsed.data.pollSecret,
    loginExchangeCode: parsed.data.loginExchangeCode,
    browserSession,
    ip,
  });
  if (!res.ok) return c.json({ error: res.error }, res.status);
  if (browserSession) {
    const sessionRes = await issueBrowserSessionForUser(c, res.userId);
    if (!sessionRes.ok) return c.json({ error: sessionRes.error }, sessionRes.status);
    return c.json({
      ok: true,
      userId: res.userId,
      serverId: res.serverId,
      nodeId: res.nodeId,
    });
  }
  return c.json(res);
});
