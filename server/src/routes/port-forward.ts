import { randomBytes } from 'node:crypto';
import { Hono, type Context } from 'hono';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import { resolveAuth } from '../security/authorization.js';
import { describeActionPayload, gateMachineAction } from '../security/machine-action-gate.js';
import { recordMachineActionAuthorized } from '../security/machine-exec-audit.js';
import logger from '../util/logger.js';
import {
  findBlockedPrivateDeviceServerIds,
  isPrivateDeviceBlockedForActorOnSource,
  isSharedOrContributedServer,
  isWholeServerShareUser,
} from '../security/server-share-boundary.js';
import {
  listAccessibleControlledMachines,
  listHostCliControlledMachines,
  resolveMachineTargetServerId,
} from '../share/machine-access.js';
import { resolveMachineOperationalUserWithReason } from '../share/shared-machine-authority.js';
import {
  isControlledTargetWithinHostCliControlPolicy,
  resolveHostCliControlPolicy,
  type HostCliControlPolicy,
} from '../share/host-cli-control.js';
import { MACHINE_ACTION, MACHINE_DENIAL_REASON } from '../../../shared/machine-access-policy.js';
import { classifyMachineTarget } from '../../../shared/machine-reference.js';
import {
  PORT_FORWARD_ERRORS,
  PORT_FORWARD_LIMITS,
  isPortForwardSelfAlias,
  validatePortForwardNodeRef,
  validatePortForwardOpenRequest,
  type PortForwardErrorCode,
} from '../../../shared/port-forward.js';
import { NODE_ROLE, resolveMachineListMaxItems } from '../../../shared/remote-exec.js';
import { resolveEnterpriseAccountMachineListLimit } from '../enterprise-host.js';
import {
  AUTHORITY_DENIAL_HEADER,
  SHARED_MACHINE_AUTHORITY_HEADER,
  TURN_AUTHORITY_INVALIDATED_REASON,
} from '../../../shared/shared-machine-authority.js';
import { isUserStatusActive } from '../../../shared/user-status.js';
import { resolveTurnIceServerAuthority } from '../ws/turn-credentials.js';
import { defaultPortForwardRouter, type PortForwardRouter } from '../ws/port-forward-router.js';

interface ServerRow {
  id: string;
  user_id: string;
  node_role: string | null;
  node_id: string | null;
  revoked_at: number | null;
}

type ControlledAdmission = {
  delegatedActorUserId?: string;
  target: { access_source: string | null };
};

type EndpointResolveResult =
  | { ok: true; serverId: string; nodeId?: string; nodeRole: string; controlledAdmission?: ControlledAdmission }
  | { ok: false; status: 400 | 403 | 404 | 409 | 429; reason: PortForwardErrorCode; error: string };

async function findControlledIdsOutsideHostCliPolicy(
  db: Database,
  policy: Extract<HostCliControlPolicy, { enabled: true }>,
  endpointIds: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(endpointIds.filter((id) => typeof id === 'string' && id.length > 0))];
  if (unique.length === 0) return new Set();
  const controlledRows = await db.query<{ id: string }>(
    'SELECT id FROM servers WHERE id = ANY($1::text[]) AND node_role = $2',
    [unique, NODE_ROLE.CONTROLLED],
  );
  const blocked = new Set<string>();
  for (const row of controlledRows) {
    if (!(await isControlledTargetWithinHostCliControlPolicy(db, policy, row.id))) {
      blocked.add(row.id);
    }
  }
  return blocked;
}

async function resolveNodeFilterServerId(
  db: Database,
  caller: {
    userId: string;
    sourceServerId: string;
    now: number;
    operational: { delegatedActorUserId?: string };
    cliPolicy: HostCliControlPolicy;
  },
  rawNode: string | undefined,
): Promise<
  | { ok: true; filterServerId: string | undefined }
  | { ok: false; status: 400 | 403; reason: PortForwardErrorCode; error: string }
> {
  if (!rawNode) return { ok: true, filterServerId: undefined };
  const ref = validatePortForwardNodeRef(rawNode);
  if (!ref) {
    return { ok: false, status: 400, reason: PORT_FORWARD_ERRORS.INVALID_REQUEST, error: 'invalid node filter' };
  }
  const filterServerId = isPortForwardSelfAlias(ref)
    ? caller.sourceServerId
    : ((await resolveMachineTargetServerId(db, ref)) ?? ref);
  if (!filterServerId) return { ok: true, filterServerId: undefined };
  if (caller.cliPolicy.enabled) {
    const blocked = await findControlledIdsOutsideHostCliPolicy(db, caller.cliPolicy, [filterServerId]);
    if (blocked.has(filterServerId)) {
      return {
        ok: false,
        status: 403,
        reason: PORT_FORWARD_ERRORS.TARGET_FORBIDDEN,
        error: `access denied for node "${rawNode}"`,
      };
    }
    return { ok: true, filterServerId };
  }
  const actingUserId = caller.operational.delegatedActorUserId ?? caller.userId;
  if (await isPrivateDeviceBlockedForActorOnSource(db, {
    sourceServerId: caller.sourceServerId,
    actingUserId,
    targetServerId: filterServerId,
    now: caller.now,
  })) {
    return {
      ok: false,
      status: 403,
      reason: PORT_FORWARD_ERRORS.TARGET_FORBIDDEN,
      error: MACHINE_DENIAL_REASON.PRIVATE_DEVICE_BLOCKED_FOR_HOST,
    };
  }
  return { ok: true, filterServerId };
}

async function resolveEndpointServer(
  db: Database,
  rawRef: string,
  auth: {
    userId: string;
    sourceServerId: string;
    signingKey: string;
    sharedMachineAuthorityHeader: string | undefined;
    operational: { userId: string; delegatedActorUserId?: string; authorityKind: 'absent' | 'owner' | 'participant' };
    cliPolicy: HostCliControlPolicy;
    now: number;
  },
  auditDescription: string,
): Promise<EndpointResolveResult> {
  const isSelf = isPortForwardSelfAlias(rawRef);
  let serverId: string | null = isSelf
    ? auth.sourceServerId
    : await resolveMachineTargetServerId(db, rawRef);

  if (!serverId && !isSelf) {
    // Support deprecated noncanonical ref_name aliases cleanly and fail closed on ambiguity.
    const classified = classifyMachineTarget(rawRef);
    if (classified?.kind === 'legacy_ref_name') {
      const actorId = auth.operational.delegatedActorUserId ?? auth.operational.userId;
      const maxItems = await resolveEnterpriseAccountMachineListLimit(db, {
        userId: actorId,
        defaultMaxItems: resolveMachineListMaxItems(),
      });
      const accessible = auth.cliPolicy.enabled
        ? await listHostCliControlledMachines(db, auth.cliPolicy, maxItems + 1, auth.now)
        : await listAccessibleControlledMachines(
            db,
            actorId,
            auth.now,
            maxItems + 1,
            false,
            { excludePrivateOnSourceServerId: auth.sourceServerId },
          );
      const matches = accessible.filter((row) => row.ref_name === classified.value);
      if (matches.length > 1) {
        return {
          ok: false,
          status: 409,
          reason: PORT_FORWARD_ERRORS.NODE_AMBIGUOUS,
          error: `more than one machine matches "${rawRef}"`,
        };
      }
      if (matches.length === 1) {
        serverId = matches[0]!.id;
      }
    }
  }

  if (!serverId) {
    return {
      ok: false,
      status: 404,
      reason: PORT_FORWARD_ERRORS.NODE_NOT_FOUND,
      error: `node "${rawRef}" not found`,
    };
  }

  const row = await db.queryOne<ServerRow>(
    `SELECT id, user_id, node_role, node_id, revoked_at
       FROM servers
      WHERE id = $1
      LIMIT 1`,
    [serverId],
  );
  if (!row || row.revoked_at != null) {
    return {
      ok: false,
      status: 404,
      reason: PORT_FORWARD_ERRORS.NODE_NOT_FOUND,
      error: `node "${rawRef}" not found or revoked`,
    };
  }

  const nodeRole = row.node_role ?? NODE_ROLE.FULL;
  if (nodeRole === NODE_ROLE.CONTROLLED) {
    const gate = await gateMachineAction(db, {
      token: auth.sharedMachineAuthorityHeader,
      signingKey: auth.signingKey,
      authenticatedSourceServerId: auth.sourceServerId,
      sourceOwnerUserId: auth.userId,
      targetServerId: row.id,
      action: MACHINE_ACTION.EXEC,
      now: auth.now,
      payload: describeActionPayload(auditDescription),
    });
    if (!gate.ok) {
      const authorityInvalidated = gate.reason === MACHINE_DENIAL_REASON.TURN_AUTHORITY_INVALIDATED;
      const reason = gate.status === 429
        ? PORT_FORWARD_ERRORS.RATE_LIMITED
        : gate.reason === MACHINE_DENIAL_REASON.EXEC_DISABLED
          ? PORT_FORWARD_ERRORS.EXEC_DISABLED
          : authorityInvalidated
            ? PORT_FORWARD_ERRORS.SCOPED_AUTH
            : PORT_FORWARD_ERRORS.TARGET_FORBIDDEN;
      return {
        ok: false,
        status: gate.status,
        reason,
        ...(authorityInvalidated ? { authorityInvalidated: true } : {}),
        error: gate.reason === MACHINE_DENIAL_REASON.PRIVATE_DEVICE_BLOCKED_FOR_HOST
          ? MACHINE_DENIAL_REASON.PRIVATE_DEVICE_BLOCKED_FOR_HOST
          : authorityInvalidated
            ? TURN_AUTHORITY_INVALIDATED_REASON
            : `access denied for controlled node "${rawRef}": ${gate.reason}`,
      };
    }
    return {
      ok: true,
      serverId: row.id,
      ...(row.node_id ? { nodeId: row.node_id } : {}),
      nodeRole,
      controlledAdmission: gate.admission,
    };
  }

  // FULL daemon endpoint: strictly authorized for the effective acting user
  // (never allowing a shared participant to bridge the source owner's FULL daemon
  // or any unowned FULL daemon, and never allowing absent authority on a shared host).
  const effectiveActorUserId = auth.operational.delegatedActorUserId ?? auth.userId;
  if (auth.operational.authorityKind === 'absent'
    && !auth.cliPolicy.enabled
    && await isSharedOrContributedServer(db, auth.sourceServerId, auth.now)) {
    return {
      ok: false,
      status: 403,
      reason: PORT_FORWARD_ERRORS.TARGET_FORBIDDEN,
      error: 'shared host requires per-turn authority',
    };
  }
  if (row.user_id !== effectiveActorUserId || await isWholeServerShareUser(db, row.id, effectiveActorUserId, auth.now)) {
    return {
      ok: false,
      status: 403,
      reason: PORT_FORWARD_ERRORS.TARGET_FORBIDDEN,
      error: `access denied for node "${rawRef}"`,
    };
  }
  if (!auth.cliPolicy.enabled && await isPrivateDeviceBlockedForActorOnSource(db, {
    sourceServerId: auth.sourceServerId,
    actingUserId: auth.operational.delegatedActorUserId ?? auth.operational.userId,
    targetServerId: row.id,
    targetOwnerUserId: row.user_id,
    now: auth.now,
  })) {
    return {
      ok: false,
      status: 403,
      reason: PORT_FORWARD_ERRORS.TARGET_FORBIDDEN,
      error: MACHINE_DENIAL_REASON.PRIVATE_DEVICE_BLOCKED_FOR_HOST,
    };
  }
  const ownerRow = await db.queryOne<{ status: string | null }>(
    'SELECT status FROM users WHERE id = $1 LIMIT 1',
    [row.user_id],
  );
  if (!isUserStatusActive(ownerRow?.status)) {
    return {
      ok: false,
      status: 403,
      reason: PORT_FORWARD_ERRORS.TARGET_FORBIDDEN,
      error: 'node owner account is not active',
    };
  }

  return { ok: true, serverId: row.id, nodeRole };
}

export function createPortForwardRoutes(
  router: PortForwardRouter = defaultPortForwardRouter,
) {
  router.configure({
    getIceServers: async (userId, context) => {
      const authority = await resolveTurnIceServerAuthority((context?.db as Database | undefined) ?? null, {
        purpose: 'port_forward',
        userId,
        serverId: context?.listenServerId,
        leaseId: context?.tunnelId,
        routeMode: context?.transportPref,
      });
      return authority.iceServers;
    },
  });

  const routes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();

  const authenticateCaller = async (c: Parameters<typeof resolveAuth>[0]) => {
    const auth = await resolveAuth(c);
    if (!auth) {
      return { ok: false as const, status: 401 as const, reason: PORT_FORWARD_ERRORS.SCOPED_AUTH, error: 'unauthorized' };
    }
    if (auth.nodeRole !== NODE_ROLE.FULL || !auth.serverId) {
      return {
        ok: false as const,
        status: 403 as const,
        reason: PORT_FORWARD_ERRORS.SCOPED_AUTH,
        error: 'FULL daemon credential is required',
      };
    }
    const now = Date.now();
    const sharedMachineAuthorityHeader = c.req.header(SHARED_MACHINE_AUTHORITY_HEADER);
    const operationalResolution = await resolveMachineOperationalUserWithReason(c.env.DB, {
      token: sharedMachineAuthorityHeader,
      signingKey: c.env.JWT_SIGNING_KEY,
      authenticatedSourceServerId: auth.serverId,
      sourceOwnerUserId: auth.userId,
      now,
    });
    if (!operationalResolution.ok) {
      const authorityInvalidated = operationalResolution.invalidReason === 'turn_authority_invalidated';
      return {
        ok: false as const,
        status: 403 as const,
        reason: authorityInvalidated
          ? PORT_FORWARD_ERRORS.SCOPED_AUTH
          : PORT_FORWARD_ERRORS.TARGET_FORBIDDEN,
        ...(authorityInvalidated ? { authorityInvalidated: true } : {}),
        error: authorityInvalidated
          ? 'turn_authority_invalidated: invalid or expired turn authority (possible Server restart)'
          : 'invalid shared machine authority',
      };
    }
    const operational = operationalResolution.user;
    const cliPolicy = await resolveHostCliControlPolicy(c.env.DB, {
      sourceServerId: auth.serverId,
      sourceOwnerUserId: operational.userId,
      authorityKind: operational.authorityKind,
      now,
    });
    return {
      ok: true as const,
      userId: auth.userId,
      sourceServerId: auth.serverId,
      signingKey: c.env.JWT_SIGNING_KEY,
      sharedMachineAuthorityHeader,
      operational,
      cliPolicy,
      now,
    };
  };

  const requireSourceTurnAuthority = async (
    db: Database,
    caller: {
      sourceServerId: string;
      operational: { delegatedActorUserId?: string; authorityKind: 'absent' | 'owner' | 'participant' };
      cliPolicy: HostCliControlPolicy;
      now: number;
    },
    actionLabel: string,
  ): Promise<{ ok: true } | { ok: false; status: 403; reason: PortForwardErrorCode; error: string }> => {
    if (caller.cliPolicy.enabled) return { ok: true };
    if (caller.operational.authorityKind === 'absent'
      && await isSharedOrContributedServer(db, caller.sourceServerId, caller.now)) {
      return {
        ok: false,
        status: 403,
        reason: PORT_FORWARD_ERRORS.TARGET_FORBIDDEN,
        error: `shared host requires per-turn authority to ${actionLabel}`,
      };
    }
    return { ok: true };
  };

  const respondPortForwardFailure = (
    c: Context<{ Bindings: Env; Variables: { userId: string; role: string } }>,
    failure: { ok: false; status: number; reason: PortForwardErrorCode; error: string; authorityInvalidated?: boolean },
  ) => {
    if (failure.authorityInvalidated) {
      c.header(AUTHORITY_DENIAL_HEADER, TURN_AUTHORITY_INVALIDATED_REASON);
    }
    return c.json({ ok: false, reason: failure.reason, error: failure.error }, failure.status as 400 | 401 | 403 | 404 | 429 | 500 | 504);
  };

  routes.post('/', async (c) => {
    const caller = await authenticateCaller(c);
    if (!caller.ok) return respondPortForwardFailure(c, caller);
    const sourceAuth = await requireSourceTurnAuthority(c.env.DB, caller, 'open tunnels');
    if (!sourceAuth.ok) {
      return respondPortForwardFailure(c, sourceAuth);
    }
    const effectiveActorUserId = caller.operational.delegatedActorUserId ?? caller.userId;

    const rawBody = await c.req.text().catch(() => '');
    if (Buffer.byteLength(rawBody, 'utf8') > PORT_FORWARD_LIMITS.MAX_CONTROL_BYTES) {
      return c.json({ ok: false, reason: PORT_FORWARD_ERRORS.INVALID_REQUEST, error: 'request body too large' }, 413);
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      return c.json({ ok: false, reason: PORT_FORWARD_ERRORS.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
    }
    const validated = validatePortForwardOpenRequest(parsedJson);
    if (!validated.ok) {
      return c.json({ ok: false, reason: PORT_FORWARD_ERRORS.INVALID_REQUEST, error: validated.error }, 400);
    }
    const req = validated.value;
    const auditDesc = `port_forward:${req.listenNode}:${req.listenPort}->${req.targetNode}:${req.targetHost}:${req.targetPort}`;

    const [listenResolved, targetResolved] = await Promise.all([
      resolveEndpointServer(c.env.DB, req.listenNode, caller, auditDesc),
      resolveEndpointServer(c.env.DB, req.targetNode, caller, auditDesc),
    ]);
    if (!listenResolved.ok) {
      return respondPortForwardFailure(c, listenResolved);
    }
    if (!targetResolved.ok) {
      return respondPortForwardFailure(c, targetResolved);
    }
    if (listenResolved.serverId === targetResolved.serverId) {
      return c.json({
        ok: false,
        reason: PORT_FORWARD_ERRORS.INVALID_REQUEST,
        error: 'listenNode and targetNode must be different nodes',
      }, 400);
    }

    const controlledTargets = [listenResolved, targetResolved].filter(
      (endpoint): endpoint is typeof endpoint & { controlledAdmission: ControlledAdmission } =>
        endpoint.nodeRole === NODE_ROLE.CONTROLLED && Boolean(endpoint.controlledAdmission),
    );
    if (controlledTargets.length > 0) {
      const payloadMeta = describeActionPayload(auditDesc);
      try {
        for (const endpoint of controlledTargets) {
          await recordMachineActionAuthorized(c.env.DB, {
            correlationId: randomBytes(16).toString('hex'),
            userId: caller.userId,
            sourceServerId: caller.sourceServerId,
            targetServerId: endpoint.serverId,
            ...payloadMeta,
            shell: MACHINE_ACTION.EXEC,
            now: caller.now,
            action: MACHINE_ACTION.EXEC,
            ...(endpoint.controlledAdmission.delegatedActorUserId
              ? { delegatedActorUserId: endpoint.controlledAdmission.delegatedActorUserId }
              : {}),
            accessSource: endpoint.controlledAdmission.target.access_source,
          });
        }
      } catch (err) {
        logger.error({ userId: caller.userId, err }, 'Refusing port-forward — durable audit could not be persisted');
        return c.json({
          ok: false,
          reason: PORT_FORWARD_ERRORS.INTERNAL_ERROR,
          error: 'could not record durable machine action audit',
        }, 500);
      }
    }

    const result = await router.openTunnel({
      userId: effectiveActorUserId,
      listenNode: listenResolved.nodeId ?? req.listenNode,
      listenServerId: listenResolved.serverId,
      ...(listenResolved.nodeId ? { listenNodeId: listenResolved.nodeId } : {}),
      listenPort: req.listenPort,
      targetNode: targetResolved.nodeId ?? req.targetNode,
      targetServerId: targetResolved.serverId,
      ...(targetResolved.nodeId ? { targetNodeId: targetResolved.nodeId } : {}),
      targetHost: req.targetHost,
      targetPort: req.targetPort,
      ttlSeconds: req.ttlSeconds,
      transport: req.transport,
      ...(req.label ? { label: req.label } : {}),
      db: c.env.DB,
    });

    if (!result.ok) {
      return c.json(
        { ok: false, reason: result.reason, error: result.error },
        result.status as 400 | 403 | 404 | 409 | 422 | 429 | 500 | 502 | 503 | 504,
      );
    }
    return c.json({ ok: true, tunnel: result.tunnel });
  });

  routes.get('/', async (c) => {
    const caller = await authenticateCaller(c);
    if (!caller.ok) return respondPortForwardFailure(c, caller);
    const sourceAuth = await requireSourceTurnAuthority(c.env.DB, caller, 'list tunnels');
    if (!sourceAuth.ok) {
      return respondPortForwardFailure(c, sourceAuth);
    }
    const effectiveActorUserId = caller.operational.delegatedActorUserId ?? caller.userId;
    const actingUserId = effectiveActorUserId;
    const nodeFilter = await resolveNodeFilterServerId(c.env.DB, caller, c.req.query('node'));
    if (!nodeFilter.ok) {
      return respondPortForwardFailure(c, nodeFilter);
    }
    const filterServerId = nodeFilter.filterServerId;
    let tunnels = await router.listTunnels(effectiveActorUserId, filterServerId);
    if (tunnels.length > 0) {
      const endpointIds = [...new Set(tunnels.flatMap((t) => [t.listenServerId, t.targetServerId]))];
      const blockedIds = caller.cliPolicy.enabled
        ? await findControlledIdsOutsideHostCliPolicy(c.env.DB, caller.cliPolicy, endpointIds)
        : await findBlockedPrivateDeviceServerIds(c.env.DB, {
            sourceServerId: caller.sourceServerId,
            actingUserId,
            targetServerIds: endpointIds,
          });
      if (blockedIds.size > 0) {
        tunnels = tunnels.filter((t) => !blockedIds.has(t.listenServerId) && !blockedIds.has(t.targetServerId));
      }
    }
    return c.json({ ok: true, tunnels });
  });

  routes.delete('/:tunnelId', async (c) => {
    const caller = await authenticateCaller(c);
    if (!caller.ok) return respondPortForwardFailure(c, caller);
    const sourceAuth = await requireSourceTurnAuthority(c.env.DB, caller, 'close tunnels');
    if (!sourceAuth.ok) {
      return c.json({ ok: false, reason: sourceAuth.reason, error: sourceAuth.error }, sourceAuth.status);
    }
    const effectiveActorUserId = caller.operational.delegatedActorUserId ?? caller.userId;
    const tunnelId = c.req.param('tunnelId');
    if (!tunnelId) {
      return c.json({ ok: false, reason: PORT_FORWARD_ERRORS.INVALID_REQUEST, error: 'tunnelId is required' }, 400);
    }
    const actingUserId = effectiveActorUserId;
    const res = await router.closeTunnelForUser(effectiveActorUserId, tunnelId, 'closed_by_user', async (record) => {
      if (caller.cliPolicy.enabled) {
        const blockedIds = await findControlledIdsOutsideHostCliPolicy(
          c.env.DB,
          caller.cliPolicy,
          [record.listenServerId, record.targetServerId],
        );
        if (blockedIds.size > 0) {
          return {
            ok: false as const,
            status: 403,
            reason: PORT_FORWARD_ERRORS.TARGET_FORBIDDEN,
            error: `access denied for tunnel "${tunnelId}"`,
          };
        }
        return { ok: true as const };
      }
      const blockedIds = await findBlockedPrivateDeviceServerIds(c.env.DB, {
        sourceServerId: caller.sourceServerId,
        actingUserId,
        targetServerIds: [record.listenServerId, record.targetServerId],
      });
      if (blockedIds.size > 0) {
        return {
          ok: false as const,
          status: 403,
          reason: PORT_FORWARD_ERRORS.TARGET_FORBIDDEN,
          error: MACHINE_DENIAL_REASON.PRIVATE_DEVICE_BLOCKED_FOR_HOST,
        };
      }
      return { ok: true as const };
    });
    if (!res.ok) {
      return c.json({
        ok: false,
        reason: res.reason,
        error: res.error,
        ...(res.closedTunnelIds ? { closedTunnelIds: res.closedTunnelIds } : {}),
        ...(res.unconfirmedTunnelIds ? { unconfirmedTunnelIds: res.unconfirmedTunnelIds } : {}),
      }, res.status as 403 | 404 | 504);
    }
    return c.json({ ok: true, closedCount: res.closedTunnelIds.length, closedTunnelIds: res.closedTunnelIds });
  });

  routes.delete('/', async (c) => {
    const caller = await authenticateCaller(c);
    if (!caller.ok) return respondPortForwardFailure(c, caller);
    const sourceAuth = await requireSourceTurnAuthority(c.env.DB, caller, 'close tunnels');
    if (!sourceAuth.ok) {
      return respondPortForwardFailure(c, sourceAuth);
    }
    const effectiveActorUserId = caller.operational.delegatedActorUserId ?? caller.userId;
    const actingUserId = effectiveActorUserId;
    const nodeFilter = await resolveNodeFilterServerId(c.env.DB, caller, c.req.query('node'));
    if (!nodeFilter.ok) {
      return respondPortForwardFailure(c, nodeFilter);
    }
    const filterServerId = nodeFilter.filterServerId;
    const closeResult = await router.closeAllForUser(effectiveActorUserId, filterServerId, 'closed_by_user', async (openTunnels) => {
      if (openTunnels.length === 0) return { ok: true as const };
      const endpointIds = [...new Set(openTunnels.flatMap((t) => [t.listenServerId, t.targetServerId]))];
      if (caller.cliPolicy.enabled) {
        const blockedIds = await findControlledIdsOutsideHostCliPolicy(c.env.DB, caller.cliPolicy, endpointIds);
        if (blockedIds.size > 0) {
          return {
            ok: false as const,
            status: 403,
            reason: PORT_FORWARD_ERRORS.TARGET_FORBIDDEN,
            error: 'access denied for one or more tunnels',
          };
        }
        return { ok: true as const };
      }
      const blockedIds = await findBlockedPrivateDeviceServerIds(c.env.DB, {
        sourceServerId: caller.sourceServerId,
        actingUserId,
        targetServerIds: endpointIds,
      });
      if (blockedIds.size > 0) {
        return {
          ok: false as const,
          status: 403,
          reason: PORT_FORWARD_ERRORS.TARGET_FORBIDDEN,
          error: MACHINE_DENIAL_REASON.PRIVATE_DEVICE_BLOCKED_FOR_HOST,
        };
      }
      return { ok: true as const };
    });
    if (closeResult.denied) {
      return c.json({
        ok: false,
        reason: closeResult.denied.reason,
        error: closeResult.denied.error,
      }, closeResult.denied.status as 403);
    }
    if (!closeResult.confirmed) {
      return c.json({
        ok: false,
        reason: PORT_FORWARD_ERRORS.TIMEOUT,
        error: `close confirmation timed out before endpoints released sockets (${closeResult.unconfirmedTunnelIds.join(', ')})`,
        closedCount: closeResult.closedTunnelIds.length,
        closedTunnelIds: closeResult.closedTunnelIds,
        unconfirmedTunnelIds: closeResult.unconfirmedTunnelIds,
      }, 504);
    }
    return c.json({ ok: true, closedCount: closeResult.closedTunnelIds.length, closedTunnelIds: closeResult.closedTunnelIds });
  });

  return routes;
}

export const portForwardRoutes = createPortForwardRoutes(defaultPortForwardRouter);
