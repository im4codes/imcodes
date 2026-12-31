/**
 * Pod-sticky REST API routes for Advisory Council configuration.
 * All daemon-dependent routes carry `?serverId=` per pod-sticky routing rules.
 */

import { Hono, type Context } from 'hono';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import { requireAuth } from '../security/authorization.js';
import { WsBridge } from '../ws/bridge.js';
import {
  registerPendingAdvisoryCouncilDriftAckRpc,
  registerPendingAdvisoryCouncilRpc,
  type AdvisoryCouncilRpcAction,
  type AdvisoryCouncilRpcOutcome,
} from '../ws/advisory-council-rpc.js';
import { broadcastQuickCollabAgentsUpdated } from './quick-collab.js';
import {
  ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
  ADVISORY_COUNCIL_DEFAULT_VISIBILITY,
  ADVISORY_COUNCIL_ERRORS,
  ADVISORY_COUNCIL_MAX_ADVISORS,
  ADVISORY_COUNCIL_TEMPLATES,
  ADVISORY_DRIFT_WATCHDOG_DEFAULT_MODE,
  getAdvisoryCouncilConfigFromSession,
  getAdvisoryCouncilTemplateById,
  normalizeAdvisoryCouncilConfig,
  resolveAdvisoryCouncilDefaultVisibility,
  resolveAdvisoryCouncilDriftWatchdogMode,
  resolveAdvisoryCouncilTimeoutSec,
  resolveDriftWatchdogEffectiveState,
  sanitizeAdvisorIndividualIdentity,
  sanitizeCouncilSharedIdentity,
  validateAdvisoryCouncilSlotsInput,
  type AdvisoryCouncilConfig,
  type AdvisoryCouncilSlotConfig,
  type AdvisoryCouncilVoteVisibility,
  type AdvisoryDriftWatchdogMode,
} from '../../../shared/advisory-council.js';
import { isQuickCollabSubSessionKey } from '../../../shared/quick-collab-agents.js';

interface AdvisoryCouncilRpcParams {
  sessionName: string;
  action: AdvisoryCouncilRpcAction;
  templateId?: string | null;
  slots?: AdvisoryCouncilSlotConfig[];
  slotId?: string;
  subSessionName?: string;
  roleLabel?: string;
  roleGuidance?: string;
  sharedIdentity?: string;
  defaultVisibility?: AdvisoryCouncilVoteVisibility;
  timeoutSec?: number;
  driftWatchdogMode?: AdvisoryDriftWatchdogMode;
}

export interface AdvisoryCouncilRouteDeps {
  getBridge?: (serverId: string) => {
    sendAdvisoryCouncilRpc?: (params: AdvisoryCouncilRpcParams) => Promise<AdvisoryCouncilRpcOutcome>;
    sendAdvisoryCouncilDriftAckRpc?: (params: { sessionName: string; alertId: string }) => Promise<AdvisoryCouncilRpcOutcome>;
    sendToDaemon?: (payload: string) => boolean;
  } | null;
  isSessionOrgBound?: (serverId: string, sessionName: string, session: { transport_config: unknown }) => boolean;
  cleanupQuickCollabAgent?: (
    db: Database,
    params: { userId: string; hostServerId: string; hostSessionKey: string; targetSessionKey: string },
  ) => Promise<number>;
  now?: () => number;
}

let customDeps: AdvisoryCouncilRouteDeps | null = null;

export function setAdvisoryCouncilRouteDepsForTests(deps: AdvisoryCouncilRouteDeps | null): void {
  customDeps = deps;
}

function defaultGetBridge(serverId: string) {
  const bridge = WsBridge.get(serverId) as unknown as {
    sendAdvisoryCouncilRpc?: (params: AdvisoryCouncilRpcParams) => Promise<AdvisoryCouncilRpcOutcome>;
    sendAdvisoryCouncilDriftAckRpc?: (params: { sessionName: string; alertId: string }) => Promise<AdvisoryCouncilRpcOutcome>;
    sendToDaemon?: (payload: string) => boolean;
  };
  return bridge ?? null;
}

async function authorizeOwnedMainSession(
  db: Database,
  userId: string,
  serverId: string,
  sessionName: string,
): Promise<
  | { ok: true; session: { advisory_council_json: string | null; transport_config: unknown } }
  | { ok: false; status: 400 | 403 | 404; error: string; message: string }
> {
  if (!serverId) {
    return { ok: false, status: 400, error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST, message: 'serverId query param is required' };
  }
  if (!sessionName) {
    return { ok: false, status: 400, error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST, message: 'sessionName is required' };
  }
  if (isQuickCollabSubSessionKey(sessionName)) {
    return { ok: false, status: 403, error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN, message: 'Advisory Council can only be configured on main (Brain) sessions' };
  }
  const server = await db.queryOne<{ id: string; user_id: string }>(
    'SELECT id, user_id FROM servers WHERE id = $1 LIMIT 1',
    [serverId],
  );
  if (!server) {
    return { ok: false, status: 404, error: ADVISORY_COUNCIL_ERRORS.NOT_FOUND, message: 'Server not found' };
  }
  if (server.user_id !== userId) {
    return { ok: false, status: 403, error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN, message: 'Forbidden: server belongs to another user' };
  }
  const session = await db.queryOne<{ advisory_council_json: string | null; transport_config: unknown }>(
    'SELECT advisory_council_json, transport_config FROM sessions WHERE server_id = $1 AND name = $2 LIMIT 1',
    [serverId, sessionName],
  );
  if (!session) {
    return { ok: false, status: 404, error: ADVISORY_COUNCIL_ERRORS.NOT_FOUND, message: 'Main session not found on server' };
  }
  return { ok: true, session };
}

function defaultIsSessionOrgBound(
  _serverId: string,
  _sessionName: string,
  session: { transport_config: unknown },
): boolean {
  const tc = session.transport_config;
  if (!tc) return false;
  let obj: unknown = tc;
  if (typeof obj === 'string') {
    try {
      obj = JSON.parse(obj);
    } catch {
      return false;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const raw = (obj as Record<string, unknown>).orgUnitId;
  return typeof raw === 'string' && raw.trim().length > 0;
}

function readStoredConfig(
  serverId: string,
  sessionName: string,
  session: { advisory_council_json: string | null; transport_config: unknown },
  now: number,
): AdvisoryCouncilConfig {
  let base: AdvisoryCouncilConfig | null = null;
  if (session.advisory_council_json) {
    try {
      base = normalizeAdvisoryCouncilConfig(JSON.parse(session.advisory_council_json));
    } catch {
      // Fallback to transport_config below.
    }
  }
  const resolved = base ?? getAdvisoryCouncilConfigFromSession(session) ?? {
    templateId: null,
    slots: [],
    updatedAt: now,
  };
  const driftWatchdogMode = resolved.driftWatchdogMode ?? ADVISORY_DRIFT_WATCHDOG_DEFAULT_MODE;
  const orgPred = customDeps?.isSessionOrgBound ?? defaultIsSessionOrgBound;
  return {
    ...resolved,
    defaultVisibility: resolved.defaultVisibility ?? ADVISORY_COUNCIL_DEFAULT_VISIBILITY,
    timeoutSec: resolved.timeoutSec ?? ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
    driftWatchdogMode,
    effectiveDriftWatchdog: resolveDriftWatchdogEffectiveState({
      mode: driftWatchdogMode,
      isOrgBound: orgPred(serverId, sessionName, session),
      advisorCount: resolved.slots.length,
    }),
  };
}

async function dispatchToDaemon(
  serverId: string,
  params: AdvisoryCouncilRpcParams,
): Promise<AdvisoryCouncilRpcOutcome> {
  const getBridge = customDeps?.getBridge ?? defaultGetBridge;
  const bridge = getBridge(serverId);
  if (!bridge) {
    return { ok: false, error: ADVISORY_COUNCIL_ERRORS.DAEMON_OFFLINE, message: 'Target daemon is offline' };
  }
  if (typeof bridge.sendAdvisoryCouncilRpc === 'function') {
    return bridge.sendAdvisoryCouncilRpc(params);
  }
  if (typeof bridge.sendToDaemon === 'function') {
    const sendToDaemon = bridge.sendToDaemon.bind(bridge);
    return registerPendingAdvisoryCouncilRpc({
      serverId,
      sessionName: params.sessionName,
      sendToDaemon: (payload) => sendToDaemon(payload) === true,
      action: params.action,
      templateId: params.templateId,
      slots: params.slots,
      slotId: params.slotId,
      subSessionName: params.subSessionName,
      roleLabel: params.roleLabel,
      roleGuidance: params.roleGuidance,
      sharedIdentity: params.sharedIdentity,
      defaultVisibility: params.defaultVisibility,
      timeoutSec: params.timeoutSec,
      driftWatchdogMode: params.driftWatchdogMode,
    });
  }
  return { ok: false, error: ADVISORY_COUNCIL_ERRORS.DAEMON_OFFLINE, message: 'Target daemon RPC unavailable' };
}

async function dispatchDriftAckToDaemon(
  serverId: string,
  sessionName: string,
  alertId: string,
): Promise<AdvisoryCouncilRpcOutcome> {
  const getBridge = customDeps?.getBridge ?? defaultGetBridge;
  const bridge = getBridge(serverId);
  if (!bridge) {
    return { ok: false, error: ADVISORY_COUNCIL_ERRORS.DAEMON_OFFLINE, message: 'Target daemon is offline' };
  }
  if (typeof bridge.sendAdvisoryCouncilDriftAckRpc === 'function') {
    return bridge.sendAdvisoryCouncilDriftAckRpc({ sessionName, alertId });
  }
  if (typeof bridge.sendToDaemon === 'function') {
    const sendToDaemon = bridge.sendToDaemon.bind(bridge);
    return registerPendingAdvisoryCouncilDriftAckRpc({
      serverId,
      sessionName,
      alertId,
      sendToDaemon: (payload) => sendToDaemon(payload) === true,
    });
  }
  return { ok: false, error: ADVISORY_COUNCIL_ERRORS.DAEMON_OFFLINE, message: 'Target daemon RPC unavailable' };
}

function statusForRpcError(error: string | undefined): 400 | 403 | 404 | 409 | 502 | 503 | 504 {
  switch (error) {
    case ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST:
    case ADVISORY_COUNCIL_ERRORS.LIMIT_EXCEEDED:
    case ADVISORY_COUNCIL_ERRORS.MAX_ADVISORS_REACHED:
    case ADVISORY_COUNCIL_ERRORS.INVALID_SUBSESSION:
      return 400;
    case ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN:
      return 403;
    case ADVISORY_COUNCIL_ERRORS.NOT_FOUND:
    case ADVISORY_COUNCIL_ERRORS.TEMPLATE_NOT_FOUND:
      return 404;
    case ADVISORY_COUNCIL_ERRORS.SUBSESSION_IN_OPEN_PAIR:
    case ADVISORY_COUNCIL_ERRORS.ALREADY_ADVISOR:
      return 409;
    case ADVISORY_COUNCIL_ERRORS.DAEMON_OFFLINE:
      return 503;
    case ADVISORY_COUNCIL_ERRORS.TIMEOUT:
      return 504;
    default:
      return 502;
  }
}

async function defaultCleanupQuickCollabAgent(
  db: Database,
  params: { userId: string; hostServerId: string; hostSessionKey: string; targetSessionKey: string },
): Promise<number> {
  const deleted = await db.queryOne<{ id: string }>(
    `DELETE FROM quick_collab_agents
      WHERE user_id = $1
        AND host_server_id = $2
        AND host_session_key = $3
        AND target_server_id = $2
        AND target_session_key = $4
      RETURNING id`,
    [params.userId, params.hostServerId, params.hostSessionKey, params.targetSessionKey],
  );
  if (deleted) {
    await broadcastQuickCollabAgentsUpdated(
      db,
      params.userId,
      params.hostServerId,
      params.hostSessionKey,
    ).catch(() => 0);
    return 1;
  }
  return 0;
}

function hydrateConfigResponse(
  serverId: string,
  sessionName: string,
  session: { transport_config: unknown },
  rpcRes: AdvisoryCouncilRpcOutcome,
): AdvisoryCouncilRpcOutcome {
  if (!rpcRes.config) return rpcRes;
  const resolvedMode = rpcRes.config.driftWatchdogMode ?? ADVISORY_DRIFT_WATCHDOG_DEFAULT_MODE;
  const orgPred = customDeps?.isSessionOrgBound ?? defaultIsSessionOrgBound;
  return {
    ...rpcRes,
    config: {
      ...rpcRes.config,
      driftWatchdogMode: resolvedMode,
      effectiveDriftWatchdog: rpcRes.config.effectiveDriftWatchdog ?? resolveDriftWatchdogEffectiveState({
        mode: resolvedMode,
        isOrgBound: orgPred(serverId, sessionName, session),
        advisorCount: rpcRes.config.slots.length,
      }),
    },
  };
}

export const advisoryCouncilRoutes = new Hono<{ Bindings: Env; Variables: { userId: string } }>();

advisoryCouncilRoutes.get('/templates', requireAuth(), (c) => {
  return c.json({
    maxAdvisors: ADVISORY_COUNCIL_MAX_ADVISORS,
    templates: ADVISORY_COUNCIL_TEMPLATES,
  });
});

advisoryCouncilRoutes.get('/config', requireAuth(), async (c: Context<{ Bindings: Env; Variables: { userId: string } }>) => {
  const userId = c.get('userId');
  const serverId = c.req.query('serverId')?.trim() ?? '';
  const sessionName = c.req.query('sessionName')?.trim() ?? '';
  const auth = await authorizeOwnedMainSession(c.env.DB, userId, serverId, sessionName);
  if (!auth.ok) return c.json({ error: auth.error, message: auth.message }, auth.status);
  const now = (customDeps?.now ?? Date.now)();
  return c.json({
    serverId,
    sessionName,
    maxAdvisors: ADVISORY_COUNCIL_MAX_ADVISORS,
    config: readStoredConfig(serverId, sessionName, auth.session, now),
  });
});

advisoryCouncilRoutes.post('/apply', requireAuth(), async (c: Context<{ Bindings: Env; Variables: { userId: string } }>) => {
  const userId = c.get('userId');
  const serverId = c.req.query('serverId')?.trim() ?? '';
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  const sessionName = typeof body?.sessionName === 'string' ? body.sessionName.trim() : '';

  const auth = await authorizeOwnedMainSession(c.env.DB, userId, serverId, sessionName);
  if (!auth.ok) return c.json({ error: auth.error, message: auth.message }, auth.status);

  let templateId: string | null | undefined;
  let slots: AdvisoryCouncilSlotConfig[] | undefined;
  let sharedIdentity: string | undefined;
  let defaultVisibility: AdvisoryCouncilVoteVisibility | undefined;
  let timeoutSec: number | undefined;
  let driftWatchdogMode: AdvisoryDriftWatchdogMode | undefined;

  if (body?.sharedIdentity !== undefined) {
    const sharedRes = sanitizeCouncilSharedIdentity(body.sharedIdentity);
    if (!sharedRes.ok) {
      return c.json({ error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST, message: sharedRes.message }, 400);
    }
    // Pass empty string verbatim so the daemon distinguishes explicit clear from omit (preserve).
    sharedIdentity = sharedRes.value ?? '';
  }

  if (body?.defaultVisibility !== undefined) {
    const visRes = resolveAdvisoryCouncilDefaultVisibility(body.defaultVisibility);
    if (!visRes.ok || body.defaultVisibility === null) {
      return c.json(
        { error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST, message: visRes.ok ? 'defaultVisibility must be "blind" or "public"' : visRes.message },
        400,
      );
    }
    defaultVisibility = visRes.defaultVisibility;
  }
  if (body?.timeoutSec !== undefined) {
    const timeoutRes = resolveAdvisoryCouncilTimeoutSec(body.timeoutSec);
    if (!timeoutRes.ok || body.timeoutSec === null) {
      return c.json(
        {
          error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST,
          message: timeoutRes.ok ? 'timeoutSec must be an integer between 20 and 300' : timeoutRes.message,
        },
        400,
      );
    }
    timeoutSec = timeoutRes.timeoutSec;
  }
  if (body?.driftWatchdogMode !== undefined) {
    const modeRes = resolveAdvisoryCouncilDriftWatchdogMode(body.driftWatchdogMode);
    if (!modeRes.ok || body.driftWatchdogMode === null) {
      return c.json(
        {
          error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST,
          message: modeRes.ok ? 'driftWatchdogMode must be "auto", "on", or "off"' : modeRes.message,
        },
        400,
      );
    }
    driftWatchdogMode = modeRes.driftWatchdogMode;
  }

  if (body?.slots !== undefined) {
    const validated = validateAdvisoryCouncilSlotsInput(body.slots);
    if (!validated.ok) {
      const code = Array.isArray(body.slots) && body.slots.length > ADVISORY_COUNCIL_MAX_ADVISORS
        ? ADVISORY_COUNCIL_ERRORS.LIMIT_EXCEEDED
        : ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST;
      return c.json({ error: code, message: validated.message }, 400);
    }
    slots = validated.slots;
    templateId = typeof body.templateId === 'string' ? body.templateId.trim() || null : null;
  } else if (typeof body?.templateId === 'string' && body.templateId.trim()) {
    const tpl = getAdvisoryCouncilTemplateById(body.templateId.trim());
    if (!tpl) {
      return c.json(
        { error: ADVISORY_COUNCIL_ERRORS.TEMPLATE_NOT_FOUND, message: `Unknown template: ${body.templateId}` },
        404,
      );
    }
    templateId = tpl.id;
  } else if (
    sharedIdentity === undefined
    && defaultVisibility === undefined
    && timeoutSec === undefined
    && driftWatchdogMode === undefined
  ) {
    return c.json(
      {
        error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST,
        message: 'templateId, slots (0-5), sharedIdentity, defaultVisibility, timeoutSec, or driftWatchdogMode is required',
      },
      400,
    );
  }

  const rpcRes = await dispatchToDaemon(serverId, {
    sessionName,
    action: 'apply',
    ...(templateId !== undefined ? { templateId } : {}),
    ...(slots !== undefined ? { slots } : {}),
    ...(sharedIdentity !== undefined ? { sharedIdentity } : {}),
    ...(defaultVisibility !== undefined ? { defaultVisibility } : {}),
    ...(timeoutSec !== undefined ? { timeoutSec } : {}),
    ...(driftWatchdogMode !== undefined ? { driftWatchdogMode } : {}),
  });
  if (!rpcRes.ok) {
    return c.json({ error: rpcRes.error ?? ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR, message: rpcRes.message }, statusForRpcError(rpcRes.error));
  }
  return c.json(hydrateConfigResponse(serverId, sessionName, auth.session, rpcRes));
});

advisoryCouncilRoutes.get('/adoptable-subsessions', requireAuth(), async (c: Context<{ Bindings: Env; Variables: { userId: string } }>) => {
  const userId = c.get('userId');
  const serverId = c.req.query('serverId')?.trim() ?? '';
  const sessionName = c.req.query('sessionName')?.trim() ?? '';
  const auth = await authorizeOwnedMainSession(c.env.DB, userId, serverId, sessionName);
  if (!auth.ok) return c.json({ error: auth.error, message: auth.message }, auth.status);

  const rpcRes = await dispatchToDaemon(serverId, {
    sessionName,
    action: 'list_adoptable',
  });
  if (!rpcRes.ok) {
    // Gracefully degrade when daemon is offline, older daemon omits list_adoptable,
    // or the daemon task store is temporarily unreadable (never expose false-idle entries).
    return c.json({
      serverId,
      sessionName,
      adoptableSubSessions: [],
      daemonOffline: rpcRes.error === ADVISORY_COUNCIL_ERRORS.DAEMON_OFFLINE || rpcRes.error === ADVISORY_COUNCIL_ERRORS.TIMEOUT,
      ...(rpcRes.error === ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR ? { taskStoreUnavailable: true } : {}),
    });
  }
  return c.json({
    serverId,
    sessionName,
    adoptableSubSessions: Array.isArray(rpcRes.adoptableSubSessions) ? rpcRes.adoptableSubSessions : [],
    daemonOffline: false,
  });
});

advisoryCouncilRoutes.post('/identities', requireAuth(), async (c: Context<{ Bindings: Env; Variables: { userId: string } }>) => {
  const userId = c.get('userId');
  const serverId = c.req.query('serverId')?.trim() ?? '';
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  const sessionName = typeof body?.sessionName === 'string' ? body.sessionName.trim() : '';

  const auth = await authorizeOwnedMainSession(c.env.DB, userId, serverId, sessionName);
  if (!auth.ok) return c.json({ error: auth.error, message: auth.message }, auth.status);

  const hasShared = body !== null && Object.prototype.hasOwnProperty.call(body, 'sharedIdentity') && body.sharedIdentity !== undefined;
  const rawSlotId = typeof body?.slotId === 'string' ? body.slotId.trim() : '';
  const rawIndividual = body !== null && Object.prototype.hasOwnProperty.call(body, 'roleGuidance')
    ? body.roleGuidance
    : (body !== null && Object.prototype.hasOwnProperty.call(body, 'individualIdentity') ? body.individualIdentity : undefined);
  const hasSlot = Boolean(rawSlotId);

  if (!hasShared && !hasSlot) {
    return c.json(
      { error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST, message: 'sharedIdentity or slotId is required' },
      400,
    );
  }
  if (hasSlot && rawIndividual === undefined) {
    return c.json(
      { error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST, message: 'roleGuidance is required when slotId is provided' },
      400,
    );
  }

  let sharedIdentity: string | undefined;
  if (hasShared) {
    const sharedRes = sanitizeCouncilSharedIdentity(body?.sharedIdentity);
    if (!sharedRes.ok) {
      return c.json({ error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST, message: sharedRes.message }, 400);
    }
    sharedIdentity = sharedRes.value ?? '';
  }

  let roleGuidance: string | undefined;
  if (hasSlot) {
    const indRes = sanitizeAdvisorIndividualIdentity(rawIndividual);
    if (!indRes.ok) {
      return c.json({ error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST, message: indRes.message }, 400);
    }
    roleGuidance = indRes.value ?? '';
  }

  const rpcRes = await dispatchToDaemon(serverId, {
    sessionName,
    action: 'update_identities',
    ...(sharedIdentity !== undefined ? { sharedIdentity } : {}),
    ...(hasSlot ? { slotId: rawSlotId, roleGuidance: roleGuidance ?? '' } : {}),
  });
  if (!rpcRes.ok) {
    return c.json({ error: rpcRes.error ?? ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR, message: rpcRes.message }, statusForRpcError(rpcRes.error));
  }
  return c.json(hydrateConfigResponse(serverId, sessionName, auth.session, rpcRes));
});

advisoryCouncilRoutes.post('/adopt', requireAuth(), async (c: Context<{ Bindings: Env; Variables: { userId: string } }>) => {
  const userId = c.get('userId');
  const serverId = c.req.query('serverId')?.trim() ?? '';
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  const sessionName = typeof body?.sessionName === 'string' ? body.sessionName.trim() : '';
  const subSessionName = typeof body?.subSessionName === 'string' ? body.subSessionName.trim() : '';
  const roleLabel = typeof body?.roleLabel === 'string' && body.roleLabel.trim() ? body.roleLabel.trim() : undefined;
  const slotId = typeof body?.slotId === 'string' && body.slotId.trim() ? body.slotId.trim() : undefined;
  let roleGuidance: string | undefined;
  if (body?.roleGuidance !== undefined) {
    const indRes = sanitizeAdvisorIndividualIdentity(body.roleGuidance);
    if (!indRes.ok) {
      return c.json({ error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST, message: indRes.message }, 400);
    }
    roleGuidance = indRes.value;
  }

  const auth = await authorizeOwnedMainSession(c.env.DB, userId, serverId, sessionName);
  if (!auth.ok) return c.json({ error: auth.error, message: auth.message }, auth.status);
  if (!subSessionName) {
    return c.json({ error: ADVISORY_COUNCIL_ERRORS.INVALID_SUBSESSION, message: 'subSessionName is required' }, 400);
  }
  if (!isQuickCollabSubSessionKey(subSessionName)) {
    return c.json({ error: ADVISORY_COUNCIL_ERRORS.INVALID_SUBSESSION, message: 'Only sub-sessions may be adopted into Advisory Council' }, 400);
  }

  const rpcRes = await dispatchToDaemon(serverId, {
    sessionName,
    action: 'adopt_subsession',
    subSessionName,
    ...(roleLabel ? { roleLabel } : {}),
    ...(slotId ? { slotId } : {}),
    ...(roleGuidance ? { roleGuidance } : {}),
  });
  if (!rpcRes.ok) {
    return c.json({ error: rpcRes.error ?? ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR, message: rpcRes.message }, statusForRpcError(rpcRes.error));
  }

  // Remove any stale quick-collab entry so the adopted advisor never leaks into @all.
  // Do not swallow failures so direct-RPC callers cannot silently retain stale @all rows.
  const cleanup = customDeps?.cleanupQuickCollabAgent ?? defaultCleanupQuickCollabAgent;
  try {
    await cleanup(c.env.DB, {
      userId,
      hostServerId: serverId,
      hostSessionKey: sessionName,
      targetSessionKey: subSessionName,
    });
  } catch (err) {
    return c.json({
      error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR,
      message: err instanceof Error ? err.message : 'Failed to clean quick-collab roster row after adopt',
    }, 502);
  }

  return c.json(hydrateConfigResponse(serverId, sessionName, auth.session, rpcRes));
});

advisoryCouncilRoutes.post('/detach', requireAuth(), async (c: Context<{ Bindings: Env; Variables: { userId: string } }>) => {
  const userId = c.get('userId');
  const serverId = c.req.query('serverId')?.trim() ?? '';
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  const sessionName = typeof body?.sessionName === 'string' ? body.sessionName.trim() : '';
  const slotId = typeof body?.slotId === 'string' && body.slotId.trim() ? body.slotId.trim() : undefined;
  const subSessionName = typeof body?.subSessionName === 'string' && body.subSessionName.trim() ? body.subSessionName.trim() : undefined;

  const auth = await authorizeOwnedMainSession(c.env.DB, userId, serverId, sessionName);
  if (!auth.ok) return c.json({ error: auth.error, message: auth.message }, auth.status);
  if (!slotId && !subSessionName) {
    return c.json({ error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST, message: 'slotId or subSessionName is required' }, 400);
  }

  const rpcRes = await dispatchToDaemon(serverId, {
    sessionName,
    action: 'detach_slot',
    ...(slotId ? { slotId } : {}),
    ...(subSessionName ? { subSessionName } : {}),
  });
  if (!rpcRes.ok) {
    return c.json({ error: rpcRes.error ?? ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR, message: rpcRes.message }, statusForRpcError(rpcRes.error));
  }
  return c.json(hydrateConfigResponse(serverId, sessionName, auth.session, rpcRes));
});

advisoryCouncilRoutes.post('/drift-alerts/:alertId/ack', requireAuth(), async (c: Context<{ Bindings: Env; Variables: { userId: string } }>) => {
  const userId = c.get('userId');
  const serverId = c.req.query('serverId')?.trim() ?? '';
  const alertId = c.req.param('alertId')?.trim() ?? '';
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  const sessionName = typeof body?.sessionName === 'string'
    ? body.sessionName.trim()
    : (c.req.query('sessionName')?.trim() ?? '');

  const auth = await authorizeOwnedMainSession(c.env.DB, userId, serverId, sessionName);
  if (!auth.ok) return c.json({ error: auth.error, message: auth.message }, auth.status);
  if (!alertId) {
    return c.json({ error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST, message: 'alertId is required' }, 400);
  }
  const rpcRes = await dispatchDriftAckToDaemon(serverId, sessionName, alertId);
  if (!rpcRes.ok) {
    return c.json({ error: rpcRes.error ?? ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR, message: rpcRes.message }, statusForRpcError(rpcRes.error));
  }
  return c.json(rpcRes);
});

advisoryCouncilRoutes.delete('/slots/:slotId', requireAuth(), async (c: Context<{ Bindings: Env; Variables: { userId: string } }>) => {
  const userId = c.get('userId');
  const serverId = c.req.query('serverId')?.trim() ?? '';
  const sessionName = c.req.query('sessionName')?.trim() ?? '';
  const slotId = c.req.param('slotId')?.trim() ?? '';
  const auth = await authorizeOwnedMainSession(c.env.DB, userId, serverId, sessionName);
  if (!auth.ok) return c.json({ error: auth.error, message: auth.message }, auth.status);
  if (!slotId) {
    return c.json({ error: ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST, message: 'slotId is required' }, 400);
  }
  const rpcRes = await dispatchToDaemon(serverId, {
    sessionName,
    action: 'remove_slot',
    slotId,
  });
  if (!rpcRes.ok) {
    return c.json({ error: rpcRes.error ?? ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR, message: rpcRes.message }, statusForRpcError(rpcRes.error));
  }
  return c.json(rpcRes);
});
