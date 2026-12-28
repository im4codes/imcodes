import { Hono } from 'hono';
import type { Context } from 'hono';
import { z } from 'zod';
import type { Env } from '../env.js';
import type { Database } from '../db/client.js';
import { randomHex, signJwt } from '../security/crypto.js';
import { clampIntLimit } from '../util/clamp-int-limit.js';
import { requireAuth, resolveServerMembershipRole } from '../security/authorization.js';
import { companionTicketClaims, resolveCompanionProvenanceFromContext } from '../security/companion-ws.js';
import {
  isEnterpriseSchemaGuardHttpError,
  withEnterpriseGuardedTransaction,
} from '../enterprise-host.js';
import { resolveEffectivePresenceState } from '../util/presence-route.js';
import { alignedSessionIssuedAt, evaluateUserAccess, loadUserAccess } from '../security/user-status.js';
import {
  acquireServerShareBoundaryLockTx,
  listServerPrivateDeviceBlocksForUser,
  pauseRevokedSharedCronJobs,
} from '../security/server-share-boundary.js';
import { getDbSessionsByServer, getSubSessionsByServer } from '../db/queries.js';
import { sanitizeServerRemarkForRead } from '../../../shared/server-remark.js';
import { resolveUserByIdentifier } from '../db/user-lookup.js';
import { invalidateMachineAdmissionCacheAndNotify } from '../share/machine-admission-cache.js';
import {
  authorizeTabShareGrantInTx,
  createOrUpdateShare,
  deriveShareTransitionKey,
  listActiveSharesForUser,
  listManagedShares,
  listServerShareExecGrants,
  normalizeExistingShareTarget,
  normalizeShareTargetInput,
  resolveEffectiveShareCoverage,
  revokeShare,
  InvalidShareExecGrantError,
  shareTargetRef,
  shareTargetSessionName,
  TabSharePolicyDeniedError,
  updateShare,
  writeShareAuditEvent,
  type ShareRole,
  type ShareScopedTicketClaims,
  type ShareTarget,
  type ShareTargetInput,
} from '../db/tab-sharing.js';
import { NODE_ROLE } from '../../../shared/remote-exec.js';
import {
  projectSharedSessionSupervisionMode,
  SUPERVISION_MODE_PROJECTION_KEY,
} from '../../../shared/supervision-config.js';

export const tabSharingRoutes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();

const shareRoleSchema = z.enum(['viewer', 'participant']);

const shareTargetInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('server'), serverId: z.string().min(1) }),
  z.object({ kind: z.literal('main'), serverId: z.string().min(1), sessionName: z.string().min(1) }),
  z.object({
    kind: z.literal('subsession'),
    serverId: z.string().min(1),
    subSessionId: z.string().min(1).optional(),
    sessionName: z.string().min(1).optional(),
    subSessionDisplayName: z.string().optional(),
  }),
]);

const createShareSchema = z.object({
  target: shareTargetInputSchema,
  targetUserId: z.string().min(1).optional(),
  targetUser: z.string().min(1).optional(),
  role: shareRoleSchema,
  expiresAt: z.number().int().positive().nullable().optional(),
  /** Per-device EXECUTE grant (controlled devices only; the owner is the only one who can manage these shares). Omitted = no grant. */
  execGranted: z.boolean().optional(),
}).refine((body) => body.targetUserId !== undefined || body.targetUser !== undefined, {
  message: 'missing_target_user',
});

const updateShareSchema = z.object({
  role: shareRoleSchema.optional(),
  expiresAt: z.number().int().positive().nullable().optional(),
  execGranted: z.boolean().optional(),
}).refine((body) => body.role !== undefined || body.execGranted !== undefined || Object.prototype.hasOwnProperty.call(body, 'expiresAt'), {
  message: 'empty_update',
});

const openShareSchema = z.object({ target: shareTargetInputSchema });
const ticketSchema = z.object({ target: shareTargetInputSchema });

function managedShareView(
  share: Awaited<ReturnType<typeof listManagedShares>>[number],
  user?: { id: string; display_name: string | null; username: string | null } | null,
  execGranted = false,
) {
  const targetUserId = user?.id ?? share.targetUserId;
  const targetUserDisplayName = user ? (user.display_name ?? user.username ?? user.id) : share.targetUserId;
  return {
    id: share.id,
    target: share.target,
    targetRef: shareTargetRef(share.target),
    targetUser: { id: targetUserId, displayName: targetUserDisplayName },
    targetUserId,
    targetUserDisplayName,
    role: share.role,
    /** The per-device execute grant (controlled devices; false everywhere else and for every pre-grant share). */
    execGranted: share.role === 'participant' && execGranted,
    status: share.revokedAt !== null ? 'revoked' : 'active',
    expiresAt: share.expiresAt,
    createdBy: share.createdBy,
    createdAt: share.createdAt,
    updatedAt: share.updatedAt,
    revokedAt: share.revokedAt,
  };
}

function fallbackTargetLabel(share: Awaited<ReturnType<typeof listActiveSharesForUser>>[number]): string {
  if (share.target.kind === 'server') return share.serverId;
  if (share.target.kind === 'main') return share.target.sessionName;
  return shareTargetSessionName(share.target) ?? share.target.subSessionId;
}

async function recipientShareEntry(
  db: Env['DB'],
  share: Awaited<ReturnType<typeof listActiveSharesForUser>>[number],
  blockMyPrivateDevices = false,
) {
  let serverName: string | null = null;
  let serverRemark: string | null = null;
  let targetLabel: string | null = null;
  let serverStatus: string | null = null;
  let lastHeartbeatAt: number | null = null;
  let sessionState: string | null = null;
  let agentType: string | null = null;
  let parentSessionName: string | null = null;
  let targetAvailable = false;
  if (share.target.kind === 'server') {
    const row = await db.queryOne<{ name: string; remark: string | null; node_role: string | null; status: string | null; last_heartbeat_at: number | null }>(
      'SELECT name, remark, node_role, status, last_heartbeat_at FROM servers WHERE id = $1',
      [share.serverId],
    );
    // A controlled server uses the same FK-backed grant store, but is consumed
    // only by /api/machines. Never turn it into a shared daemon/session entry.
    if (row?.node_role === NODE_ROLE.CONTROLLED) return null;
    targetAvailable = Boolean(row);
    serverName = row?.name ?? null;
    serverRemark = sanitizeServerRemarkForRead(row?.remark);
    targetLabel = row?.name ?? null;
    serverStatus = row?.status ?? null;
    lastHeartbeatAt = row?.last_heartbeat_at ?? null;
  } else if (share.target.kind === 'main') {
    const row = await db.queryOne<{
      server_name: string;
      label: string | null;
      project_name: string | null;
      session_state: string | null;
      agent_type: string | null;
      status: string | null;
      last_heartbeat_at: number | null;
    }>(
      `SELECT sv.name AS server_name, s.label, s.project_name, s.state AS session_state, s.agent_type AS agent_type, sv.status, sv.last_heartbeat_at
         FROM sessions s
         JOIN servers sv ON sv.id = s.server_id
        WHERE s.server_id = $1 AND s.name = $2`,
      [share.serverId, share.target.sessionName],
    );
    targetAvailable = Boolean(row);
    serverName = row?.server_name ?? null;
    targetLabel = row?.label?.trim() || row?.project_name?.trim() || null;
    sessionState = row?.session_state ?? null;
    agentType = row?.agent_type ?? null;
    serverStatus = row?.status ?? null;
    lastHeartbeatAt = row?.last_heartbeat_at ?? null;
  } else {
    const row = await db.queryOne<{
      server_name: string;
      label: string | null;
      type: string | null;
      parent_session: string | null;
      closed_at: number | null;
      status: string | null;
      last_heartbeat_at: number | null;
    }>(
      `SELECT sv.name AS server_name, ss.label, ss.type, ss.parent_session AS parent_session, ss.closed_at AS closed_at, sv.status, sv.last_heartbeat_at
         FROM sub_sessions ss
         JOIN servers sv ON sv.id = ss.server_id
        WHERE ss.server_id = $1 AND ss.id = $2`,
      [share.serverId, share.target.subSessionId],
    );
    targetAvailable = Boolean(row && row.closed_at == null);
    serverName = row?.server_name ?? null;
    targetLabel = row?.label?.trim() || row?.type?.trim() || null;
    agentType = row?.type ?? null;
    parentSessionName = row?.parent_session ?? null;
    serverStatus = row?.status ?? null;
    lastHeartbeatAt = row?.last_heartbeat_at ?? null;
  }
  if (serverStatus === 'online') {
    const effective = await resolveEffectivePresenceState({
      serverId: share.serverId,
      dbStatus: serverStatus,
      dbLastHeartbeatAt: lastHeartbeatAt,
      now: Date.now(),
    });
    lastHeartbeatAt = effective.lastHeartbeatAt;
  }
  return {
    id: share.id,
    serverId: share.serverId,
    serverName: serverName ?? share.serverId,
    ...(serverRemark ? { serverRemark } : {}),
    target: share.target,
    targetRef: shareTargetRef(share.target),
    targetSessionName: shareTargetSessionName(share.target),
    role: share.role,
    availability: targetAvailable ? 'available' : 'unavailable',
    status: targetAvailable ? 'active' : 'target-unavailable',
    targetLabel: targetLabel ?? fallbackTargetLabel(share),
    historyCutoffAt: 0,
    expiresAt: share.expiresAt,
    serverStatus: serverStatus ?? null,
    lastHeartbeatAt: lastHeartbeatAt ?? null,
    blockMyPrivateDevices,
    ...(sessionState ? { sessionState } : {}),
    ...(agentType ? { agentType } : {}),
    ...(parentSessionName ? { parentSessionName } : {}),
  };
}

async function isControlledNodeShareTarget(db: Env['DB'], target: ShareTarget): Promise<boolean> {
  const row = await db.queryOne<{ node_role: string | null }>(
    'SELECT node_role FROM servers WHERE id = $1',
    [target.serverId],
  );
  return row?.node_role === NODE_ROLE.CONTROLLED;
}

async function requireShareManager(db: Env['DB'], serverId: string, userId: string): Promise<boolean> {
  const server = await db.queryOne<{ user_id: string; node_role: string | null }>(
    'SELECT user_id, node_role FROM servers WHERE id = $1 AND revoked_at IS NULL',
    [serverId],
  );
  if (!server) return false;
  // Team admins may manage ordinary Tab shares, but a controlled node is a
  // personal root/SYSTEM-capable credential. Only its direct owner may grant,
  // change or revoke access to it.
  // A controlled node is a personal root/SYSTEM-capable credential, so only its
  // direct owner manages grants. Sharing management stays OUTSIDE operator
  // authority: a Participant must never be able to grant further access.
  //
  // There is deliberately no additional team test. It used to require the owner
  // to still hold membership in the machine's team, which made a team admin
  // able to take someone's machine hostage: remove the owner from the team and
  // they can no longer grant, revoke, or move the machine out of it. A machine
  // belongs to whoever installed it, and a team is a group they put it in.
  if (server.node_role === NODE_ROLE.CONTROLLED) {
    return server.user_id === userId;
  }
  // Re-share is the single deliberate exception to whole-server participant
  // authority. Resolve durable membership only; an incoming share can never
  // bootstrap another grant.
  const role = await resolveServerMembershipRole(db, serverId, userId);
  return role === 'owner' || role === 'admin';
}

async function auditShareLifecycle(c: Context<{ Bindings: Env; Variables: { userId: string; role: string } }>, params: {
  actionType: 'share.create' | 'share.update' | 'share.revoke';
  decision: 'accepted' | 'rejected' | 'updated';
  actorUserId: string;
  targetUserId?: string | null;
  target: ShareTarget;
  shareId?: string | null;
  reason?: 'share-role-denied' | 'share-target-unavailable' | null;
  snapshot?: Record<string, unknown>;
  createdAt: number;
}): Promise<void> {
  const idempotencyKey = deriveShareTransitionKey({
    actionType: params.actionType,
    target: params.target,
    primaryShareId: params.shareId ?? null,
    transitionEpochMs: params.createdAt,
  });
  await writeShareAuditEvent(c.env.DB, {
    id: randomHex(16),
    serverId: params.target.serverId,
    actorKind: 'user',
    actorUserId: params.actorUserId,
    targetUserId: params.targetUserId ?? null,
    effectiveActorRole: 'server-manager',
    target: params.target,
    actionType: params.actionType,
    decision: params.decision,
    reason: params.reason ?? null,
    snapshot: params.snapshot ?? {},
    primaryShareId: params.shareId ?? null,
    idempotencyKey,
    createdAt: params.createdAt,
  });
}

tabSharingRoutes.get('/shares', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const shares = await listActiveSharesForUser(c.env.DB, userId, Date.now());
  const blockedServerIds = await listServerPrivateDeviceBlocksForUser(
    c.env.DB,
    userId,
    shares.map((share) => share.serverId),
  );
  const entries = await Promise.all(
    shares.map((share) => recipientShareEntry(c.env.DB, share, blockedServerIds.has(share.serverId))),
  );
  return c.json({ shares: entries.filter((entry) => entry !== null) });
});

tabSharingRoutes.post('/shares/open', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const body = await c.req.json().catch(() => null);
  const parsed = openShareSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);
  const target = await normalizeExistingShareTarget(c.env.DB, parsed.data.target as ShareTargetInput);
  if (!target) return c.json({ error: 'forbidden', reason: 'share-target-unavailable' }, 403);
  const queryServerId = c.req.query('serverId');
  if (queryServerId !== undefined && queryServerId !== target.serverId) {
    return c.json({ error: 'forbidden', reason: 'share-target-unavailable' }, 403);
  }
  if (await isControlledNodeShareTarget(c.env.DB, target)) {
    return c.json({ error: 'forbidden', reason: 'share-target-unavailable' }, 403);
  }
  const coverage = await resolveEffectiveShareCoverage(c.env.DB, { userId, target, now: Date.now() });
  if (!coverage) return c.json({ error: 'forbidden', reason: 'share-revoked' }, 403);
  const effectiveTarget: ShareTarget = (target.kind === 'main' && coverage.serverParticipantAuthority === true)
    ? { kind: 'server', serverId: target.serverId }
    : target;

  const server = await c.env.DB.queryOne<{ id: string; name: string; remark: string | null; status: string | null; last_heartbeat_at: number | null }>(
    'SELECT id, name, remark, status, last_heartbeat_at FROM servers WHERE id = $1',
    [target.serverId],
  );
  if (!server) return c.json({ error: 'forbidden', reason: 'share-target-unavailable' }, 403);

  const mainRows = await getDbSessionsByServer(c.env.DB, target.serverId);
  // Tab-sharing shared sub-session list: execution clones must NEVER leak into a
  // share's sub-session list, so they are excluded (default).
  const subRows = await getSubSessionsByServer(c.env.DB, target.serverId, { includeExecutionClones: false });
  const subSessions = (() => {
    if (effectiveTarget.kind === 'server') return subRows;
    const covered = new Set<string>([
      effectiveTarget.kind === 'main' ? effectiveTarget.sessionName : `deck_sub_${effectiveTarget.subSessionId}`,
    ]);
    const includedIds = new Set<string>();
    if (effectiveTarget.kind === 'subsession') {
      includedIds.add(effectiveTarget.subSessionId);
    }
    let added = true;
    while (added) {
      added = false;
      for (const subSession of subRows) {
        if (includedIds.has(subSession.id)) continue;
        const parent = subSession.parent_session;
        if (!parent) continue;
        if (covered.has(parent) || covered.has(`deck_sub_${parent}`)) {
          includedIds.add(subSession.id);
          covered.add(`deck_sub_${subSession.id}`);
          added = true;
        }
      }
    }
    return subRows.filter((subSession) => includedIds.has(subSession.id));
  })();
  const { WsBridge } = await import('../ws/bridge.js');
  const bridge = WsBridge.get(target.serverId);
  const subById = new Map(subRows.map((row) => [row.id, row]));
  const isSubSessionIncognito = (subSession: (typeof subRows)[number]): boolean => {
    if (bridge.isIncognitoSessionName(`deck_sub_${subSession.id}`)) return true;
    let parent = subSession.parent_session;
    const visited = new Set<string>();
    while (parent && !visited.has(parent)) {
      visited.add(parent);
      if (bridge.isIncognitoSessionName(parent)) return true;
      if (parent.startsWith('deck_sub_')) {
        const parentRow = subById.get(parent.slice('deck_sub_'.length));
        parent = parentRow?.parent_session ?? null;
      } else {
        break;
      }
    }
    return false;
  };
  const publicSubSessions = subSessions.filter((subSession) => !isSubSessionIncognito(subSession));
  const publicMainRows = mainRows.filter((session) => !bridge.isIncognitoSessionName(session.name));
  const sessions = effectiveTarget.kind === 'server'
    ? publicMainRows
    : effectiveTarget.kind === 'main'
      ? publicMainRows.filter((session) => session.name === effectiveTarget.sessionName)
      : publicMainRows.filter((session) => publicSubSessions.some((subSession) => subSession.parent_session === session.name));
  const includeActiveDispatch = coverage.effectiveRole === 'participant';

  const projectedSessions = (() => {
    if (effectiveTarget.kind !== 'server' || !bridge.hasReceivedActiveMainSessionSnapshot()) {
      return sessions.map((session) => ({
        sessionName: session.name,
        title: session.label?.trim() || session.project_name,
        state: session.state,
        agentType: session.agent_type,
        [SUPERVISION_MODE_PROJECTION_KEY]: projectSharedSessionSupervisionMode(session.transport_config),
        ...(includeActiveDispatch
          ? { activeDispatchId: bridge.getActiveDispatchIdForSession(session.name) }
          : {}),
      }));
    }
    const dbByName = new Map(sessions.map((row) => [row.name, row]));
    const liveByName = new Map(
      bridge.getPublicActiveMainSessions()
        .filter((row) => !row.name.startsWith('deck_sub_'))
        .map((row) => [row.name, row]),
    );
    const orderedNames = [
      ...sessions.map((row) => row.name),
      ...Array.from(liveByName.keys()).filter((name) => !dbByName.has(name)),
    ];
    return orderedNames.map((name) => {
      const dbRow = dbByName.get(name);
      const liveRow = liveByName.get(name);
      return {
        sessionName: name,
        title: liveRow?.label?.trim()
          || dbRow?.label?.trim()
          || liveRow?.project
          || dbRow?.project_name
          || name,
        state: liveRow?.state ?? dbRow?.state ?? 'stopped',
        agentType: liveRow?.agentType || dbRow?.agent_type || '',
        [SUPERVISION_MODE_PROJECTION_KEY]: projectSharedSessionSupervisionMode(dbRow?.transport_config),
        ...(includeActiveDispatch
          ? { activeDispatchId: bridge.getActiveDispatchIdForSession(name) }
          : {}),
      };
    });
  })();

  const effectiveServerPresence = server.status === 'online'
    ? await resolveEffectivePresenceState({
      serverId: server.id,
      dbStatus: server.status,
      dbLastHeartbeatAt: server.last_heartbeat_at,
      now: Date.now(),
    })
    : null;
  const openedRemark = sanitizeServerRemarkForRead(server.remark);
  return c.json({
    server: {
      id: server.id,
      name: server.name,
      ...(openedRemark ? { remark: openedRemark } : {}),
      status: server.status,
      lastHeartbeatAt: effectiveServerPresence?.lastHeartbeatAt ?? server.last_heartbeat_at,
    },
    target: effectiveTarget,
    coverage,
    sessions: projectedSessions,
    subSessions: publicSubSessions.map((subSession) => {
      const subState = bridge.getActiveSubSessionState(`deck_sub_${subSession.id}`);
      return {
        subSessionId: subSession.id,
        sessionName: `deck_sub_${subSession.id}`,
        title: subSession.label?.trim() || subSession.type,
        type: subSession.type,
        parentSessionName: subSession.parent_session,
        ...(subState ? { state: subState } : {}),
        [SUPERVISION_MODE_PROJECTION_KEY]: projectSharedSessionSupervisionMode(subSession.transport_config),
        ...(includeActiveDispatch
          ? { activeDispatchId: bridge.getActiveDispatchIdForSession(`deck_sub_${subSession.id}`) }
          : {}),
      };
    }),
  });
});

tabSharingRoutes.post('/shares/ws-ticket', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const companion = resolveCompanionProvenanceFromContext(c);
  if (companion.kind === 'invalid') {
    return c.json({ error: 'forbidden' }, 403);
  }
  const body = await c.req.json().catch(() => null);
  const parsed = ticketSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);
  const target = await normalizeExistingShareTarget(c.env.DB, parsed.data.target as ShareTargetInput);
  if (!target) return c.json({ error: 'forbidden', reason: 'share-target-unavailable' }, 403);
  const queryServerId = c.req.query('serverId');
  if (queryServerId !== undefined && queryServerId !== target.serverId) {
    return c.json({ error: 'forbidden', reason: 'share-target-unavailable' }, 403);
  }
  if (await isControlledNodeShareTarget(c.env.DB, target)) {
    return c.json({ error: 'forbidden', reason: 'share-target-unavailable' }, 403);
  }
  const userAccess = await loadUserAccess(c.env.DB, userId);
  const callerIssuedAt = c.get('authIssuedAt' as never) as number | undefined;
  const userDecision = evaluateUserAccess(userAccess, callerIssuedAt);
  if (!userDecision.ok) return c.json({ error: userDecision.code }, 403);
  const issuedAt = Date.now();
  const snapshot = await resolveEffectiveShareCoverage(c.env.DB, { userId, target, now: issuedAt });
  if (!snapshot) return c.json({ error: 'forbidden', reason: 'share-revoked' }, 403);
  const maxExpiresAt = issuedAt + 30_000;
  const expiresAt = snapshot.nextCoverageRecheckAt === null
    ? maxExpiresAt
    : Math.min(maxExpiresAt, snapshot.nextCoverageRecheckAt);
  if (expiresAt <= issuedAt) return c.json({ error: 'forbidden', reason: 'share-expired' }, 403);

  const claims: ShareScopedTicketClaims = {
    type: 'share-ws-ticket',
    sub: userId,
    jti: randomHex(16),
    serverId: target.serverId,
    target,
    snapshot,
    issuedAt,
    expiresAt,
    sva: userAccess?.sessionsValidAfter ?? 0,
    ...(companion.kind === 'companion' ? companionTicketClaims(companion.provenance) : {}),
  };
  const ttlSeconds = Math.max(1, Math.ceil((expiresAt - issuedAt) / 1000));
  const jwtPayload: Record<string, unknown> = companion.kind === 'companion'
    ? { ...claims, iat: alignedSessionIssuedAt(userAccess?.sessionsValidAfter ?? 0, issuedAt) }
    : (claims as unknown as Record<string, unknown>);
  const ticket = signJwt(jwtPayload, c.env.JWT_SIGNING_KEY, ttlSeconds);
  return c.json({ ticket, claims });
});

tabSharingRoutes.get('/server/:serverId/shares', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('serverId') ?? '';
  if (!await requireShareManager(c.env.DB, serverId, userId)) return c.json({ error: 'forbidden' }, 403);
  const targetKind = c.req.query('targetKind');
  const requestedTarget = targetKind === 'server'
    ? normalizeShareTargetInput({ kind: 'server', serverId })
    : targetKind === 'main'
      ? normalizeShareTargetInput({ kind: 'main', serverId, sessionName: c.req.query('sessionName') ?? '' })
      : targetKind === 'subsession'
        ? normalizeShareTargetInput({ kind: 'subsession', serverId, subSessionId: c.req.query('subSessionId') ?? '' })
        : null;
  const shares = (await listManagedShares(c.env.DB, serverId)).filter((share) => (
    !requestedTarget
      || (share.target.kind === requestedTarget.kind && shareTargetRef(share.target) === shareTargetRef(requestedTarget))
  ));
  const userIds = [...new Set(shares.map((share) => share.targetUserId))];
  const users = userIds.length === 0 ? [] : await c.env.DB.query<{ id: string; display_name: string | null; username: string | null }>(
    `SELECT id, display_name, username FROM users WHERE id = ANY($1::text[])`,
    [userIds],
  );
  const userById = new Map(users.map((user) => [user.id, user]));
  const execGrants = await listServerShareExecGrants(c.env.DB, serverId);
  return c.json({ shares: shares.map((share) => managedShareView(share, userById.get(share.targetUserId), execGrants.get(share.id) === true)) });
});

function respondTabSharePolicyDenied(
  c: Context<{ Bindings: Env; Variables: { userId: string; role: string } }>,
  denied: { status: 400 | 403 | 404 | 409; error: string; reason?: string; hideTarget?: boolean },
): Response {
  if (denied.hideTarget || denied.status === 400 || denied.status === 404) {
    return c.json({ error: 'invalid_body', reason: 'target_user_unavailable' }, 400);
  }
  return c.json(denied.reason ? { error: denied.error, reason: denied.reason } : { error: denied.error }, denied.status);
}

tabSharingRoutes.post('/server/:serverId/shares', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('serverId') ?? '';
  const body = await c.req.json().catch(() => null);
  const parsed = createShareSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);
  const targetUserInput = parsed.data.targetUserId ?? parsed.data.targetUser ?? '';
  if (parsed.data.target.serverId !== serverId) return c.json({ error: 'invalid_body', reason: 'server_mismatch' }, 400);
  const normalizedTarget = normalizeShareTargetInput(parsed.data.target as ShareTargetInput);
  const now = Date.now();
  if (!normalizedTarget) return c.json({ error: 'invalid_body', reason: 'invalid_target' }, 400);
  if (!await requireShareManager(c.env.DB, serverId, userId)) {
    await auditShareLifecycle(c, {
      actionType: 'share.create',
      decision: 'rejected',
      actorUserId: userId,
      targetUserId: null,
      target: normalizedTarget,
      reason: 'share-role-denied',
      createdAt: now,
    });
    return c.json({ error: 'forbidden' }, 403);
  }
  const targetUser = await resolveUserByIdentifier(c.env.DB as Database, targetUserInput);
  if (!targetUser) return c.json({ error: 'invalid_body', reason: 'target_user_unavailable' }, 400);
  const targetUserId = targetUser.id;
  if (targetUserId === userId) return c.json({ error: 'invalid_body', reason: 'self_share_denied' }, 400);

  // No team is required to share one machine with one person. Sharing a group
  // of machines with a team is the other mechanism, and the two are
  // independent: making the first go through the second meant a machine could
  // not be shared at all until it was put in a team, and then only with people
  // already in that team.
  //
  // The write-time check this replaces reasoned correctly from a premise that
  // no longer holds. It refused to store a grant admission would not honour, so
  // that stored state and effective state stayed the same thing. Admission
  // honours an individual grant on its own now, so that same principle points
  // the other way.
  const target = await normalizeExistingShareTarget(c.env.DB, parsed.data.target as ShareTargetInput);
  if (!target) return c.json({ error: 'invalid_body', reason: 'share-target-unavailable' }, 400);

  let txResult:
    | { kind: 'ok'; share: Awaited<ReturnType<typeof createOrUpdateShare>> }
    | { kind: 'target_unavailable' };
  try {
    txResult = await withEnterpriseGuardedTransaction(c.env.DB, async (tx) => {
      // Serialize direct share creation/upsert with account-wide supervision default writes for this server.
      await acquireServerShareBoundaryLockTx(tx, serverId);
      const authz = await authorizeTabShareGrantInTx(tx, {
        actorUserId: userId,
        serverId,
        targetUserId,
      });
      if (authz === 'target_unavailable') {
        return { kind: 'target_unavailable' as const };
      }
      // One upsert changes role/expiry/grant together; POST omission revokes a prior grant.
      const created = await createOrUpdateShare(tx, {
        id: randomHex(16), target, targetUserId, role: parsed.data.role as ShareRole,
        createdBy: userId, expiresAt: parsed.data.expiresAt ?? null,
        execGranted: parsed.data.execGranted, now,
      });
      return { kind: 'ok' as const, share: created };
    });
  } catch (error) {
    const guardErr = isEnterpriseSchemaGuardHttpError(error);
    if (guardErr) return c.json({ error: guardErr.code }, guardErr.status);
    if (error instanceof TabSharePolicyDeniedError) {
      return respondTabSharePolicyDenied(c, { status: error.status, error: error.code, reason: error.reason, hideTarget: error.hideTarget });
    }
    if (error instanceof InvalidShareExecGrantError) return c.json({ error: 'invalid_body', reason: error.message }, 400);
    throw error;
  }
  if (txResult.kind === 'target_unavailable') {
    return c.json({ error: 'invalid_body', reason: 'share-target-unavailable' }, 400);
  }
  const share = txResult.share;
  // Invalidate synchronously FIRST before awaiting audit or WS revalidation.
  const shareInvalidation = invalidateMachineAdmissionCacheAndNotify(c.env.DB, {
    serverId,
    userId: share.targetUserId,
    reason: 'share',
  });
  const wantsExecGrant = share.execGranted;
  await auditShareLifecycle(c, {
    actionType: share.createdAt === now ? 'share.create' : 'share.update',
    decision: share.createdAt === now ? 'accepted' : 'updated',
    actorUserId: userId,
    targetUserId,
    target,
    shareId: share.id,
    snapshot: { role: share.role, expiresAt: share.expiresAt, ...(target.kind === 'server' ? { execGranted: wantsExecGrant } : {}) },
    createdAt: now,
  });
  void import('../ws/bridge.js').then(({ WsBridge }) => WsBridge.get(serverId).revalidateShareSocketsForUser(share.targetUserId)).catch(() => {});
  await Promise.all([
    shareInvalidation,
    import('./server.js').then(({ syncServerCliControlPolicyLive }) => syncServerCliControlPolicyLive(c.env.DB, serverId)).catch(() => {}),
    import('../services/global-task-hub.js').then(({ globalTaskHub }) => globalTaskHub.notifyAccessChanged(c.env.DB, { userId: share.targetUserId, serverId })).catch(() => {}),
  ]);
  return c.json({ share: managedShareView(share, targetUser, wantsExecGrant) }, share.createdAt === now ? 201 : 200);
});

tabSharingRoutes.patch('/server/:serverId/shares/:shareId', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('serverId') ?? '';
  if (!await requireShareManager(c.env.DB, serverId, userId)) return c.json({ error: 'forbidden' }, 403);
  const body = await c.req.json().catch(() => null);
  const parsed = updateShareSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);
  const now = Date.now();
  let share: Awaited<ReturnType<typeof updateShare>>;
  try {
    share = await updateShare(c.env.DB, {
      shareId: c.req.param('shareId') ?? '',
      serverId,
      role: parsed.data.role,
      expiresAt: parsed.data.expiresAt,
      execGranted: parsed.data.execGranted,
      actorUserId: userId,
      now,
    });
  } catch (error) {
    const guardErr = isEnterpriseSchemaGuardHttpError(error);
    if (guardErr) return c.json({ error: guardErr.code }, guardErr.status);
    if (error instanceof TabSharePolicyDeniedError) {
      return respondTabSharePolicyDenied(c, { status: error.status, error: error.code, reason: error.reason, hideTarget: error.hideTarget });
    }
    if (error instanceof InvalidShareExecGrantError) return c.json({ error: 'invalid_body', reason: error.message }, 400);
    throw error;
  }
  if (!share) return c.json({ error: 'not_found' }, 404);
  // Invalidate synchronously FIRST before awaiting audit or WS revalidation.
  const shareInvalidation = invalidateMachineAdmissionCacheAndNotify(c.env.DB, {
    serverId,
    userId: share.targetUserId,
    reason: 'share',
  });
  const execGranted = share.execGranted;
  await auditShareLifecycle(c, {
    actionType: 'share.update',
    decision: 'updated',
    actorUserId: userId,
    targetUserId: share.targetUserId,
    target: share.target,
    shareId: share.id,
    snapshot: { role: share.role, expiresAt: share.expiresAt, ...(share.target.kind === 'server' ? { execGranted } : {}) },
    createdAt: now,
  });
  void import('../ws/bridge.js').then(({ WsBridge }) => WsBridge.get(serverId).revalidateShareSocketsForUser(share.targetUserId)).catch(() => {});
  await Promise.all([
    shareInvalidation,
    import('./server.js').then(({ syncServerCliControlPolicyLive }) => syncServerCliControlPolicyLive(c.env.DB, serverId)).catch(() => {}),
    import('../services/global-task-hub.js').then(({ globalTaskHub }) => globalTaskHub.notifyAccessChanged(c.env.DB, { userId: share.targetUserId, serverId })).catch(() => {}),
  ]);
  return c.json({ share: managedShareView(share, await resolveUserByIdentifier(c.env.DB as Database, share.targetUserId), execGranted) });
});

tabSharingRoutes.delete('/server/:serverId/shares/:shareId', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('serverId') ?? '';
  if (!await requireShareManager(c.env.DB, serverId, userId)) return c.json({ error: 'forbidden' }, 403);
  const now = Date.now();
  const share = await revokeShare(c.env.DB, { shareId: c.req.param('shareId') ?? '', serverId, now });
  if (!share) return c.json({ error: 'not_found' }, 404);
  // Invalidate synchronously FIRST before awaiting audit or WS revalidation.
  const shareInvalidation = invalidateMachineAdmissionCacheAndNotify(c.env.DB, {
    serverId,
    userId: share.targetUserId,
    reason: 'share',
  });
  await auditShareLifecycle(c, {
    actionType: 'share.revoke',
    decision: 'updated',
    actorUserId: userId,
    targetUserId: share.targetUserId,
    target: share.target,
    shareId: share.id,
    snapshot: { revokedAt: share.revokedAt },
    createdAt: now,
  });
  void import('../ws/bridge.js').then(({ WsBridge }) => WsBridge.get(serverId).revalidateShareSocketsForUser(share.targetUserId)).catch(() => {});
  await Promise.all([
    shareInvalidation,
    import('./server.js').then(({ syncServerCliControlPolicyLive }) => syncServerCliControlPolicyLive(c.env.DB, serverId)).catch(() => {}),
    import('../services/global-task-hub.js').then(({ globalTaskHub }) => globalTaskHub.notifyAccessChanged(c.env.DB, { userId: share.targetUserId, serverId })).catch(() => {}),
  ]);
  await pauseRevokedSharedCronJobs(c.env.DB, { serverId, userId: share.targetUserId, now });
  return c.json({ share: managedShareView(share, await resolveUserByIdentifier(c.env.DB as Database, share.targetUserId)) });
});

tabSharingRoutes.get('/server/:serverId/share-audit', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('serverId') ?? '';
  if (!await requireShareManager(c.env.DB, serverId, userId)) return c.json({ error: 'forbidden' }, 403);
  const limit = clampIntLimit(c.req.query('limit'), 50, 1, 100);
  const rows = await c.env.DB.query<Record<string, unknown>>(
    `SELECT id, server_id, actor_kind, actor_user_id, target_user_id, effective_actor_role,
            target_kind, target_ref, action_type, decision, reason, snapshot,
            primary_share_id, action_id, idempotency_key, created_at
       FROM share_audit_events
      WHERE server_id = $1
      ORDER BY created_at DESC
      LIMIT $2`,
    [serverId, limit],
  );
  return c.json({ events: rows });
});
