import { Hono } from 'hono';
import type { Env } from '../env.js';
import { requireAuth } from '../security/authorization.js';
import { resolveUserByIdentifier } from '../db/user-lookup.js';
import type { Database } from '../db/client.js';
import { randomHex } from '../security/crypto.js';
import { logAudit } from '../security/audit.js';
import { mutateAndRevalidateMachineGroupAccess } from '../ws/machine-group-revalidation.js';
import {
  acquireMachineGroupShareBoundaryLockTx,
  pauseRevokedSharedCronJobs,
} from '../security/server-share-boundary.js';
import {
  assertEnterpriseSchemaGuardInTx,
  getLoadedEnterpriseServerPlugin,
  isEnterpriseSchemaGuardHttpError,
  withEnterpriseGuardedTransaction,
} from '../enterprise-host.js';
import type { EnterpriseMutationDispatchResult, EnterpriseTeamMutationContext } from '../enterprise-contract.js';
import { NODE_ROLE } from '../../../shared/remote-exec.js';
import { daemonScopeFailure, resolveDaemonCallerAuthority } from '../security/daemon-scope.js';
import { resolveHostCliControlPolicy } from '../share/host-cli-control.js';
import { invalidateMachineAdmissionCacheAndNotify } from '../share/machine-admission-cache.js';

class TeamRouteAbortError extends Error {
  constructor(
    public readonly status: 400 | 403 | 404 | 409 | 503,
    public readonly code: string,
    public readonly reason?: string,
  ) {
    super(code);
  }
}

async function runTeamPluginInTx(
  tx: Database,
  ctx: Omit<EnterpriseTeamMutationContext, 'teamId'> & { teamId?: string | null },
): Promise<EnterpriseMutationDispatchResult> {
  const plugin = getLoadedEnterpriseServerPlugin();
  await assertEnterpriseSchemaGuardInTx(tx, plugin);
  if (!plugin?.handleTeamMutation) {
    return { outcome: 'passthrough' };
  }
  return plugin.handleTeamMutation(tx, { ...ctx, teamId: ctx.teamId ?? null });
}

/** A group name is a label, never a paragraph. */
const GROUP_NAME_MAX_CHARS = 120;

export const teamRoutes = new Hono<{
  Bindings: Env;
  Variables: { userId: string; role: string; nodeRole?: string; authServerId?: string };
}>();

// GET /api/team — list teams accessible to the authenticated user (or FULL owner daemon)
teamRoutes.get('/', requireAuth(), async (c) => {
  if (c.get('nodeRole') === NODE_ROLE.CONTROLLED) {
    return c.json({ error: 'forbidden', reason: 'controlled_node_forbidden' }, 403);
  }
  const authority = await resolveDaemonCallerAuthority(c, { denyParticipant: true });
  if (!authority.ok) return daemonScopeFailure(c, authority);
  const userId = authority.actorUserId;
  const directTeams = await c.env.DB.query<{ id: string; name: string; role: string }>(
    `SELECT t.id, t.name, tm.role
     FROM teams t
     JOIN team_members tm ON tm.team_id = t.id
     WHERE tm.user_id = $1
     ORDER BY t.name ASC`,
    [userId],
  );
  const plugin = getLoadedEnterpriseServerPlugin();
  const teams = plugin?.enrichTeamList
    ? await plugin.enrichTeamList(c.env.DB, userId, directTeams)
    : directTeams;
  if (authority.isDaemon && authority.kind === 'owner_daemon') {
    const cliPolicy = await resolveHostCliControlPolicy(c.env.DB, {
      sourceServerId: authority.sourceServerId,
      sourceOwnerUserId: authority.actorUserId,
      authorityKind: authority.hasTurnAuthority ? 'owner' : 'absent',
      now: Date.now(),
    });
    if (cliPolicy.enabled) {
      const authorized = new Set(cliPolicy.authorizedTeamIds);
      return c.json({ teams: teams.filter((team) => authorized.has(team.id)) });
    }
  }
  return c.json({ teams });
});

// POST /api/team — create a new team
teamRoutes.post('/', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const body = await c.req.json<{ name: string }>().catch(() => null);
  if (!body?.name) return c.json({ error: 'name required' }, 400);

  const teamName = body.name;
  const clientIp = c.get('clientIp' as never) as string ?? undefined;
  const teamId = randomHex(16);
  const now = Date.now();

  let handledResponse: { status: number; body: Record<string, unknown> } | null = null;
  try {
    await withEnterpriseGuardedTransaction(c.env.DB, async (tx) => {
      const dispatch = await runTeamPluginInTx(tx, {
        teamId: null,
        actorUserId: userId,
        action: 'create',
        clientIp,
      });
      if (dispatch.outcome === 'handled') {
        handledResponse = { status: dispatch.status, body: dispatch.body };
        return;
      }
      if (dispatch.outcome === 'deny') {
        throw new TeamRouteAbortError(dispatch.status, dispatch.error, dispatch.reason);
      }

      await tx.execute(
        "INSERT INTO teams (id, name, owner_id, plan, created_at) VALUES ($1, $2, $3, 'free', $4)",
        [teamId, teamName, userId, now],
      );

      await tx.execute(
        "INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'owner', $3)",
        [teamId, userId, now],
      );
    });
  } catch (err) {
    const guardErr = isEnterpriseSchemaGuardHttpError(err);
    if (guardErr) {
      return c.json({ error: guardErr.code }, guardErr.status);
    }
    if (err instanceof TeamRouteAbortError) {
      return c.json(err.reason ? { error: err.code, reason: err.reason } : { error: err.code }, err.status);
    }
    throw err;
  }

  if (handledResponse) {
    await invalidateMachineAdmissionCacheAndNotify(c.env.DB, {
      all: true,
      userId,
      reason: 'team_created',
    });
    return c.json((handledResponse as { status: number; body: Record<string, unknown> }).body, (handledResponse as { status: number; body: Record<string, unknown> }).status as 200);
  }

  await invalidateMachineAdmissionCacheAndNotify(c.env.DB, {
    teamId,
    userId,
    reason: 'team_created',
  });
  await logAudit({ userId, action: 'team.create', details: { teamId, name: teamName } }, c.env.DB);

  return c.json({ id: teamId, name: teamName, role: 'owner' }, 201);
});

// GET /api/team/:id — get team details
teamRoutes.get('/:id', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const teamId = c.req.param('id');

  const member = await c.env.DB
    .queryOne<{ role: string }>('SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2', [teamId, userId]);
  if (!member) return c.json({ error: 'not_found' }, 404);

  const team = await c.env.DB
    .queryOne('SELECT * FROM teams WHERE id = $1', [teamId]);
  if (!team) return c.json({ error: 'not_found' }, 404);

  const members = await c.env.DB
    .query(
      `SELECT tm.user_id, tm.role, tm.joined_at, u.username, u.display_name
         FROM team_members tm
         LEFT JOIN users u ON u.id = tm.user_id
        WHERE tm.team_id = $1
        ORDER BY tm.joined_at ASC`,
      [teamId],
    );

  return c.json({ ...team as object, members, myRole: member.role });
});

// POST /api/team/:id/invite — create invite link (owner/admin only)
teamRoutes.post('/:id/invite', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const teamId = c.req.param('id');

  const body = await c.req.json<{ role?: string; email?: string }>().catch(() => ({} as { role?: string; email?: string }));
  const requestedRole = ['admin', 'member'].includes(body.role ?? '') ? body.role : 'member';
  const clientIp = c.get('clientIp' as never) as string ?? undefined;

  let txResult:
    | { kind: 'forbidden'; reason?: string }
    | { kind: 'handled'; status: number; body: Record<string, unknown> }
    | { kind: 'ok'; token: string; expiresAt: number };
  try {
    txResult = await withEnterpriseGuardedTransaction(c.env.DB, async (tx) => {
      const dispatch = await runTeamPluginInTx(tx, {
        teamId,
        actorUserId: userId,
        action: 'invite',
        requestedRole,
        clientIp,
      });
      if (dispatch.outcome === 'handled') {
        return { kind: 'handled' as const, status: dispatch.status, body: dispatch.body };
      }
      if (dispatch.outcome === 'deny') {
        throw new TeamRouteAbortError(dispatch.status, dispatch.error, dispatch.reason);
      }

      const userLock = await tx.queryOne<{ id: string }>('SELECT id FROM users WHERE id = $1 FOR SHARE', [userId]);
      const teamLock = await tx.queryOne<{ id: string }>('SELECT id FROM teams WHERE id = $1 FOR SHARE', [teamId]);
      if (!userLock || !teamLock) return { kind: 'forbidden' as const };
      const member = await tx.queryOne<{ role: string }>(
        "SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2 AND role IN ('owner', 'admin')",
        [teamId, userId],
      );
      if (!member) return { kind: 'forbidden' as const };
      if (requestedRole === 'admin' && member.role !== 'owner') {
        return { kind: 'forbidden' as const, reason: 'owner_required_for_admin_invite' };
      }
      const role = requestedRole!;
      const inviteId = randomHex(16);
      const token = randomHex(24); // 48-char invite token
      const expiresAt = Date.now() + 7 * 24 * 3600 * 1000; // 7 days
      const now = Date.now();
      await tx.execute(
        'INSERT INTO team_invites (id, team_id, email, token, role, invited_by, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
        [inviteId, teamId, body.email ?? null, token, role, userId, expiresAt, now],
      );
      return { kind: 'ok' as const, token, expiresAt };
    });
  } catch (err) {
    const guardErr = isEnterpriseSchemaGuardHttpError(err);
    if (guardErr) {
      return c.json({ error: guardErr.code }, guardErr.status);
    }
    if (err instanceof TeamRouteAbortError) {
      return c.json(err.reason ? { error: err.code, reason: err.reason } : { error: err.code }, err.status);
    }
    throw err;
  }

  if (txResult.kind === 'forbidden') {
    return c.json(txResult.reason ? { error: 'forbidden', reason: txResult.reason } : { error: 'forbidden' }, 403);
  }
  if (txResult.kind === 'handled') return c.json(txResult.body, txResult.status as 200);

  await logAudit({ userId, action: 'team.invite_created', details: { teamId, role: requestedRole } }, c.env.DB);
  return c.json({ token: txResult.token, expiresAt: txResult.expiresAt });
});

// POST /api/team/join/:token — accept invite by token (no team ID needed — token identifies team)
teamRoutes.post('/join/:token', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const token = c.req.param('token');
  const now = Date.now();
  const clientIp = c.get('clientIp' as never) as string ?? undefined;

  let invite:
    | { kind: 'invalid' }
    | { kind: 'handled'; status: number; body: Record<string, unknown> }
    | { kind: 'ok'; team_id: string; role: string };
  try {
    invite = await withEnterpriseGuardedTransaction(c.env.DB, async (tx) => {
      // Serialize team membership additions against account-wide supervision default writes via epoch lock.
      await acquireMachineGroupShareBoundaryLockTx(tx, 'update');
      const dispatch = await runTeamPluginInTx(tx, {
        teamId: null,
        inviteToken: token,
        actorUserId: userId,
        action: 'join',
        clientIp,
      });
      if (dispatch.outcome === 'handled') {
        return { kind: 'handled' as const, status: dispatch.status, body: dispatch.body };
      }
      if (dispatch.outcome === 'deny') {
        throw new TeamRouteAbortError(dispatch.status, dispatch.error, dispatch.reason);
      }
      const inviteMeta = await tx.queryOne<{ team_id: string }>(
        'SELECT team_id FROM team_invites WHERE token = $1 AND used_at IS NULL AND expires_at > $2',
        [token, now],
      );
      if (!inviteMeta) return { kind: 'invalid' as const };
      const userLock = await tx.queryOne<{ id: string }>('SELECT id FROM users WHERE id = $1 FOR SHARE', [userId]);
      const teamLock = await tx.queryOne<{ id: string }>('SELECT id FROM teams WHERE id = $1 FOR SHARE', [inviteMeta.team_id]);
      if (!userLock || !teamLock) return { kind: 'invalid' as const };
      const row = await tx.queryOne<{ id: string; team_id: string; role: string }>(
        'UPDATE team_invites SET used_at = $1 WHERE token = $2 AND used_at IS NULL AND expires_at > $1 RETURNING id, team_id, role',
        [now, token],
      );
      if (!row) return { kind: 'invalid' as const };

      await tx.execute(
        'INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
        [row.team_id, userId, row.role, now],
      );
      return { kind: 'ok' as const, team_id: row.team_id, role: row.role };
    });
  } catch (err) {
    const guardErr = isEnterpriseSchemaGuardHttpError(err);
    if (guardErr) {
      return c.json({ error: guardErr.code }, guardErr.status);
    }
    if (err instanceof TeamRouteAbortError) {
      return c.json(err.reason ? { error: err.code, reason: err.reason } : { error: err.code }, err.status);
    }
    throw err;
  }

  if (invite.kind === 'invalid') return c.json({ error: 'invalid_or_expired_invite' }, 400);
  if (invite.kind === 'handled') {
    await invalidateMachineAdmissionCacheAndNotify(c.env.DB, { all: true, userId, reason: 'team_member_joined' });
    return c.json(invite.body, invite.status as 200);
  }

  await invalidateMachineAdmissionCacheAndNotify(c.env.DB, {
    teamId: invite.team_id,
    userId,
    reason: 'team_member_joined',
  });
  await import('./server.js')
    .then(({ syncTeamMachineGroupsCliControlPolicyLive }) => syncTeamMachineGroupsCliControlPolicyLive(c.env.DB, invite.team_id))
    .catch(() => {});
  await logAudit({ userId, action: 'team.joined', details: { teamId: invite.team_id, via: 'invite' } }, c.env.DB);
  return c.json({ ok: true, teamId: invite.team_id, role: invite.role });
});

// POST /api/team/:id/join — join with invite token in body (legacy route)
teamRoutes.post('/:id/join', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const teamId = c.req.param('id');
  const body = await c.req.json<{ token?: string }>().catch(() => ({} as { token?: string }));
  const now = Date.now();
  const clientIp = c.get('clientIp' as never) as string ?? undefined;

  if (!body.token) {
    return c.json({ error: 'token required' }, 400);
  }

  let invite:
    | { kind: 'invalid' }
    | { kind: 'handled'; status: number; body: Record<string, unknown> }
    | { kind: 'ok'; role: string };
  try {
    invite = await withEnterpriseGuardedTransaction(c.env.DB, async (tx) => {
      // Serialize team membership additions against account-wide supervision default writes via epoch lock.
      await acquireMachineGroupShareBoundaryLockTx(tx, 'update');
      const dispatch = await runTeamPluginInTx(tx, {
        teamId,
        inviteToken: body.token,
        actorUserId: userId,
        action: 'join',
        clientIp,
      });
      if (dispatch.outcome === 'handled') {
        return { kind: 'handled' as const, status: dispatch.status, body: dispatch.body };
      }
      if (dispatch.outcome === 'deny') {
        throw new TeamRouteAbortError(dispatch.status, dispatch.error, dispatch.reason);
      }
      const userLock = await tx.queryOne<{ id: string }>('SELECT id FROM users WHERE id = $1 FOR SHARE', [userId]);
      const teamLock = await tx.queryOne<{ id: string }>('SELECT id FROM teams WHERE id = $1 FOR SHARE', [teamId]);
      if (!userLock || !teamLock) return { kind: 'invalid' as const };
      const row = await tx.queryOne<{ id: string; role: string }>(
        'UPDATE team_invites SET used_at = $1 WHERE token = $2 AND team_id = $3 AND used_at IS NULL AND expires_at > $1 RETURNING id, role',
        [now, body.token, teamId],
      );
      if (!row) return { kind: 'invalid' as const };

      await tx.execute(
        'INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
        [teamId, userId, row.role, now],
      );
      return { kind: 'ok' as const, role: row.role };
    });
  } catch (err) {
    const guardErr = isEnterpriseSchemaGuardHttpError(err);
    if (guardErr) {
      return c.json({ error: guardErr.code }, guardErr.status);
    }
    if (err instanceof TeamRouteAbortError) {
      return c.json(err.reason ? { error: err.code, reason: err.reason } : { error: err.code }, err.status);
    }
    throw err;
  }

  if (invite.kind === 'invalid') return c.json({ error: 'invalid_or_expired_invite' }, 400);
  if (invite.kind === 'handled') {
    await invalidateMachineAdmissionCacheAndNotify(c.env.DB, { all: true, userId, reason: 'team_member_joined' });
    return c.json(invite.body, invite.status as 200);
  }

  await invalidateMachineAdmissionCacheAndNotify(c.env.DB, {
    teamId: teamId!,
    userId,
    reason: 'team_member_joined',
  });
  await import('./server.js')
    .then(({ syncTeamMachineGroupsCliControlPolicyLive }) => syncTeamMachineGroupsCliControlPolicyLive(c.env.DB, teamId!))
    .catch(() => {});
  await logAudit({ userId, action: 'team.joined', details: { teamId, via: 'invite' } }, c.env.DB);
  return c.json({ ok: true, role: invite.role });
});

// PATCH /api/team/:id — rename a group (owner/admin)
teamRoutes.patch('/:id', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const teamId = c.req.param('id');
  const body = await c.req.json<{ name?: string }>().catch(() => null);
  const name = body?.name?.trim();
  if (!name) return c.json({ error: 'group_name_required' }, 400);
  if (name.length > GROUP_NAME_MAX_CHARS) return c.json({ error: 'group_name_too_long' }, 400);
  const clientIp = c.get('clientIp' as never) as string ?? undefined;

  let txResult:
    | { kind: 'denied' }
    | { kind: 'not_found' }
    | { kind: 'handled'; status: number; body: Record<string, unknown> }
    | { kind: 'ok' };
  try {
    txResult = await withEnterpriseGuardedTransaction(c.env.DB, async (tx) => {
      const teamLock = await tx.queryOne<{ id: string }>('SELECT id FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
      if (!teamLock) return { kind: 'denied' as const };
      const dispatch = await runTeamPluginInTx(tx, {
        teamId,
        actorUserId: userId,
        action: 'rename',
        clientIp,
      });
      if (dispatch.outcome === 'handled') {
        return { kind: 'handled' as const, status: dispatch.status, body: dispatch.body };
      }
      if (dispatch.outcome === 'deny') {
        throw new TeamRouteAbortError(dispatch.status, dispatch.error, dispatch.reason);
      }
      const manager = await tx.queryOne<{ role: string }>(
        "SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2 AND role IN ('owner', 'admin')",
        [teamId, userId],
      );
      if (!manager) return { kind: 'denied' as const };
      const renamed = await tx.queryOne<{ id: string }>(
        'UPDATE teams SET name = $2 WHERE id = $1 RETURNING id',
        [teamId, name],
      );
      if (!renamed) return { kind: 'not_found' as const };
      return { kind: 'ok' as const };
    });
  } catch (err) {
    const guardErr = isEnterpriseSchemaGuardHttpError(err);
    if (guardErr) {
      return c.json({ error: guardErr.code }, guardErr.status);
    }
    if (err instanceof TeamRouteAbortError) {
      return c.json(err.reason ? { error: err.code, reason: err.reason } : { error: err.code }, err.status);
    }
    throw err;
  }

  if (txResult.kind === 'denied') return c.json({ error: 'group_manage_denied' }, 403);
  if (txResult.kind === 'not_found') return c.json({ error: 'not_found' }, 404);
  if (txResult.kind === 'handled') return c.json(txResult.body, txResult.status as 200);

  await logAudit({ userId, action: 'team.rename', details: { teamId, name } }, c.env.DB);
  return c.json({ ok: true, id: teamId, name });
});

// DELETE /api/team/:id — delete an empty group (owner only)
//
// Refused while any machine is still in it.
//
// Membership does cascade now, so nothing would dangle -- but a group being
// deleted is exactly when its machines silently lose the access it granted, and
// the owner is the only one who can tell whether that is intended. Emptying it
// first makes that a decision rather than a side effect, one machine at a time.
teamRoutes.delete('/:id', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const teamId = c.req.param('id');
  const clientIp = c.get('clientIp' as never) as string ?? undefined;

  let txResult:
    | { kind: 'owner_required' }
    | { kind: 'has_machines'; machineCount: number }
    | { kind: 'handled'; status: number; body: Record<string, unknown> }
    | { kind: 'ok' };
  try {
    txResult = await withEnterpriseGuardedTransaction(c.env.DB, async (tx) => {
      const dispatch = await runTeamPluginInTx(tx, {
        teamId,
        actorUserId: userId,
        action: 'delete',
        clientIp,
      });
      if (dispatch.outcome === 'handled') {
        return { kind: 'handled' as const, status: dispatch.status, body: dispatch.body };
      }
      if (dispatch.outcome === 'deny') {
        throw new TeamRouteAbortError(dispatch.status, dispatch.error, dispatch.reason);
      }
      const teamLock = await tx.queryOne<{ id: string }>('SELECT id FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
      if (!teamLock) return { kind: 'owner_required' as const };
      // Owner only. An admin manages who is in a group; destroying the group is not
      // the same act, and it cannot be undone by the person it was taken from.
      const owner = await tx.queryOne<{ role: string }>(
        "SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2 AND role = 'owner'",
        [teamId, userId],
      );
      if (!owner) return { kind: 'owner_required' as const };

      const machines = await tx.query<{ server_id: string }>(
        `SELECT mg.server_id FROM machine_groups mg
           JOIN servers s ON s.id = mg.server_id AND s.revoked_at IS NULL
          WHERE mg.team_id = $1`,
        [teamId],
      );
      if (machines.length > 0) {
        return { kind: 'has_machines' as const, machineCount: machines.length };
      }

      // Members and invites carry ON DELETE CASCADE, so they go with it. Machines
      // deliberately do not, which is what the check above exists to cover.
      await tx.execute('DELETE FROM teams WHERE id = $1', [teamId]);
      return { kind: 'ok' as const };
    });
  } catch (err) {
    const guardErr = isEnterpriseSchemaGuardHttpError(err);
    if (guardErr) {
      return c.json({ error: guardErr.code }, guardErr.status);
    }
    if (err instanceof TeamRouteAbortError) {
      return c.json(err.reason ? { error: err.code, reason: err.reason } : { error: err.code }, err.status);
    }
    throw err;
  }

  if (txResult.kind === 'owner_required') return c.json({ error: 'group_owner_required' }, 403);
  if (txResult.kind === 'has_machines') return c.json({ error: 'group_has_machines', machineCount: txResult.machineCount }, 409);
  if (txResult.kind === 'handled') {
    await invalidateMachineAdmissionCacheAndNotify(c.env.DB, { teamId: teamId!, all: true, reason: 'team_deleted' });
    return c.json(txResult.body, txResult.status as 200);
  }

  await invalidateMachineAdmissionCacheAndNotify(c.env.DB, {
    teamId: teamId!,
    reason: 'team_deleted',
  });
  await logAudit({ userId, action: 'team.delete', details: { teamId } }, c.env.DB);
  return c.json({ ok: true });
});

// POST /api/team/:id/member — add someone by username (owner/admin only)
//
// An invite link is the right tool when you cannot reach the person directly.
// When you already know who they are, making you generate a link, send it, and
// wait for them to open it is ceremony -- you are the one with the authority to
// add them, so you add them.
teamRoutes.post('/:id/member', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const teamId = c.req.param('id');
  const body = await c.req.json<{ user?: string; role?: string }>().catch(() => null);
  const identifier = body?.user?.trim();
  if (!identifier) return c.json({ error: 'user_required' }, 400);
  const role = body?.role === 'admin' ? 'admin' : 'member';
  const clientIp = c.get('clientIp' as never) as string ?? undefined;

  let txResult:
    | { kind: 'forbidden'; reason?: string }
    | { kind: 'user_not_found' }
    | { kind: 'self_add_denied' }
    | { kind: 'handled'; status: number; body: Record<string, unknown> }
    | { kind: 'ok'; created: boolean; member: { user_id: string; username: string | null; display_name: string | null; role: string } };
  try {
    txResult = await withEnterpriseGuardedTransaction(c.env.DB, async (tx) => {
      // Serialize team membership additions against account-wide supervision default writes via epoch lock.
      await acquireMachineGroupShareBoundaryLockTx(tx, 'update');
      await assertEnterpriseSchemaGuardInTx(tx, getLoadedEnterpriseServerPlugin());
      // Only a manager of THIS team may add to it. Checked before the lookup so a
      // non-manager cannot use this route to probe which usernames exist.
      const manager = await tx.queryOne<{ role: string }>(
        "SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2 AND role IN ('owner', 'admin')",
        [teamId, userId],
      );
      if (!manager) {
        return { kind: 'forbidden' as const };
      }
      if (role === 'admin' && manager.role !== 'owner') {
        return { kind: 'forbidden' as const, reason: 'owner_required_for_admin_role' };
      }

      const target = await resolveUserByIdentifier(tx, identifier);
      if (!target) {
        return { kind: 'user_not_found' as const };
      }
      if (target.id === userId) {
        return { kind: 'self_add_denied' as const };
      }

      const userLock = await tx.queryOne<{ id: string }>('SELECT id FROM users WHERE id = $1 FOR SHARE', [target.id]);
      if (!userLock) {
        return { kind: 'user_not_found' as const };
      }
      const teamLock = await tx.queryOne<{ id: string }>('SELECT id FROM teams WHERE id = $1 FOR SHARE', [teamId]);
      if (!teamLock) {
        return { kind: 'forbidden' as const };
      }

      // Re-verify caller's effective role under the team lock so concurrent
      // owner deletion / handoff / demotion invalidates pre-lock MVCC checks.
      const activeManager = await tx.queryOne<{ role: string }>(
        "SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2 AND role IN ('owner', 'admin')",
        [teamId, userId],
      );
      if (!activeManager) {
        return { kind: 'forbidden' as const };
      }
      if (role === 'admin' && activeManager.role !== 'owner') {
        return { kind: 'forbidden' as const, reason: 'owner_required_for_admin_role' };
      }

      const dispatch = await runTeamPluginInTx(tx, {
        teamId,
        actorUserId: userId,
        action: 'add_member',
        targetUserId: target.id,
        requestedRole: role,
        clientIp,
      });
      if (dispatch.outcome === 'handled') {
        return { kind: 'handled' as const, status: dispatch.status, body: dispatch.body };
      }
      if (dispatch.outcome === 'deny') {
        throw new TeamRouteAbortError(dispatch.status, dispatch.error, dispatch.reason);
      }

      // Already a member: succeed without changing their role. Re-adding someone
      // must never quietly demote an admin back to member.
      const existing = await tx.queryOne<{ role: string }>(
        'SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2',
        [teamId, target.id],
      );
      if (!existing) {
        await tx.execute(
          'INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, $3, $4)',
          [teamId, target.id, role, Date.now()],
        );
      }
      return {
        kind: 'ok' as const,
        created: !existing,
        member: {
          user_id: target.id,
          username: target.username,
          display_name: target.display_name,
          role: existing?.role ?? role,
        },
      };
    });
  } catch (err) {
    const guardErr = isEnterpriseSchemaGuardHttpError(err);
    if (guardErr) {
      return c.json({ error: guardErr.code }, guardErr.status);
    }
    if (err instanceof TeamRouteAbortError) {
      return c.json(err.reason ? { error: err.code, reason: err.reason } : { error: err.code }, err.status);
    }
    throw err;
  }

  if (txResult.kind === 'forbidden') {
    return c.json(txResult.reason ? { error: 'forbidden', reason: txResult.reason } : { error: 'group_manage_denied' }, 403);
  }
  if (txResult.kind === 'user_not_found') return c.json({ error: 'user_not_found' }, 404);
  if (txResult.kind === 'self_add_denied') return c.json({ error: 'self_add_denied' }, 400);
  if (txResult.kind === 'handled') {
    await invalidateMachineAdmissionCacheAndNotify(c.env.DB, { teamId: teamId!, all: true, reason: 'team_member_added' });
    return c.json(txResult.body, txResult.status as 200);
  }

  if (txResult.created) {
    await invalidateMachineAdmissionCacheAndNotify(c.env.DB, {
      teamId: teamId!,
      userId: txResult.member.user_id,
      reason: 'team_member_added',
    });
    await import('./server.js')
      .then(({ syncTeamMachineGroupsCliControlPolicyLive }) => syncTeamMachineGroupsCliControlPolicyLive(c.env.DB, teamId!))
      .catch(() => {});
    await logAudit({ userId, action: 'team.member_add', details: { teamId, memberId: txResult.member.user_id, role } }, c.env.DB);
  }
  return c.json({ ok: true, member: txResult.member }, txResult.created ? 201 : 200);
});

// PUT /api/team/:id/member/:memberId/role — change member role
teamRoutes.put('/:id/member/:memberId/role', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const teamId = c.req.param('id');
  const memberId = c.req.param('memberId');
  const body = await c.req.json<{ role: string }>().catch(() => null);
  const clientIp = c.get('clientIp' as never) as string ?? undefined;

  if (!['admin', 'member'].includes(body?.role ?? '')) return c.json({ error: 'invalid_role' }, 400);

  let handledResponse: { status: number; body: Record<string, unknown> } | null = null;
  try {
    await mutateAndRevalidateMachineGroupAccess(c.env.DB, { teamId: teamId!, actorId: memberId! }, async (tx) => {
      await assertEnterpriseSchemaGuardInTx(tx, getLoadedEnterpriseServerPlugin());
      const teamLock = await tx.queryOne<{ id: string }>('SELECT id FROM teams WHERE id = $1 FOR SHARE', [teamId]);
      const me = await tx.queryOne<{ role: string }>(
        "SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2 AND role IN ('owner', 'admin')",
        [teamId, userId],
      );
      if (!teamLock || !me) throw new TeamRouteAbortError(403, 'forbidden');
      if (body?.role === 'admin' && me.role !== 'owner') {
        throw new TeamRouteAbortError(403, 'forbidden', 'owner_required_for_admin_role');
      }

      const target = await tx.queryOne<{ role: string }>(
        'SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2',
        [teamId, memberId],
      );
      if (!target) throw new TeamRouteAbortError(404, 'not_found');
      if (target.role === 'owner' && me.role !== 'owner') {
        throw new TeamRouteAbortError(403, 'forbidden', 'owner_target_protected');
      }
      if (target.role === 'admin' && me.role !== 'owner') {
        throw new TeamRouteAbortError(403, 'forbidden', 'owner_required_to_manage_admin');
      }

      const dispatch = await runTeamPluginInTx(tx, {
        teamId,
        actorUserId: userId,
        action: 'change_role',
        targetUserId: memberId,
        requestedRole: body!.role,
        clientIp,
      });
      if (dispatch.outcome === 'handled') {
        handledResponse = { status: dispatch.status, body: dispatch.body };
        return;
      }
      if (dispatch.outcome === 'deny') {
        throw new TeamRouteAbortError(dispatch.status, dispatch.error, dispatch.reason);
      }
      await tx.execute(
        'UPDATE team_members SET role = $1 WHERE team_id = $2 AND user_id = $3',
        [body!.role, teamId, memberId],
      );
    });
  } catch (err) {
    const guardErr = isEnterpriseSchemaGuardHttpError(err);
    if (guardErr) {
      return c.json({ error: guardErr.code }, guardErr.status);
    }
    if (err instanceof TeamRouteAbortError) {
      return c.json(err.reason ? { error: err.code, reason: err.reason } : { error: err.code }, err.status);
    }
    throw err;
  }
  if (handledResponse) {
    await invalidateMachineAdmissionCacheAndNotify(c.env.DB, {
      teamId: teamId!,
      userId: memberId!,
      reason: 'team_role_changed',
    });
    return c.json((handledResponse as { status: number; body: Record<string, unknown> }).body, (handledResponse as { status: number; body: Record<string, unknown> }).status as 200);
  }
  await invalidateMachineAdmissionCacheAndNotify(c.env.DB, {
    teamId: teamId!,
    userId: memberId!,
    reason: 'team_role_changed',
  });
  await logAudit({ userId, action: 'team.role_change', details: { teamId, memberId, role: body!.role } }, c.env.DB);
  return c.json({ ok: true });
});

// DELETE /api/team/:id/member/:memberId — remove member
teamRoutes.delete('/:id/member/:memberId', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const teamId = c.req.param('id');
  const memberId = c.req.param('memberId');
  const clientIp = c.get('clientIp' as never) as string ?? undefined;

  let handledResponse: { status: number; body: Record<string, unknown> } | null = null;
  try {
    await mutateAndRevalidateMachineGroupAccess(c.env.DB, { teamId: teamId!, actorId: memberId! }, async (tx) => {
      await assertEnterpriseSchemaGuardInTx(tx, getLoadedEnterpriseServerPlugin());
      const teamLock = await tx.queryOne<{ id: string }>('SELECT id FROM teams WHERE id = $1 FOR SHARE', [teamId]);
      const me = await tx.queryOne<{ role: string }>(
        'SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2',
        [teamId, userId],
      );
      if (!teamLock || !me) throw new TeamRouteAbortError(403, 'forbidden');
      const isSelfLeave = memberId === userId;
      if (!isSelfLeave && me.role !== 'owner' && me.role !== 'admin') {
        throw new TeamRouteAbortError(403, 'forbidden');
      }

      const target = await tx.queryOne<{ role: string }>(
        'SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2',
        [teamId, memberId],
      );
      if (!target) throw new TeamRouteAbortError(404, 'not_found');
      if (target.role === 'owner') throw new TeamRouteAbortError(403, 'forbidden', 'owner_target_protected');
      if (!isSelfLeave && target.role === 'admin' && me.role !== 'owner') {
        throw new TeamRouteAbortError(403, 'forbidden', 'owner_required_to_manage_admin');
      }

      const dispatch = await runTeamPluginInTx(tx, {
        teamId,
        actorUserId: userId,
        action: 'remove_member',
        targetUserId: memberId,
        clientIp,
      });
      if (dispatch.outcome === 'handled') {
        handledResponse = { status: dispatch.status, body: dispatch.body };
        return;
      }
      if (dispatch.outcome === 'deny') {
        throw new TeamRouteAbortError(dispatch.status, dispatch.error, dispatch.reason);
      }
      await tx.execute(
        'DELETE FROM team_members WHERE team_id = $1 AND user_id = $2',
        [teamId, memberId],
      );
    });
  } catch (err) {
    const guardErr = isEnterpriseSchemaGuardHttpError(err);
    if (guardErr) {
      return c.json({ error: guardErr.code }, guardErr.status);
    }
    if (err instanceof TeamRouteAbortError) {
      return c.json(err.reason ? { error: err.code, reason: err.reason } : { error: err.code }, err.status);
    }
    throw err;
  }
  await invalidateMachineAdmissionCacheAndNotify(c.env.DB, {
    teamId: teamId!,
    userId: memberId!,
    reason: 'team_member_removed',
  });
  await pauseRevokedSharedCronJobs(c.env.DB, { teamId, userId: memberId });
  if (handledResponse) {
    return c.json((handledResponse as { status: number; body: Record<string, unknown> }).body, (handledResponse as { status: number; body: Record<string, unknown> }).status as 200);
  }
  await logAudit({ userId, action: 'team.member_removed', details: { teamId, memberId } }, c.env.DB);
  return c.json({ ok: true });
});
