import { Hono, type Context } from 'hono';
import type { Env } from '../env.js';
import {
  getSubSessionsByServer,
  getSubSessionById,
  createSubSession,
  updateSubSession,
  patchSubSessionPinned,
  deleteSubSession,
  reorderSubSessions,
} from '../db/queries.js';
import { requireAuth, resolveServerMembershipRole } from '../security/authorization.js';
import { daemonScopeFailure, resolveDaemonCallerAuthority } from '../security/daemon-scope.js';
import {
  resolveHttpShareAccess,
  resolveHttpShareAccessForCoveredSession,
  resolveServerMemberAccessOrShareDeny,
} from './share-http-auth.js';
import { buildHttpSharedActor, isWholeServerShareAccess } from '../share/http-shared-actor.js';
import { extractCommittedTransportConfigVersion } from './transport-config-version.js';
import { WsBridge } from '../ws/bridge.js';
import logger from '../util/logger.js';
import { listActiveSharesForUser } from '../db/tab-sharing.js';
import { rawSubSessionIdFromDisplayName } from '../../../shared/tab-sharing.js';
import type { AppliedSessionRestartState, SessionRestartRelayResult } from '../../../shared/session-restart-contract.js';
import { getSessionRuntimeType, isSessionAgentType } from '../../../shared/agent-types.js';
import { SESSION_INCOGNITO_UNSUPPORTED, supportsSessionIncognito } from '../../../shared/session-incognito-types.js';
import { DAEMON_COMMAND_TYPES } from '../../../shared/daemon-command-types.js';
import { isKnownTestSessionLike } from '../../../shared/test-session-guard.js';
import { SUBSESSION_PIN_WIRE_MSG } from '../../../shared/subsession-pin.js';
import {
  extractSessionSupervisionSnapshot,
  hasInvalidSessionSupervisionSnapshot,
  SUPERVISION_MODE,
} from '../../../shared/supervision-config.js';

export const subSessionRoutes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
type SubSessionRouteContext = Context<{ Bindings: Env; Variables: { userId: string; role: string } }>;
type SubSessionRow = Awaited<ReturnType<typeof getSubSessionsByServer>>[number];

const autoBootstrapLocks = new Map<string, Promise<unknown>>();

async function withAutoBootstrapLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = autoBootstrapLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.catch(() => undefined).then(() => current);
  autoBootstrapLocks.set(lockKey, tail);
  try {
    await prev.catch(() => undefined);
    return await fn();
  } finally {
    release();
    if (autoBootstrapLocks.get(lockKey) === tail) {
      autoBootstrapLocks.delete(lockKey);
    }
  }
}

function listOpenSubSessionsForParent(
  subSessions: SubSessionRow[],
  parentSession: string,
): SubSessionRow[] {
  const bySessionName = new Map<string, SubSessionRow>();
  const byId = new Map<string, SubSessionRow>();
  for (const sub of subSessions) {
    bySessionName.set(`deck_sub_${sub.id}`, sub);
    byId.set(sub.id, sub);
  }
  const isUnderParent = (sub: SubSessionRow): boolean => {
    if (sub.parent_session === parentSession) return true;
    if (!sub.parent_session) return false;
    const visited = new Set<string>();
    let cur: SubSessionRow | undefined = sub;
    while (cur) {
      const parent: string | null | undefined = cur.parent_session;
      if (!parent) return false;
      if (parent === parentSession) return true;
      if (visited.has(cur.id)) return false;
      visited.add(cur.id);
      cur = bySessionName.get(parent) ?? byId.get(parent);
    }
    return false;
  };
  return subSessions.filter((sub) => !sub.closed_at && isUnderParent(sub));
}

subSessionRoutes.use('/*', requireAuth());
subSessionRoutes.use('/:id/*', async (c, next) => {
  if (c.get('authServerId' as never)) {
    const authority = await resolveDaemonCallerAuthority(c, {
      denyParticipant: true,
      denySharedHostAbsentAuthority: false,
      targetServerId: c.req.param('id')!,
      allowOwnerCrossServer: false,
    });
    if (!authority.ok) return daemonScopeFailure(c, authority);
  }
  await next();
  return;
});

async function resolveSubSessionRouteAccess(c: SubSessionRouteContext, serverId: string, userId: string) {
  const access = await resolveServerMemberAccessOrShareDeny(c.env.DB, { serverId, userId });
  if (!access.ok) return { ok: false as const, response: c.json({ error: 'forbidden', reason: access.reason }, 403) };
  return { ok: true as const, role: access.role };
}

/** GET /api/server/:id/sub-sessions — list active sub-sessions */
subSessionRoutes.get('/:id/sub-sessions', async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  const member = await resolveServerMemberAccessOrShareDeny(c.env.DB, { serverId, userId });
  if (!member.ok && member.reason !== 'share-direct-surface-denied') {
    return c.json({ error: 'forbidden', reason: member.reason }, 403);
  }
  // Normal sub-session listing surface: execution clones are excluded (default)
  // so ephemeral clone workers never clutter the normal sub-session list.
  const subSessions = (await getSubSessionsByServer(c.env.DB, serverId, { includeExecutionClones: false })) ?? [];
  const bridge = WsBridge.find?.(serverId);
  const withLiveState = (rows: typeof subSessions) => rows.map((sub) => {
    const liveState = bridge?.getActiveSubSessionState?.(`deck_sub_${sub.id}`) ?? null;
    return liveState ? { ...sub, state: liveState } : sub;
  });
  if (member.ok) return c.json({ subSessions: withLiveState(subSessions) });
  const visible = (await Promise.all(subSessions.map(async (sub) => {
    const access = await resolveHttpShareAccessForCoveredSession(c.env.DB, {
      serverId,
      userId,
      target: { kind: 'subsession', serverId, subSessionId: sub.id },
    });
    return access.actor.kind === 'share' ? sub : null;
  }))).filter((sub): sub is NonNullable<typeof sub> => sub !== null);
  return c.json({ subSessions: withLiveState(visible) });
});

/** POST /api/server/:id/sub-sessions — create sub-session */
subSessionRoutes.post('/:id/sub-sessions', async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  let body: {
    type?: string;
    shellBin?: string;
    cwd?: string;
    label?: string;
    cc_session_id?: string;
    gemini_session_id?: string;
    parent_session?: string;
    description?: string;
    cc_preset_id?: string;
    requested_model?: string | null;
    active_model?: string | null;
    effort?: string | null;
    transport_config?: Record<string, unknown> | null;
    incognito?: boolean;
    auto_bootstrap?: boolean;
  };
  try {
    body = await c.req.json() as typeof body;
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  if (!body.type) return c.json({ error: 'missing_fields' }, 400);
  if (!isSessionAgentType(body.type)) return c.json({ error: 'invalid_type' }, 400);
  if (body.incognito === true && !supportsSessionIncognito(body.type)) {
    return c.json({ error: SESSION_INCOGNITO_UNSUPPORTED }, 400);
  }
  if (isKnownTestSessionLike({
    cwd: body.cwd ?? null,
    parentSession: body.parent_session ?? null,
  })) {
    return c.json({ error: 'test_session_blocked' }, 400);
  }
  const parentSession = typeof body.parent_session === 'string' ? body.parent_session.trim() : '';
  const member = await resolveServerMemberAccessOrShareDeny(c.env.DB, { serverId, userId });
  const memberMayCreate = member.ok && (member.role === 'owner' || member.role === 'admin');
  let mayCreate = memberMayCreate;
  let shareReason: string | undefined;
  let effectiveParentSession = parentSession;

  if (!member.ok) {
    // 1. If parentSession is provided, check coverage under main or sub-session first
    if (parentSession) {
      const subId = rawSubSessionIdFromDisplayName(parentSession)
        || (/^[a-z0-9]{8}$/i.test(parentSession) ? parentSession : null);
      if (subId) {
        const subAccess = await resolveHttpShareAccessForCoveredSession(c.env.DB, {
          serverId,
          userId,
          target: { kind: 'subsession', serverId, subSessionId: subId },
        });
        if (subAccess.actor.kind === 'share') {
          if (subAccess.actor.effectiveActorRole === 'participant') {
            mayCreate = true;
          } else {
            shareReason = 'share-role-denied';
          }
        }
      } else {
        const mainAccess = await resolveHttpShareAccess(c.env.DB, {
          serverId,
          userId,
          target: { kind: 'main', serverId, sessionName: parentSession },
        });
        if (mainAccess.actor.kind === 'share') {
          if (mainAccess.actor.effectiveActorRole === 'participant') {
            mayCreate = true;
          } else {
            shareReason = 'share-role-denied';
          }
        }
      }
    }

    // 2. If not permitted yet, check whole-server participant share
    if (!mayCreate) {
      const serverAccess = await resolveHttpShareAccess(c.env.DB, {
        serverId,
        userId,
        target: { kind: 'server', serverId },
      });
      if (serverAccess.actor.kind === 'share') {
        if (serverAccess.actor.effectiveActorRole === 'participant') {
          mayCreate = true;
        } else if (!shareReason) {
          shareReason = 'share-role-denied';
        }
      }
    }

    // 3. Only when parent_session is omitted, fall back to user's active shares on this server
    if (!mayCreate && !parentSession && typeof (c.env.DB as any)?.query === 'function') {
      const shares = await listActiveSharesForUser(c.env.DB, userId, Date.now());
      const participantShare = shares.find((s) => s.serverId === serverId && s.role === 'participant');
      if (participantShare) {
        mayCreate = true;
        if (participantShare.target.kind === 'main' && participantShare.target.sessionName) {
          effectiveParentSession = participantShare.target.sessionName;
        } else if (participantShare.target.kind === 'subsession' && participantShare.target.subSessionId) {
          effectiveParentSession = `deck_sub_${participantShare.target.subSessionId}`;
        }
      } else if (!shareReason) {
        const viewerShare = shares.find((s) => s.serverId === serverId && s.role === 'viewer');
        if (viewerShare) shareReason = 'share-role-denied';
      }
    }
  }

  if (!mayCreate) {
    const reason = shareReason ?? (member.ok ? 'share-role-denied' : member.reason);
    return c.json({ error: 'forbidden', reason }, 403);
  }
  const realMembershipForCreate = memberMayCreate
    ? await resolveServerMembershipRole(c.env.DB, serverId, userId)
    : 'none';
  if (body.transport_config !== undefined && body.transport_config !== null) {
    if (realMembershipForCreate !== 'owner' && realMembershipForCreate !== 'admin') {
      return c.json({ error: 'forbidden', reason: 'share-role-denied' }, 403);
    }
  }
  // Generate 8-char id
  const id = Array.from(crypto.getRandomValues(new Uint8Array(6)))
    .map((b) => b.toString(36).padStart(2, '0'))
    .join('')
    .slice(0, 8);

  const sessionName = `deck_sub_${id}`;
  if (body.incognito === true) {
    const now = Date.now();
    const sub = {
      id,
      server_id: serverId,
      type: body.type,
      shell_bin: body.shellBin ?? null,
      cwd: body.cwd ?? null,
      label: body.label ?? null,
      closed_at: null,
      cc_session_id: null,
      gemini_session_id: null,
      parent_session: effectiveParentSession || null,
      sort_order: null,
      runtime_type: getSessionRuntimeType(body.type),
      provider_id: body.type,
      provider_session_id: null,
      description: body.description ?? null,
      created_at: now,
      updated_at: now,
      cc_preset_id: body.cc_preset_id ?? null,
      requested_model: body.requested_model ?? null,
      active_model: body.active_model ?? null,
      effort: body.effort ?? null,
      transport_config: body.transport_config ?? {},
      execution_clone_metadata: null,
      incognito: true,
    };
    return c.json({ id: sub.id, sessionName, subSession: sub }, 201);
  }

  const createAndRespond = async (autoBootstrap: boolean) => {
    const sub = await createSubSession(
      c.env.DB,
      id,
      serverId,
      body.type!,
      body.shellBin ?? null,
      body.cwd ?? null,
      body.label ?? null,
      body.cc_session_id ?? null,
      body.gemini_session_id ?? null,
      effectiveParentSession || null,
      null, null, null,
      body.description ?? null,
      body.cc_preset_id ?? null,
      body.requested_model ?? null,
      body.active_model ?? null,
      body.effort ?? null,
      body.transport_config ?? null,
    );
    const bridge = WsBridge.get(serverId);
    bridge.invalidateSessionAgentTypeCache?.(sessionName);

    if (!autoBootstrap) {
      return c.json({ id: sub.id, sessionName, subSession: sub }, 201);
    }

    let outcome: 'sent' | 'queued' | 'rejected' = 'rejected';
    try {
      if (typeof bridge.dispatchAutoBootstrapSubSessionStart === 'function') {
        outcome = bridge.dispatchAutoBootstrapSubSessionStart({
          id: sub.id,
          type: sub.type,
          shellBin: sub.shell_bin,
          cwd: sub.cwd,
          ccSessionId: sub.cc_session_id,
          parentSession: sub.parent_session,
        }, { db: c.env.DB });
      } else if (typeof bridge.sendToDaemon === 'function') {
        const sent = bridge.sendToDaemon(JSON.stringify({
          type: 'subsession.start',
          id: sub.id,
          sessionType: sub.type,
          ...(sub.shell_bin ? { shellBin: sub.shell_bin } : {}),
          ...(sub.cwd ? { cwd: sub.cwd } : {}),
          ...(sub.cc_session_id ? { ccSessionId: sub.cc_session_id } : {}),
          ...(sub.parent_session ? { parentSession: sub.parent_session } : {}),
        })) === true;
        outcome = sent ? 'sent' : 'rejected';
      }
    } catch (err) {
      logger.warn({ serverId, id: sub.id, err }, 'Failed to dispatch auto-bootstrap subsession.start via WsBridge');
    }

    if (outcome === 'sent') {
      return c.json({
        id: sub.id,
        sessionName,
        subSession: sub,
        startDisposition: 'dispatched',
      }, 201);
    }
    if (outcome === 'queued') {
      return c.json({
        id: sub.id,
        sessionName,
        subSession: sub,
        startDisposition: 'queued',
      }, 201);
    }
    let rollbackSucceeded = false;
    try {
      await deleteSubSession(c.env.DB, sub.id, serverId);
      rollbackSucceeded = true;
    } catch (err) {
      logger.warn({ serverId, id: sub.id, err }, 'Failed rolling back unstarted auto-bootstrap reservation row; retaining deferred start recovery');
    }
    if (rollbackSucceeded) {
      bridge.clearAutoBootstrapStartState?.(sub.id);
    } else {
      bridge.forceRegisterDeferredAutoBootstrapStart?.({
        id: sub.id,
        type: sub.type,
        shellBin: sub.shell_bin,
        cwd: sub.cwd,
        ccSessionId: sub.cc_session_id,
        parentSession: sub.parent_session,
      }, c.env.DB);
    }
    return c.json({ error: 'subsession_start_unavailable', retryable: true }, 503);
  };

  const canAutoBootstrap = body.auto_bootstrap === true
    && body.type === 'shell'
    && Boolean(effectiveParentSession)
    && memberMayCreate
    && (realMembershipForCreate === 'owner' || realMembershipForCreate === 'admin');

  if (canAutoBootstrap) {
    const lockKey = `${serverId}\0${effectiveParentSession}`;
    return withAutoBootstrapLock(lockKey, async () => {
      const existingList = (await getSubSessionsByServer(c.env.DB, serverId, { includeExecutionClones: false })) ?? [];
      const bridge = WsBridge.get(serverId);
      const matchingForParent = listOpenSubSessionsForParent(existingList, effectiveParentSession);
      const cleanedIds = new Set<string>();
      for (const candidate of matchingForParent) {
        if (bridge.isPendingExpiredAutoBootstrapCleanup?.(candidate.id)) {
          try {
            await deleteSubSession(c.env.DB, candidate.id, serverId);
            bridge.clearPendingExpiredAutoBootstrapCleanup?.(candidate.id);
            cleanedIds.add(candidate.id);
          } catch (err) {
            logger.warn({ serverId, id: candidate.id, err }, 'Failed cleaning pending expired auto-bootstrap placeholder during auto_bootstrap POST');
            return c.json({ error: 'subsession_start_unavailable', retryable: true }, 503);
          }
        }
      }
      const remainingForParent = cleanedIds.size > 0
        ? matchingForParent.filter((row) => !cleanedIds.has(row.id))
        : matchingForParent;
      const existing = remainingForParent.find((sub) => sub.type === 'shell') ?? remainingForParent[0] ?? null;
      if (existing) {
        if (bridge.hasQueuedAutoBootstrapStart?.(existing.id)) {
          return c.json({
            id: existing.id,
            sessionName: `deck_sub_${existing.id}`,
            subSession: existing,
            reused: true,
            startDisposition: 'queued',
          }, 200);
        }
        return c.json({
          id: existing.id,
          sessionName: `deck_sub_${existing.id}`,
          subSession: existing,
          reused: true,
          startDisposition: 'reused',
        }, 200);
      }
      return createAndRespond(true);
    });
  }

  return createAndRespond(false);
});

/** PATCH /api/server/:id/sub-sessions/reorder — set sort_order for all sub-sessions (must be before :subId route) */
subSessionRoutes.patch('/:id/sub-sessions/reorder', async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  const access = await resolveSubSessionRouteAccess(c, serverId, userId);
  if (!access.ok) return access.response;
  const role = access.role;
  if (role !== 'owner' && role !== 'admin') return c.json({ error: 'forbidden' }, 403);

  let body: { ids: string[] };
  try {
    body = await c.req.json() as typeof body;
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  if (!Array.isArray(body.ids) || body.ids.length === 0) return c.json({ error: 'ids required' }, 400);

  await reorderSubSessions(c.env.DB, serverId, body.ids);
  return c.json({ ok: true });
});

/** PATCH /api/server/:id/sub-sessions/:subId — update label or close */
subSessionRoutes.patch('/:id/sub-sessions/:subId', async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  const subId = c.req.param('subId')!;
  const member = await resolveServerMemberAccessOrShareDeny(c.env.DB, { serverId, userId });
  const memberMayUpdate = member.ok && (member.role === 'owner' || member.role === 'admin');
  const access = !member.ok
    ? await resolveHttpShareAccessForCoveredSession(c.env.DB, {
      serverId,
      userId,
      target: { kind: 'subsession', serverId, subSessionId: subId },
    })
    : null;
  const mayUpdate = memberMayUpdate
    || (access?.actor.kind === 'share' && access.actor.effectiveActorRole === 'participant');
  if (!mayUpdate) {
    const reason = access?.actor.kind === 'share' ? 'share-role-denied' : (member.ok ? 'share-role-denied' : member.reason);
    return c.json({ error: 'forbidden', reason }, 403);
  }
  const existing = await getSubSessionById(c.env.DB, subId, serverId);
  if (!existing) return c.json({ error: 'not_found' }, 404);

  let body: {
    type?: string | null;
    sessionType?: string | null;
    label?: string | null;
    closedAt?: number | null;
    description?: string | null;
    cwd?: string | null;
    ccPresetId?: string | null;
    requestedModel?: string | null;
    activeModel?: string | null;
    effort?: string | null;
    pinned?: boolean;
    transportConfig?: Record<string, unknown> | null;
  };
  try {
    body = await c.req.json() as typeof body;
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  // Share participants may edit the existing non-transport presentation
  // fields above, but transportConfig carries the owner Brain's supervision
  // authority. Reject every shape (including null/empty/partial) before a DB
  // write or daemon relay, using the server-resolved share capability rather
  // than any client/projected session role.
  const realMembership = memberMayUpdate
    ? await resolveServerMembershipRole(c.env.DB, serverId, userId)
    : 'none';
  const serverShareAccess = memberMayUpdate && realMembership === 'none'
    ? await resolveHttpShareAccess(c.env.DB, {
        serverId,
        userId,
        target: { kind: 'server', serverId },
      })
    : null;
  const effectiveShareAccess = access?.actor.kind === 'share'
    ? access
    : (serverShareAccess?.actor.kind === 'share' ? serverShareAccess : null);
  const isShareActor = effectiveShareAccess?.actor.kind === 'share' || (memberMayUpdate && realMembership === 'none');
  if (memberMayUpdate && realMembership === 'none' && (effectiveShareAccess?.actor.kind !== 'share' || effectiveShareAccess.actor.effectiveActorRole !== 'participant')) {
    return c.json({ error: 'forbidden', reason: 'share-role-denied' }, 403);
  }
  const subSessionName = `deck_sub_${subId}`;
  const isWholeServerShare = effectiveShareAccess ? isWholeServerShareAccess(effectiveShareAccess) : false;
  if (isShareActor
    && (Object.prototype.hasOwnProperty.call(body, 'transportConfig')
      || Object.prototype.hasOwnProperty.call(body, 'pinned')
      || (!isWholeServerShare
        && Object.prototype.hasOwnProperty.call(body, 'cwd')))) {
    return c.json({ error: 'forbidden', reason: 'share-role-denied' }, 403);
  }

  if (Object.prototype.hasOwnProperty.call(body, 'pinned')) {
    if (typeof body.pinned !== 'boolean') {
      return c.json({ error: 'invalid_pinned' }, 400);
    }
    const pinRes = await patchSubSessionPinned(c.env.DB, subId, serverId, body.pinned);
    if (!pinRes.updated) return c.json({ error: 'not_found' }, 404);
    const wireConfig = pinRes.transportConfig ?? null;
    const version = pinRes.transportConfigVersion;
    const bridge = WsBridge.get(serverId);
    try {
      bridge.sendToDaemon(JSON.stringify({
        type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
        sessionName: subSessionName,
        transportConfig: wireConfig,
        pinExplicit: true,
        ...(version !== undefined ? { configVersion: version } : {}),
      }));
    } catch (err) {
      logger.error({ serverId, subId, err }, 'WsBridge sub-session pinned relay failed');
      return c.json({ error: 'relay_failed' }, 502);
    }
    if (typeof bridge.broadcastSubSessionPinUpdated === 'function') {
      bridge.broadcastSubSessionPinUpdated({
        type: SUBSESSION_PIN_WIRE_MSG.UPDATED,
        id: subId,
        sessionName: subSessionName,
        pinned: body.pinned,
        transportConfig: wireConfig,
        ...(version !== undefined ? { transportConfigVersion: version } : {}),
      });
    }
    return c.json({
      ok: true,
      transportConfig: wireConfig,
      ...(version !== undefined ? { transportConfigVersion: version } : {}),
    });
  }

  const fields: {
    label?: string | null;
    closed_at?: number | null;
    description?: string | null;
    cwd?: string | null;
    cc_preset_id?: string | null;
    requested_model?: string | null;
    active_model?: string | null;
    effort?: string | null;
    transport_config?: Record<string, unknown> | null;
  } = {};
  if ('type' in body && body.type != null) {
    if (typeof body.type !== 'string' || !isSessionAgentType(body.type)) {
      return c.json({ error: 'invalid_agent_type' }, 400);
    }
  }
  let hasCcPreset = false;
  let normalizedCcPresetId: string | null | undefined;
  if (Object.prototype.hasOwnProperty.call(body, 'ccPresetId') && body.ccPresetId !== undefined) {
    hasCcPreset = true;
    if (body.ccPresetId === null) {
      normalizedCcPresetId = null;
    } else if (typeof body.ccPresetId === 'string') {
      normalizedCcPresetId = body.ccPresetId.trim() || null;
    } else {
      return c.json({ error: 'invalid_cc_preset' }, 400);
    }
  }
  if ('closedAt' in body) {
    return c.json({ error: 'closed_at_managed_by_daemon' }, 400);
  }
  if ('label' in body) fields.label = body.label ?? null;
  if ('description' in body) fields.description = body.description ?? null;
  if ('cwd' in body) fields.cwd = body.cwd ?? null;
  if (hasCcPreset) fields.cc_preset_id = normalizedCcPresetId ?? null;
  if ('requestedModel' in body) fields.requested_model = body.requestedModel ?? null;
  if ('activeModel' in body) fields.active_model = body.activeModel ?? null;
  if ('effort' in body) fields.effort = body.effort ?? null;
  if ('transportConfig' in body) fields.transport_config = body.transportConfig ?? null;
  if (hasInvalidSessionSupervisionSnapshot(body.transportConfig ?? null)) {
    return c.json({ error: 'invalid_supervision_config' }, 400);
  }
  const requestedSupervision = extractSessionSupervisionSnapshot(body.transportConfig ?? null);
  if (requestedSupervision && requestedSupervision.mode !== SUPERVISION_MODE.OFF) {
    return c.json({ error: 'forbidden', reason: 'brain_session_required' }, 403);
  }

  const sharedActorNow = Date.now();
  const sharedActor = effectiveShareAccess?.actor.kind === 'share' && effectiveShareAccess.actor.coverage
    ? await buildHttpSharedActor(c.env.DB, {
        userId,
        coverage: effectiveShareAccess.actor.coverage,
        actionId: `subsession-settings-${sharedActorNow}`,
        now: sharedActorNow,
        origin: isWholeServerShare ? 'shared-server' : 'shared-tab',
      })
    : null;

  const bridge = WsBridge.get(serverId);
  const shouldRestartSubSession = typeof body.type === 'string' || hasCcPreset;
  let patchedSubTransportConfigVersion: number | undefined;
  if (shouldRestartSubSession) {
    const restartFrame = {
      type: 'subsession.restart',
      sessionName: subSessionName,
      ...(typeof body.type === 'string' ? { agentType: body.type } : {}),
      ...(hasCcPreset ? { ccPreset: normalizedCcPresetId ?? null } : {}),
      ...(body.label !== undefined ? { label: body.label } : {}),
      ...(body.description !== undefined ? { description: body.description } : {}),
      ...(body.cwd !== undefined ? { cwd: body.cwd } : {}),
      ...(body.requestedModel !== undefined ? { requestedModel: body.requestedModel } : {}),
      ...(body.activeModel !== undefined ? { activeModel: body.activeModel } : {}),
      ...(body.effort !== undefined ? { effort: body.effort } : {}),
      ...(body.transportConfig !== undefined ? { transportConfig: body.transportConfig } : {}),
      ...(sharedActor ? { sharedActor } : {}),
    };
    if (hasCcPreset && typeof bridge.sendSessionRestartCommand === 'function') {
      const persistApplied = async (applied: AppliedSessionRestartState) => {
        await updateSubSession(c.env.DB, subId, serverId, {
          ...fields,
          type: applied.agentType,
          cc_preset_id: applied.ccPreset,
          requested_model: applied.requestedModel,
          active_model: applied.activeModel,
          ...('label' in body ? { label: applied.label } : {}),
          ...('description' in body ? { description: applied.description } : {}),
          ...('cwd' in body ? { cwd: applied.cwd } : {}),
          ...('effort' in body ? { effort: applied.effort } : {}),
          ...('transportConfig' in body ? { transport_config: applied.transportConfig } : {}),
        });
        bridge.invalidateSessionAgentTypeCache?.(subSessionName);
      };
      let restartResult: SessionRestartRelayResult | { status?: undefined; ok?: boolean; error?: string; errorCode?: string };
      try {
        restartResult = await bridge.sendSessionRestartCommand(restartFrame, { persistApplied }) as SessionRestartRelayResult | { status?: undefined; ok?: boolean; error?: string; errorCode?: string };
      } catch (err) {
        logger.error({ serverId, subId, err }, 'WsBridge sub-session settings relay failed');
        return c.json({ error: 'relay_failed' }, 502);
      }
      if (restartResult.status === 'pending') {
        return c.json({ ok: false, pending: true, requestId: restartResult.requestId }, 202);
      }
      if (restartResult.status === 'superseded') {
        return c.json({ ok: false, superseded: true }, 200);
      }
      if (restartResult.status === 'rejected' || (restartResult.status === undefined && restartResult.ok === false)) {
        return c.json({
          error: restartResult.error || 'relaunch_rejected',
          ...(restartResult.errorCode ? { errorCode: restartResult.errorCode } : {}),
        }, 422);
      }
      if (restartResult.status === 'committed') {
        return c.json({ ok: true, ...(restartResult.applied ? { applied: restartResult.applied } : {}) });
      }
      // legacy_sent or minimal test mock returning { ok: true }
      await updateSubSession(c.env.DB, subId, serverId, fields);
      if (typeof body.type === 'string') {
        bridge.invalidateSessionAgentTypeCache?.(subSessionName);
      }
    } else {
      const writeRes = await updateSubSession(c.env.DB, subId, serverId, fields);
      const restartConfigVersion = body.transportConfig !== undefined
        ? extractCommittedTransportConfigVersion(writeRes)
        : undefined;
      if (typeof body.type === 'string') {
        bridge.invalidateSessionAgentTypeCache?.(subSessionName);
      }
      try {
        bridge.sendToDaemon(JSON.stringify({
          ...restartFrame,
          ...(restartConfigVersion !== undefined ? { configVersion: restartConfigVersion } : {}),
        }));
      } catch (err) {
        logger.error({ serverId, subId, err }, 'WsBridge sub-session settings relay failed');
        return c.json({ error: 'relay_failed' }, 502);
      }
    }
  } else {
    const writeRes = await updateSubSession(c.env.DB, subId, serverId, fields);
    if (body.transportConfig !== undefined) {
      patchedSubTransportConfigVersion = extractCommittedTransportConfigVersion(writeRes);
    }
    if (typeof body.type === 'string') {
      bridge.invalidateSessionAgentTypeCache?.(subSessionName);
    }
  }
  if (!shouldRestartSubSession && body.label !== undefined) {
    try {
      bridge.sendToDaemon(JSON.stringify({
        type: 'subsession.rename',
        sessionName: subSessionName,
        label: body.label ?? null,
        ...(sharedActor ? { sharedActor } : {}),
      }));
    } catch (err) {
      logger.error({ serverId, subId, err }, 'WsBridge sub-session rename relay failed');
      return c.json({ error: 'relay_failed' }, 502);
    }
  }
  if (!shouldRestartSubSession && body.transportConfig !== undefined) {
    try {
      WsBridge.get(serverId).sendToDaemon(JSON.stringify({
        type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
        sessionName: subSessionName,
        transportConfig: body.transportConfig ?? null,
        ...(patchedSubTransportConfigVersion !== undefined ? { configVersion: patchedSubTransportConfigVersion } : {}),
        ...(sharedActor ? { sharedActor } : {}),
      }));
    } catch (err) {
      logger.error({ serverId, subId, err }, 'WsBridge sub-session transportConfig relay failed');
      return c.json({ error: 'relay_failed' }, 502);
    }
  }
  return c.json({ ok: true });
});

/** DELETE /api/server/:id/sub-sessions/:subId — hard delete */
subSessionRoutes.delete('/:id/sub-sessions/:subId', async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  const subId = c.req.param('subId')!;
  const access = await resolveSubSessionRouteAccess(c, serverId, userId);
  if (!access.ok) return access.response;
  const role = access.role;
  if (role !== 'owner' && role !== 'admin') return c.json({ error: 'forbidden' }, 403);

  await deleteSubSession(c.env.DB, subId, serverId);
  const bridge = WsBridge.get(serverId);
  bridge.clearAutoBootstrapStartState?.(subId);
  bridge.invalidateSessionAgentTypeCache?.(`deck_sub_${subId}`);
  void bridge.revalidateShareSocketsForTarget({ kind: 'subsession', serverId, subSessionId: subId });
  return c.json({ ok: true });
});
