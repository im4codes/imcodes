import { Hono, type Context } from 'hono';
import type { Env } from '../env.js';
import {
  ORG_UNIT_BATCH_INIT_SUBPATH,
  ORG_UNIT_BINDINGS_SUBPATH,
  ORG_UNIT_DELETE_MODES,
  ORG_UNIT_ERRORS,
  ORG_UNIT_SYNC_QUICK_COLLAB_SUBPATH,
  type OrgUnitBatchInitNodeInput,
  type OrgUnitTreeSnapshot,
} from '../../../shared/org-units.js';
import {
  OrgUnitValidationError,
  batchInitOrgUnits,
  createOrgUnit,
  deleteOrgUnit,
  updateOrgUnit,
  upsertOrgUnitBinding,
} from '../db/org-units-queries.js';
import type { Database } from '../db/client.js';
import { requireAuth } from '../security/authorization.js';
import { daemonScopeFailure, resolveDaemonCallerAuthority } from '../security/daemon-scope.js';
import {
  fanoutOrgUnitsSnapshot,
  resolveEffectiveOrgUnitTreeSnapshot,
} from '../ws/org-units-notify.js';
import { syncOrgUnitChildrenToParentQuickCollab } from '../services/org-unit-quick-collab-sync.js';
import {
  authorizeQuickCollabSession,
  broadcastQuickCollabAgentsUpdated,
} from './quick-collab.js';
import logger from '../util/logger.js';

async function resolveOrgUnitQuickCollabTarget(
  db: Database,
  userId: string,
  targetServerId: string,
  targetSessionKey: string,
  now: number,
): Promise<{ ok: true; sessionId: string | null } | { ok: false }> {
  const auth = await authorizeQuickCollabSession(db, userId, targetServerId, targetSessionKey, now);
  return auth.ok ? { ok: true, sessionId: auth.info.sessionId } : { ok: false };
}

async function syncParentQuickCollabBestEffort(
  db: Database,
  userId: string,
  snapshot: OrgUnitTreeSnapshot,
): Promise<void> {
  try {
    await syncOrgUnitChildrenToParentQuickCollab(db, {
      userId,
      snapshot,
      now: Date.now(),
      resolveTarget: resolveOrgUnitQuickCollabTarget,
      onHostUpdated: async (hostServerId, hostSessionKey) => {
        await broadcastQuickCollabAgentsUpdated(db, userId, hostServerId, hostSessionKey);
      },
    });
  } catch (err) {
    logger.warn({ err, userId }, 'org-units: failed to auto-link subordinate departments to quick collab');
  }
}

export const orgUnitsRoutes = new Hono<{
  Bindings: Env;
  Variables: { userId: string; role: string };
}>();

async function resolveOrgUnitsActorUserId(
  c: Context<{ Bindings: Env; Variables: { userId: string; role: string } }>,
): Promise<{ ok: true; userId: string } | { ok: false; response: Response }> {
  const serverId = c.req.query('serverId')?.trim() || undefined;
  const authority = await resolveDaemonCallerAuthority(c, {
    targetServerId: serverId,
    allowOwnerCrossServer: true,
  });
  if (!authority.ok) {
    return { ok: false, response: daemonScopeFailure(c, authority) };
  }
  // Org unit tree mutations are owner-level; reject participant-scoped daemon callers.
  if (authority.kind === 'participant_daemon') {
    return { ok: false, response: c.json({ error: ORG_UNIT_ERRORS.FORBIDDEN }, 403) };
  }
  return { ok: true, userId: authority.actorUserId };
}

function handleOrgUnitError(c: Context, err: unknown): Response {
  if (err instanceof OrgUnitValidationError) {
    return c.json(
      { error: err.code, ...(err.refId ? { refId: err.refId } : {}) },
      err.status as 400 | 403 | 404 | 409,
    );
  }
  throw err;
}

async function resolveWriteSnapshot(
  db: Database,
  userId: string,
  snapshot: OrgUnitTreeSnapshot,
  broadcast: boolean,
): Promise<OrgUnitTreeSnapshot> {
  const effective = await resolveEffectiveOrgUnitTreeSnapshot(db, userId, snapshot);
  if (broadcast) {
    try {
      fanoutOrgUnitsSnapshot(userId, effective);
    } catch {
      // Best-effort live push; PG NOTIFY and daemon connect sync catch up.
    }
  }
  return effective;
}

orgUnitsRoutes.use('*', requireAuth());

orgUnitsRoutes.get('/', async (c) => {
  const actor = await resolveOrgUnitsActorUserId(c);
  if (!actor.ok) return actor.response;
  const snapshot = await resolveEffectiveOrgUnitTreeSnapshot(c.env.DB, actor.userId);
  return c.json(snapshot);
});

orgUnitsRoutes.post('/', async (c) => {
  const actor = await resolveOrgUnitsActorUserId(c);
  if (!actor.ok) return actor.response;
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: ORG_UNIT_ERRORS.INVALID_REQUEST }, 400);
  }
  try {
    const result = await createOrgUnit(c.env.DB, {
      userId: actor.userId,
      parentId: body.parentId as string | null | undefined,
      kind: body.kind,
      name: body.name,
      icon: body.icon,
      sortOrder: body.sortOrder,
      headServerId: body.headServerId,
      headSessionKey: body.headSessionKey,
      identityContent: body.identityContent,
      ...(body.idempotencyKey !== undefined ? { idempotencyKey: body.idempotencyKey } : {}),
    });
    const effectiveSnapshot = await resolveWriteSnapshot(
      c.env.DB,
      actor.userId,
      result.snapshot,
      !result.idempotentReused,
    );
    if (!result.idempotentReused) {
      await syncParentQuickCollabBestEffort(c.env.DB, actor.userId, effectiveSnapshot);
    }
    return c.json({ ...result, snapshot: effectiveSnapshot }, result.idempotentReused ? 200 : 201);
  } catch (err) {
    return handleOrgUnitError(c, err);
  }
});

orgUnitsRoutes.put(ORG_UNIT_BINDINGS_SUBPATH, async (c) => {
  const actor = await resolveOrgUnitsActorUserId(c);
  if (!actor.ok) return actor.response;
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: ORG_UNIT_ERRORS.INVALID_REQUEST }, 400);
  }
  if (!Object.prototype.hasOwnProperty.call(body, 'unitId')) {
    return c.json({ error: ORG_UNIT_ERRORS.BINDING_INVALID }, 400);
  }
  if (body.unitId !== null && (typeof body.unitId !== 'string' || !body.unitId.trim())) {
    return c.json({ error: ORG_UNIT_ERRORS.BINDING_INVALID }, 400);
  }
  try {
    const result = await upsertOrgUnitBinding(c.env.DB, {
      userId: actor.userId,
      targetType: body.targetType,
      targetKey: body.targetKey,
      unitId: body.unitId,
    });
    const effectiveSnapshot = await resolveWriteSnapshot(c.env.DB, actor.userId, result.snapshot, true);
    await syncParentQuickCollabBestEffort(c.env.DB, actor.userId, effectiveSnapshot);
    return c.json({ ...result, snapshot: effectiveSnapshot });
  } catch (err) {
    return handleOrgUnitError(c, err);
  }
});

orgUnitsRoutes.post(ORG_UNIT_BATCH_INIT_SUBPATH, async (c) => {
  const actor = await resolveOrgUnitsActorUserId(c);
  if (!actor.ok) return actor.response;
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object' || !Array.isArray(body.nodes)) {
    return c.json({ error: ORG_UNIT_ERRORS.INVALID_REQUEST }, 400);
  }
  try {
    const result = await batchInitOrgUnits(c.env.DB, {
      userId: actor.userId,
      nodes: body.nodes as OrgUnitBatchInitNodeInput[],
    });
    const effectiveSnapshot = await resolveWriteSnapshot(c.env.DB, actor.userId, result.snapshot, true);
    await syncParentQuickCollabBestEffort(c.env.DB, actor.userId, effectiveSnapshot);
    return c.json({ ...result, snapshot: effectiveSnapshot }, 201);
  } catch (err) {
    return handleOrgUnitError(c, err);
  }
});

orgUnitsRoutes.post(ORG_UNIT_SYNC_QUICK_COLLAB_SUBPATH, async (c) => {
  const actor = await resolveOrgUnitsActorUserId(c);
  if (!actor.ok) return actor.response;
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown> | null;
  const hostServerId = typeof body?.hostServerId === 'string' && body.hostServerId.trim()
    ? body.hostServerId.trim()
    : undefined;
  const hostSessionKey = typeof body?.hostSessionKey === 'string' && body.hostSessionKey.trim()
    ? body.hostSessionKey.trim()
    : undefined;
  const result = await syncOrgUnitChildrenToParentQuickCollab(c.env.DB, {
    userId: actor.userId,
    ...(hostServerId ? { hostServerId } : {}),
    ...(hostSessionKey ? { hostSessionKey } : {}),
    now: Date.now(),
    resolveTarget: resolveOrgUnitQuickCollabTarget,
    onHostUpdated: async (srvId, sessKey) => {
      await broadcastQuickCollabAgentsUpdated(c.env.DB, actor.userId, srvId, sessKey);
    },
  });
  return c.json({ ok: true, ...result });
});

orgUnitsRoutes.patch('/:id', async (c) => {
  const actor = await resolveOrgUnitsActorUserId(c);
  if (!actor.ok) return actor.response;
  const unitId = c.req.param('id')?.trim();
  if (!unitId) return c.json({ error: ORG_UNIT_ERRORS.NOT_FOUND }, 404);
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: ORG_UNIT_ERRORS.INVALID_REQUEST }, 400);
  }
  try {
    const result = await updateOrgUnit(c.env.DB, {
      userId: actor.userId,
      unitId,
      ...(Object.prototype.hasOwnProperty.call(body, 'parentId') ? { parentId: body.parentId as string | null } : {}),
      ...(Object.prototype.hasOwnProperty.call(body, 'kind') ? { kind: body.kind } : {}),
      ...(Object.prototype.hasOwnProperty.call(body, 'name') ? { name: body.name } : {}),
      ...(Object.prototype.hasOwnProperty.call(body, 'icon') ? { icon: body.icon } : {}),
      ...(Object.prototype.hasOwnProperty.call(body, 'sortOrder') ? { sortOrder: body.sortOrder } : {}),
      ...(Object.prototype.hasOwnProperty.call(body, 'headServerId') ? { headServerId: body.headServerId } : {}),
      ...(Object.prototype.hasOwnProperty.call(body, 'headSessionKey') ? { headSessionKey: body.headSessionKey } : {}),
      ...(Object.prototype.hasOwnProperty.call(body, 'identityContent') ? { identityContent: body.identityContent } : {}),
    });
    const effectiveSnapshot = await resolveWriteSnapshot(c.env.DB, actor.userId, result.snapshot, true);
    await syncParentQuickCollabBestEffort(c.env.DB, actor.userId, effectiveSnapshot);
    return c.json({ ...result, snapshot: effectiveSnapshot });
  } catch (err) {
    return handleOrgUnitError(c, err);
  }
});

orgUnitsRoutes.delete('/:id', async (c) => {
  const actor = await resolveOrgUnitsActorUserId(c);
  if (!actor.ok) return actor.response;
  const unitId = c.req.param('id')?.trim();
  if (!unitId) return c.json({ error: ORG_UNIT_ERRORS.NOT_FOUND }, 404);
  const modeParam = c.req.query('mode')?.trim() || ORG_UNIT_DELETE_MODES.REPARENT;
  try {
    const result = await deleteOrgUnit(c.env.DB, {
      userId: actor.userId,
      unitId,
      mode: modeParam,
    });
    const effectiveSnapshot = await resolveWriteSnapshot(c.env.DB, actor.userId, result.snapshot, true);
    await syncParentQuickCollabBestEffort(c.env.DB, actor.userId, effectiveSnapshot);
    return c.json({ ...result, snapshot: effectiveSnapshot });
  } catch (err) {
    return handleOrgUnitError(c, err);
  }
});
