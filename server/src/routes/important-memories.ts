import { Hono, type Context } from 'hono';
import type { Env } from '../env.js';
import type { Database } from '../db/client.js';
import type { ImportantMemoryNotifyPayload } from '../../../shared/important-memory.js';
import {
  ImportantMemoryValidationError,
  deleteImportantMemory,
  importLegacyObservations,
  listImportantMemories,
  restoreImportantMemory,
  saveImportantMemory,
  updateImportantMemory,
  type LegacyObservationImportItem,
} from '../db/important-memories.js';
import { requireAuth } from '../security/authorization.js';
import { daemonScopeFailure, resolveDaemonCallerAuthority } from '../security/daemon-scope.js';
import {
  broadcastImportantMemoryLocal,
  emitImportantMemoryNotify,
} from '../ws/important-memories-notify.js';

export const importantMemoriesRoutes = new Hono<{
  Bindings: Env;
  Variables: { userId: string; role: string };
}>();

async function resolveAuthority(
  c: Context<{ Bindings: Env; Variables: { userId: string; role: string } }>,
): Promise<{
  ok: true;
  userId: string;
  actorUserId: string;
  isParticipant: boolean;
} | { ok: false; response: Response }> {
  const serverId = c.req.query('serverId')?.trim() || undefined;
  const authority = await resolveDaemonCallerAuthority(c, {
    targetServerId: serverId,
    allowOwnerCrossServer: true,
  });
  if (!authority.ok) {
    return { ok: false, response: daemonScopeFailure(c, authority) };
  }
  const isParticipant = authority.kind === 'participant_daemon';
  return {
    ok: true,
    userId: authority.userId,
    actorUserId: authority.actorUserId,
    isParticipant,
  };
}

function handleError(c: Context, err: unknown): Response {
  if (err instanceof ImportantMemoryValidationError) {
    return c.json({ error: err.code, message: err.message }, err.status as 400 | 403 | 404 | 409);
  }
  throw err;
}

async function notifyInvalidation(
  db: Database,
  payload: Omit<ImportantMemoryNotifyPayload, 'originPodId'>,
): Promise<void> {
  try {
    broadcastImportantMemoryLocal(payload.userId, payload);
  } catch {
    // Best-effort browser invalidation; durable write already committed.
  }
  try {
    await emitImportantMemoryNotify(db, payload);
  } catch {
    // Best-effort cross-pod notify.
  }
}

importantMemoriesRoutes.use('*', requireAuth());

importantMemoriesRoutes.get('/', async (c) => {
  const auth = await resolveAuthority(c);
  if (!auth.ok) return auth.response;
  const rawOrgUnitIds = c.req.query('orgUnitIds')?.trim() ?? '';
  const orgUnitIds = rawOrgUnitIds
    ? rawOrgUnitIds.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const rawLimit = c.req.query('limit');
  const limit = rawLimit ? Number(rawLimit) : undefined;
  const rawOffset = c.req.query('offset');
  const offset = rawOffset ? Number(rawOffset) : undefined;
  const sharedSession = auth.isParticipant
    || c.req.query('sharedSession') === '1'
    || c.req.query('sharedSession') === 'true';
  try {
    const result = await listImportantMemories(c.env.DB, {
      userId: auth.userId,
      actorUserId: auth.actorUserId,
      scopeType: c.req.query('scopeType')?.trim() || undefined,
      scopeId: c.req.query('scopeId')?.trim() || undefined,
      includeInherited: c.req.query('includeInherited') === '1' || c.req.query('includeInherited') === 'true',
      orgUnitIds,
      projectKey: c.req.query('projectKey')?.trim() || undefined,
      status: c.req.query('status')?.trim() || undefined,
      tier: c.req.query('tier')?.trim() || undefined,
      category: c.req.query('category')?.trim() || undefined,
      q: c.req.query('q')?.trim() || undefined,
      sharedSession,
      ...(limit && Number.isFinite(limit) ? { limit } : {}),
      ...(offset !== undefined && Number.isFinite(offset) ? { offset } : {}),
    });
    return c.json(result);
  } catch (err) {
    return handleError(c, err);
  }
});

importantMemoriesRoutes.post('/', async (c) => {
  const auth = await resolveAuthority(c);
  if (!auth.ok) return auth.response;
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: 'important_memory_invalid_request', message: 'JSON object body required' }, 400);
  }
  const sharedSession = auth.isParticipant || body.sharedSession === true;
  try {
    const result = await saveImportantMemory(c.env.DB, {
      userId: auth.userId,
      actorUserId: auth.actorUserId,
      scopeType: body.scopeType,
      scopeId: body.scopeId,
      title: body.title,
      content: body.content,
      category: body.category,
      topicKey: body.topicKey,
      tier: body.tier,
      locked: body.locked,
      authority: body.authority,
      expiresAt: body.expiresAt,
      sourceDocId: body.sourceDocId,
      sourceDocVersion: body.sourceDocVersion,
      sourceDocSha256: body.sourceDocSha256,
      replacesIds: body.replacesIds,
      replacesLegacySourceIds: body.replacesLegacySourceIds,
      conflictGroupId: body.conflictGroupId,
      legacySourceId: body.legacySourceId,
      sharedSession,
    });
    for (const scope of result.affectedScopes) {
      await notifyInvalidation(c.env.DB, {
        userId: auth.userId,
        scopeType: scope.scopeType,
        scopeId: scope.scopeId,
        revision: scope.revision,
        action: 'save',
      });
    }
    return c.json(result, 201);
  } catch (err) {
    return handleError(c, err);
  }
});

importantMemoriesRoutes.patch('/:id', async (c) => {
  const auth = await resolveAuthority(c);
  if (!auth.ok) return auth.response;
  const id = c.req.param('id')?.trim();
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!id || !body || typeof body !== 'object') {
    return c.json({ error: 'important_memory_invalid_request', message: 'Valid id and JSON body required' }, 400);
  }
  const sharedSession = auth.isParticipant || body.sharedSession === true;
  try {
    const result = await updateImportantMemory(c.env.DB, {
      userId: auth.userId,
      actorUserId: auth.actorUserId,
      id,
      ...(body.title !== undefined ? { title: body.title } : {}),
      ...(body.content !== undefined ? { content: body.content } : {}),
      ...(body.category !== undefined ? { category: body.category } : {}),
      ...(body.topicKey !== undefined ? { topicKey: body.topicKey } : {}),
      ...(body.tier !== undefined ? { tier: body.tier } : {}),
      ...(body.locked !== undefined ? { locked: body.locked } : {}),
      ...(body.authority !== undefined ? { authority: body.authority } : {}),
      ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt } : {}),
      ...(body.scopeType !== undefined ? { scopeType: body.scopeType } : {}),
      ...(body.scopeId !== undefined ? { scopeId: body.scopeId } : {}),
      ...(body.sourceDocId !== undefined ? { sourceDocId: body.sourceDocId } : {}),
      ...(body.sourceDocVersion !== undefined ? { sourceDocVersion: body.sourceDocVersion } : {}),
      ...(body.sourceDocSha256 !== undefined ? { sourceDocSha256: body.sourceDocSha256 } : {}),
      sharedSession,
    });
    for (const scope of result.affectedScopes) {
      await notifyInvalidation(c.env.DB, {
        userId: auth.userId,
        scopeType: scope.scopeType,
        scopeId: scope.scopeId,
        revision: scope.revision,
        action: 'update',
      });
    }
    return c.json(result);
  } catch (err) {
    return handleError(c, err);
  }
});

importantMemoriesRoutes.delete('/:id', async (c) => {
  const auth = await resolveAuthority(c);
  if (!auth.ok) return auth.response;
  const id = c.req.param('id')?.trim();
  if (!id) {
    return c.json({ error: 'important_memory_invalid_request', message: 'Valid id required' }, 400);
  }
  const permanent = c.req.query('permanent') === '1' || c.req.query('permanent') === 'true';
  const sharedSession = auth.isParticipant || c.req.query('sharedSession') === '1' || c.req.query('sharedSession') === 'true';
  try {
    const result = await deleteImportantMemory(c.env.DB, {
      userId: auth.userId,
      id,
      permanent,
      sharedSession,
    });
    for (const scope of result.affectedScopes) {
      await notifyInvalidation(c.env.DB, {
        userId: auth.userId,
        scopeType: scope.scopeType,
        scopeId: scope.scopeId,
        revision: scope.revision,
        action: 'delete',
      });
    }
    return c.json(result);
  } catch (err) {
    return handleError(c, err);
  }
});

importantMemoriesRoutes.post('/:id/restore', async (c) => {
  const auth = await resolveAuthority(c);
  if (!auth.ok) return auth.response;
  const id = c.req.param('id')?.trim();
  if (!id) {
    return c.json({ error: 'important_memory_invalid_request', message: 'Valid id required' }, 400);
  }
  const sharedSession = auth.isParticipant || c.req.query('sharedSession') === '1' || c.req.query('sharedSession') === 'true';
  try {
    const result = await restoreImportantMemory(c.env.DB, {
      userId: auth.userId,
      actorUserId: auth.actorUserId,
      id,
      sharedSession,
    });
    for (const scope of result.affectedScopes) {
      await notifyInvalidation(c.env.DB, {
        userId: auth.userId,
        scopeType: scope.scopeType,
        scopeId: scope.scopeId,
        revision: scope.revision,
        action: 'restore',
      });
    }
    return c.json(result);
  } catch (err) {
    return handleError(c, err);
  }
});

importantMemoriesRoutes.post('/import-legacy', async (c) => {
  const auth = await resolveAuthority(c);
  if (!auth.ok) return auth.response;
  if (auth.isParticipant) {
    return c.json({ error: 'important_memory_forbidden', message: 'Legacy import requires owner authority' }, 403);
  }
  const body = await c.req.json().catch(() => null) as { items?: unknown } | null;
  if (!body || !Array.isArray(body.items)) {
    return c.json({ error: 'important_memory_invalid_request', message: 'items array required' }, 400);
  }
  try {
    const result = await importLegacyObservations(c.env.DB, {
      userId: auth.userId,
      items: body.items as LegacyObservationImportItem[],
    });
    if (result.imported > 0) {
      for (const proj of result.affectedScopes) {
        await notifyInvalidation(c.env.DB, {
          userId: auth.userId,
          scopeType: 'project',
          scopeId: proj,
          action: 'import',
        });
      }
    }
    return c.json(result);
  } catch (err) {
    return handleError(c, err);
  }
});
