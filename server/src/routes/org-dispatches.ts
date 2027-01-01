import { Hono, type Context } from 'hono';
import type { Env } from '../env.js';
import type { Database } from '../db/client.js';
import type { OrgDispatchRecord } from '../../../shared/org-dispatches.js';
import {
  OrgDispatchValidationError,
  createOrReuseOrgDispatch,
  listOrgDispatches,
  markOrgDispatchDeliveredWithMeta,
  updateOrgDispatchOutcomeWithMeta,
} from '../db/org-dispatches-queries.js';
import { requireAuth } from '../security/authorization.js';
import { daemonScopeFailure, resolveDaemonCallerAuthority } from '../security/daemon-scope.js';
import {
  broadcastOrgDispatchLocal,
  emitOrgDispatchNotify,
} from '../ws/org-dispatches-notify.js';

export const orgDispatchesRoutes = new Hono<{
  Bindings: Env;
  Variables: { userId: string; role: string };
}>();

async function resolveOwnerActorUserId(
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
  if (authority.kind === 'participant_daemon') {
    return { ok: false, response: c.json({ error: 'org_dispatch_forbidden' }, 403) };
  }
  return { ok: true, userId: authority.actorUserId };
}

function handleError(c: Context, err: unknown): Response {
  if (err instanceof OrgDispatchValidationError) {
    return c.json({ error: err.code, message: err.message }, err.status as 400 | 403 | 404 | 409);
  }
  throw err;
}

async function broadcastOrgDispatchUpdate(
  db: Database,
  userId: string,
  dispatch: OrgDispatchRecord,
): Promise<void> {
  try {
    broadcastOrgDispatchLocal(userId, dispatch);
  } catch {
    // Best-effort browser refresh; durable state is already persisted.
  }
  try {
    await emitOrgDispatchNotify(db, {
      userId,
      dispatchId: dispatch.dispatchId,
      targetUnitId: dispatch.targetUnitId,
    });
  } catch {
    // Best-effort cross-pod notify; durable state is already persisted.
  }
}

orgDispatchesRoutes.use('*', requireAuth());

orgDispatchesRoutes.get('/', async (c) => {
  const actor = await resolveOwnerActorUserId(c);
  if (!actor.ok) return actor.response;
  try {
    const dispatches = await listOrgDispatches(c.env.DB, {
      userId: actor.userId,
      status: c.req.query('status'),
      targetUnitId: c.req.query('targetUnitId'),
      fromUnitId: c.req.query('fromUnitId'),
      dispatchId: c.req.query('dispatchId'),
      limit: c.req.query('limit'),
    });
    return c.json({ dispatches });
  } catch (err) {
    return handleError(c, err);
  }
});

orgDispatchesRoutes.post('/', async (c) => {
  const actor = await resolveOwnerActorUserId(c);
  if (!actor.ok) return actor.response;
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: 'org_dispatch_invalid_request', message: 'JSON object body required' }, 400);
  }
  try {
    const result = await createOrReuseOrgDispatch(c.env.DB, {
      userId: actor.userId,
      dispatchId: body.dispatchId,
      targetUnitId: body.targetUnitId,
      fromUnitId: body.fromUnitId,
      fromServerId: body.fromServerId,
      fromSessionKey: body.fromSessionKey,
      targetServerId: body.targetServerId,
      targetSessionKey: body.targetSessionKey,
      title: body.title,
      summary: body.summary,
      taskId: body.taskId,
    });
    if (!result.reused) {
      await broadcastOrgDispatchUpdate(c.env.DB, actor.userId, result.dispatch);
    }
    return c.json(result, result.reused ? 200 : 201);
  } catch (err) {
    return handleError(c, err);
  }
});

orgDispatchesRoutes.post('/:dispatchId/delivered', async (c) => {
  const actor = await resolveOwnerActorUserId(c);
  if (!actor.ok) return actor.response;
  const dispatchId = c.req.param('dispatchId')?.trim();
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  try {
    const { dispatch, changed } = await markOrgDispatchDeliveredWithMeta(c.env.DB, {
      userId: actor.userId,
      dispatchId,
      targetUnitId: body?.targetUnitId,
      targetServerId: body?.targetServerId,
      targetSessionKey: body?.targetSessionKey,
    });
    if (changed) {
      await broadcastOrgDispatchUpdate(c.env.DB, actor.userId, dispatch);
    }
    return c.json({ dispatch });
  } catch (err) {
    return handleError(c, err);
  }
});

orgDispatchesRoutes.patch('/:dispatchId', async (c) => {
  const actor = await resolveOwnerActorUserId(c);
  if (!actor.ok) return actor.response;
  const dispatchId = c.req.param('dispatchId')?.trim();
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: 'org_dispatch_invalid_request', message: 'JSON object body required' }, 400);
  }
  try {
    const { dispatch, changed } = await updateOrgDispatchOutcomeWithMeta(c.env.DB, {
      userId: actor.userId,
      dispatchId,
      targetUnitId: body.targetUnitId,
      status: body.status,
      resultSummary: body.resultSummary,
      taskId: body.taskId,
      needsDecision: body.needsDecision,
    });
    if (changed) {
      await broadcastOrgDispatchUpdate(c.env.DB, actor.userId, dispatch);
    }
    return c.json({ dispatch, changed });
  } catch (err) {
    return handleError(c, err);
  }
});
