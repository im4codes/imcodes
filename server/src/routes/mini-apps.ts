/**
 * Pod-sticky flat REST routes for Mini-Apps Runtime management (`/api/mini-apps`).
 * All endpoints carry `?serverId=` for pod-sticky ingress routing and strictly
 * require owner direct membership on a non-`controlled_node` server.
 */
import { Hono, type Context } from 'hono';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import { requireAuth, resolveServerMembershipRole } from '../security/authorization.js';
import {
  daemonScopeFailure,
  resolveDaemonCallerAuthority,
  type DaemonCallerAuthority,
} from '../security/daemon-scope.js';
import { WsBridge } from '../ws/bridge.js';
import { daemonPodRebalancer } from '../ws/daemon-pod-rebalance.js';
import type { MiniAppsRpcParams } from '../ws/mini-apps-rpc.js';
import { resolveStandardServerTunnelAccess } from './share-http-auth.js';
import {
  MINI_APP_ERROR_CODE,
  MINI_APPS_LIMITS,
  MINI_APPS_WS_MESSAGE_TYPES,
  isValidMiniAppId,
  sanitizeMiniAppDownloadFilename,
  type MiniAppBackupRpcPayload,
  type MiniAppErrorCode,
  type MiniAppWsRpcOutcome,
} from '../../../shared/mini-apps.js';

type MiniAppsAppEnv = {
  Bindings: Env;
  Variables: {
    userId: string;
    daemonCallerAuthority?: Extract<DaemonCallerAuthority, { ok: true }>;
  };
};

export interface MiniAppsBridgeLike {
  isDaemonConnected?: () => boolean;
  sendMiniAppsRpc?: (params: MiniAppsRpcParams) => Promise<MiniAppWsRpcOutcome>;
}

export interface MiniAppsRouteDeps {
  getBridge?: (serverId: string) => MiniAppsBridgeLike | null;
  requestDaemonRebalance?: (serverId: string, db: Database) => void;
}

let customDeps: MiniAppsRouteDeps | null = null;

export function setMiniAppsRouteDepsForTests(deps: MiniAppsRouteDeps | null): void {
  customDeps = deps;
}

export const miniAppsRoutes = new Hono<MiniAppsAppEnv>();

miniAppsRoutes.use('/*', requireAuth());
miniAppsRoutes.use('/*', async (c, next) => {
  const authority = await resolveDaemonCallerAuthority(c, { denyParticipant: true });
  if (!authority.ok) return daemonScopeFailure(c, authority);
  c.set('daemonCallerAuthority', authority);
  await next();
  return;
});

function errorStatusForCode(code: MiniAppErrorCode | undefined): 400 | 403 | 404 | 413 | 500 | 501 | 503 | 504 {
  switch (code) {
    case 'invalid_app_id':
    case MINI_APP_ERROR_CODE.INVALID_REQUEST:
    case 'invalid_manifest':
    case 'invalid_path':
    case 'invalid_env_key':
    case 'invalid_archive':
    case 'symlink_escape':
      return 400;
    case 'forbidden':
    case 'controlled_node_denied':
      return 403;
    case 'app_not_found':
      return 404;
    case 'backup_too_large':
    case 'deploy_too_large':
      return 413;
    case 'unsupported':
      return 501;
    case 'daemon_offline':
      return 503;
    case 'timeout':
      return 504;
    default:
      return 500;
  }
}

function triggerDaemonRebalance(serverId: string, db: Database): void {
  const fn = customDeps?.requestDaemonRebalance;
  try {
    if (fn) {
      fn(serverId, db);
    } else if (typeof daemonPodRebalancer.requestDaemonRebalance === 'function') {
      daemonPodRebalancer.requestDaemonRebalance(serverId, db);
    }
  } catch {
    // Rebalance scheduling is best-effort and must not mask the 503 response.
  }
}

async function authorizeMiniAppsOwner(
  c: Context<MiniAppsAppEnv>,
): Promise<{ ok: true; serverId: string } | { ok: false; response: Response }> {
  const serverId = (c.req.query('serverId') ?? '').trim();
  if (!serverId) {
    return {
      ok: false,
      response: c.json({ ok: false, error: MINI_APP_ERROR_CODE.INVALID_REQUEST, message: 'serverId query parameter is required' }, 400),
    };
  }
  const userId = c.get('userId');
  const access = await resolveStandardServerTunnelAccess(c.env.DB, { serverId, userId });
  if (!access.ok) {
    if (access.reason === 'controlled_node_denied') {
      return {
        ok: false,
        response: c.json(
          { ok: false, error: 'controlled_node_denied', message: 'Mini-Apps are not supported on controlled nodes' },
          403,
        ),
      };
    }
    if (access.reason === 'server_not_found') {
      return {
        ok: false,
        response: c.json({ ok: false, error: 'server_not_found', message: 'Server not found' }, 404),
      };
    }
    return {
      ok: false,
      response: c.json({ ok: false, error: 'forbidden', message: 'Forbidden' }, 403),
    };
  }
  // Check direct membership separately because `resolveServerRole` maps whole-server
  // shared participants to owner-equivalent operational authority.
  const membership = await resolveServerMembershipRole(c.env.DB, serverId, userId);
  if (membership !== 'owner') {
    return {
      ok: false,
      response: c.json({ ok: false, error: 'forbidden', message: 'Owner access is required for Mini-Apps' }, 403),
    };
  }
  return { ok: true, serverId };
}

function validateAppIdParam(c: Context<MiniAppsAppEnv>): { ok: true; appId: string } | { ok: false; response: Response } {
  const appId = (c.req.param('appId') ?? '').trim();
  if (!isValidMiniAppId(appId)) {
    return {
      ok: false,
      response: c.json({ ok: false, error: 'invalid_app_id', message: 'Invalid mini-app id' }, 400),
    };
  }
  return { ok: true, appId };
}

async function callDaemonMiniAppsRpc(
  c: Context<MiniAppsAppEnv>,
  serverId: string,
  params: MiniAppsRpcParams,
): Promise<MiniAppWsRpcOutcome> {
  const bridge = (customDeps?.getBridge ?? ((id) => WsBridge.get(id) as unknown as MiniAppsBridgeLike | null))(serverId);
  if (
    !bridge
    || (typeof bridge.isDaemonConnected === 'function' && !bridge.isDaemonConnected())
    || typeof bridge.sendMiniAppsRpc !== 'function'
  ) {
    triggerDaemonRebalance(serverId, c.env.DB);
    return {
      ok: false,
      error: 'daemon_offline',
      message: 'Target daemon is offline',
    };
  }
  const outcome = await bridge.sendMiniAppsRpc(params);
  if (!outcome.ok && outcome.error === 'daemon_offline') {
    triggerDaemonRebalance(serverId, c.env.DB);
  }
  return outcome;
}

function respondWithRpcOutcome(c: Context<MiniAppsAppEnv>, outcome: MiniAppWsRpcOutcome): Response {
  if (outcome.ok) {
    return c.json({ ok: true, data: outcome.data }, 200);
  }
  const status = errorStatusForCode(outcome.error);
  return c.json(
    {
      ok: false,
      error: outcome.error ?? MINI_APP_ERROR_CODE.INTERNAL_ERROR,
      message: outcome.message ?? 'Mini-app operation failed',
      ...(outcome.data !== undefined ? { data: outcome.data } : {}),
    },
    status,
  );
}

async function readBoundedRequestText(
  req: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; tooLarge: boolean }> {
  const body = req.body;
  if (!body) return { ok: true, text: '' };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, tooLarge: true };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, tooLarge: false };
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder('utf-8').decode(merged) };
}

miniAppsRoutes.post('/deploy', async (c) => {
  const auth = await authorizeMiniAppsOwner(c);
  if (!auth.ok) return auth.response;

  const maxBase64Len = Math.ceil(MINI_APPS_LIMITS.DEPLOY_MAX_ARCHIVE_BYTES / 3) * 4 + 16;
  const maxBodyBytes = maxBase64Len + 4096;
  const contentLengthHeader = c.req.header('content-length');
  if (contentLengthHeader) {
    const parsedLen = Number(contentLengthHeader);
    if (Number.isFinite(parsedLen) && parsedLen > maxBodyBytes) {
      return c.json(
        {
          ok: false,
          error: MINI_APP_ERROR_CODE.DEPLOY_TOO_LARGE,
          message: `Deploy archive exceeds ${MINI_APPS_LIMITS.DEPLOY_MAX_ARCHIVE_BYTES} byte limit`,
        },
        413,
      );
    }
  }

  const readRes = await readBoundedRequestText(c.req.raw, maxBodyBytes);
  if (!readRes.ok) {
    if (readRes.tooLarge) {
      return c.json(
        {
          ok: false,
          error: MINI_APP_ERROR_CODE.DEPLOY_TOO_LARGE,
          message: `Deploy archive exceeds ${MINI_APPS_LIMITS.DEPLOY_MAX_ARCHIVE_BYTES} byte limit`,
        },
        413,
      );
    }
    return c.json({ ok: false, error: MINI_APP_ERROR_CODE.INVALID_REQUEST, message: 'Failed to read deploy request body' }, 400);
  }
  const rawText = readRes.text;

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return c.json({ ok: false, error: MINI_APP_ERROR_CODE.INVALID_REQUEST, message: 'JSON object required' }, 400);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return c.json({ ok: false, error: MINI_APP_ERROR_CODE.INVALID_REQUEST, message: 'Invalid JSON body' }, 400);
  }

  const rawAppId = typeof body.appId === 'string' && body.appId.trim() ? body.appId.trim() : undefined;
  if (rawAppId !== undefined && !isValidMiniAppId(rawAppId)) {
    return c.json({ ok: false, error: MINI_APP_ERROR_CODE.INVALID_APP_ID, message: 'Invalid mini-app id' }, 400);
  }
  if (typeof body.archiveBase64 !== 'string' || !body.archiveBase64.trim()) {
    return c.json({ ok: false, error: MINI_APP_ERROR_CODE.INVALID_ARCHIVE, message: 'archiveBase64 is required' }, 400);
  }
  if (body.archiveBase64.length > maxBase64Len) {
    return c.json(
      {
        ok: false,
        error: MINI_APP_ERROR_CODE.DEPLOY_TOO_LARGE,
        message: `Deploy archive exceeds ${MINI_APPS_LIMITS.DEPLOY_MAX_ARCHIVE_BYTES} byte limit`,
      },
      413,
    );
  }

  const outcome = await callDaemonMiniAppsRpc(c, auth.serverId, {
    action: MINI_APPS_WS_MESSAGE_TYPES.DEPLOY,
    ...(rawAppId ? { appId: rawAppId } : {}),
    archiveBase64: body.archiveBase64,
    ...(typeof body.preserveData === 'boolean' ? { preserveData: body.preserveData } : {}),
    ...(typeof body.autoStart === 'boolean' ? { autoStart: body.autoStart } : {}),
    ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}),
    ...(typeof body.startImmediately === 'boolean' ? { startImmediately: body.startImmediately } : {}),
  });
  return respondWithRpcOutcome(c, outcome);
});

miniAppsRoutes.get('/', async (c) => {
  const auth = await authorizeMiniAppsOwner(c);
  if (!auth.ok) return auth.response;
  const outcome = await callDaemonMiniAppsRpc(c, auth.serverId, {
    action: MINI_APPS_WS_MESSAGE_TYPES.LIST,
  });
  return respondWithRpcOutcome(c, outcome);
});

miniAppsRoutes.get('/:appId', async (c) => {
  const auth = await authorizeMiniAppsOwner(c);
  if (!auth.ok) return auth.response;
  const idCheck = validateAppIdParam(c);
  if (!idCheck.ok) return idCheck.response;
  const outcome = await callDaemonMiniAppsRpc(c, auth.serverId, {
    action: MINI_APPS_WS_MESSAGE_TYPES.GET,
    appId: idCheck.appId,
  });
  return respondWithRpcOutcome(c, outcome);
});

miniAppsRoutes.post('/:appId/start', async (c) => {
  const auth = await authorizeMiniAppsOwner(c);
  if (!auth.ok) return auth.response;
  const idCheck = validateAppIdParam(c);
  if (!idCheck.ok) return idCheck.response;
  const outcome = await callDaemonMiniAppsRpc(c, auth.serverId, {
    action: MINI_APPS_WS_MESSAGE_TYPES.START,
    appId: idCheck.appId,
  });
  return respondWithRpcOutcome(c, outcome);
});

miniAppsRoutes.post('/:appId/stop', async (c) => {
  const auth = await authorizeMiniAppsOwner(c);
  if (!auth.ok) return auth.response;
  const idCheck = validateAppIdParam(c);
  if (!idCheck.ok) return idCheck.response;
  const outcome = await callDaemonMiniAppsRpc(c, auth.serverId, {
    action: MINI_APPS_WS_MESSAGE_TYPES.STOP,
    appId: idCheck.appId,
  });
  return respondWithRpcOutcome(c, outcome);
});

miniAppsRoutes.post('/:appId/restart', async (c) => {
  const auth = await authorizeMiniAppsOwner(c);
  if (!auth.ok) return auth.response;
  const idCheck = validateAppIdParam(c);
  if (!idCheck.ok) return idCheck.response;
  const outcome = await callDaemonMiniAppsRpc(c, auth.serverId, {
    action: MINI_APPS_WS_MESSAGE_TYPES.RESTART,
    appId: idCheck.appId,
  });
  return respondWithRpcOutcome(c, outcome);
});

miniAppsRoutes.get('/:appId/logs', async (c) => {
  const auth = await authorizeMiniAppsOwner(c);
  if (!auth.ok) return auth.response;
  const idCheck = validateAppIdParam(c);
  if (!idCheck.ok) return idCheck.response;
  const rawLines = c.req.query('lines');
  let lines: number = MINI_APPS_LIMITS.LOG_DEFAULT_TAIL_LINES;
  if (rawLines !== undefined && rawLines.trim() !== '') {
    const parsed = Number(rawLines);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
      return c.json({ ok: false, error: MINI_APP_ERROR_CODE.INVALID_REQUEST, message: 'lines must be a positive integer' }, 400);
    }
    lines = Math.min(MINI_APPS_LIMITS.LOG_MAX_TAIL_LINES, parsed);
  }
  const outcome = await callDaemonMiniAppsRpc(c, auth.serverId, {
    action: MINI_APPS_WS_MESSAGE_TYPES.LOGS,
    appId: idCheck.appId,
    lines,
  });
  return respondWithRpcOutcome(c, outcome);
});

miniAppsRoutes.get('/:appId/schema', async (c) => {
  const auth = await authorizeMiniAppsOwner(c);
  if (!auth.ok) return auth.response;
  const idCheck = validateAppIdParam(c);
  if (!idCheck.ok) return idCheck.response;
  const outcome = await callDaemonMiniAppsRpc(c, auth.serverId, {
    action: MINI_APPS_WS_MESSAGE_TYPES.SCHEMA,
    appId: idCheck.appId,
  });
  return respondWithRpcOutcome(c, outcome);
});

miniAppsRoutes.post('/:appId/backup', async (c) => {
  const auth = await authorizeMiniAppsOwner(c);
  if (!auth.ok) return auth.response;
  const idCheck = validateAppIdParam(c);
  if (!idCheck.ok) return idCheck.response;
  const rawEphemeral = (c.req.query('ephemeral') ?? '').trim().toLowerCase();
  const ephemeral = rawEphemeral === '1' || rawEphemeral === 'true';
  const outcome = await callDaemonMiniAppsRpc(c, auth.serverId, {
    action: MINI_APPS_WS_MESSAGE_TYPES.BACKUP,
    appId: idCheck.appId,
    ...(ephemeral ? { ephemeral: true } : {}),
  });
  if (!outcome.ok) {
    return respondWithRpcOutcome(c, outcome);
  }
  const payload = outcome.data as Partial<MiniAppBackupRpcPayload> | undefined;
  if (!payload || typeof payload.dataBase64 !== 'string') {
    return c.json({ ok: false, error: 'backup_failed', message: 'Malformed backup response from daemon' }, 500);
  }
  const maxBase64Len = Math.ceil(MINI_APPS_LIMITS.BACKUP_DOWNLOAD_MAX_BYTES / 3) * 4 + 16;
  if (payload.dataBase64.length > maxBase64Len) {
    return c.json(
      {
        ok: false,
        error: 'backup_too_large',
        message: `Backup exceeds ${MINI_APPS_LIMITS.BACKUP_DOWNLOAD_MAX_BYTES} byte download limit`,
      },
      413,
    );
  }
  const buf = Buffer.from(payload.dataBase64, 'base64');
  if (buf.byteLength > MINI_APPS_LIMITS.BACKUP_DOWNLOAD_MAX_BYTES) {
    return c.json(
      {
        ok: false,
        error: 'backup_too_large',
        message: `Backup exceeds ${MINI_APPS_LIMITS.BACKUP_DOWNLOAD_MAX_BYTES} byte download limit`,
      },
      413,
    );
  }
  const safeFilename = sanitizeMiniAppDownloadFilename(idCheck.appId, payload.createdAt);
  return new Response(new Uint8Array(buf), {
    status: 200,
    headers: {
      'Content-Type': 'application/gzip',
      'Content-Disposition': `attachment; filename="${safeFilename}"`,
      'Content-Length': String(buf.byteLength),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    },
  });
});

miniAppsRoutes.delete('/:appId', async (c) => {
  const auth = await authorizeMiniAppsOwner(c);
  if (!auth.ok) return auth.response;
  const idCheck = validateAppIdParam(c);
  if (!idCheck.ok) return idCheck.response;
  const rawKeep = (c.req.query('keepBookmark') ?? '').trim().toLowerCase();
  const keepBookmark = rawKeep === '1' || rawKeep === 'true';
  const outcome = await callDaemonMiniAppsRpc(c, auth.serverId, {
    action: MINI_APPS_WS_MESSAGE_TYPES.UNINSTALL,
    appId: idCheck.appId,
    keepBookmark,
  });
  return respondWithRpcOutcome(c, outcome);
});
