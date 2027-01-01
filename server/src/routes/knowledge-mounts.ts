/**
 * HTTP routes for 3-layer Knowledge Base / Cloud Docs mounts (`/api/knowledge-mounts`).
 */

import { Hono, type Context } from 'hono';
import type { Env } from '../env.js';
import type { Database } from '../db/client.js';
import {
  CLOUD_DOCS_HISTORY_ISOLATED_HEADER,
  CLOUD_DOCS_SESSION_NAME_HEADER,
} from '../../../shared/cloud-docs.js';
import {
  CLOUD_DOC_SEARCH_DEFAULT_LIMIT,
  CLOUD_DOC_SEARCH_MAX_CHUNKS_PER_DOC,
  CLOUD_DOC_SEARCH_MAX_LIMIT,
  CLOUD_DOC_SEARCH_MODE_VALUES,
  CLOUD_DOC_SEARCH_MODES,
  type CloudDocSearchMode,
} from '../../../shared/cloud-doc-search.js';
import {
  KNOWLEDGE_MOUNT_L0_MAX_TOKENS,
  KNOWLEDGE_MOUNT_SCOPE_TYPES,
  isKnowledgeMountScopeType,
  normalizeKnowledgeMountScopeId,
  type KnowledgeMountNotifyPayload,
  type KnowledgeMountScopeType,
} from '../../../shared/knowledge-mounts.js';
import {
  KnowledgeMountValidationError,
  deleteKnowledgeMountById,
  migrateLegacyPinToScope,
  moveKnowledgeMountToScope,
  setKnowledgeScopeInheritUserMounts,
  upsertKnowledgeMount,
} from '../db/knowledge-mounts.js';
import {
  buildKnowledgeMountOverview,
  resolveScopedKnowledgeL0,
  searchScopedKnowledge,
} from '../cloud-docs/scoped-knowledge-resolver.js';
import type { CloudDocSharedSessionAudience } from '../cloud-docs/vector-index.js';
import { buildFolderOutlineReadOnly } from '../cloud-docs/wiki-index.js';
import { listSharedSessionAudienceUserIds } from '../security/server-share-boundary.js';
import { requireAuth } from '../security/authorization.js';
import { daemonScopeFailure, resolveDaemonCallerAuthority } from '../security/daemon-scope.js';
import { globalTaskHub } from '../services/global-task-hub.js';
import {
  broadcastKnowledgeMountLocal,
  emitKnowledgeMountNotify,
} from '../ws/knowledge-mounts-notify.js';

export const knowledgeMountsRoutes = new Hono<{
  Bindings: Env;
  Variables: { userId: string; role: string };
}>();

interface ResolvedCaller {
  ownerUserId: string;
  actorUserId: string;
  serverId?: string;
  isParticipant: boolean;
}

async function resolveCaller(
  c: Context<{ Bindings: Env; Variables: { userId: string; role: string } }>,
): Promise<{ ok: true; caller: ResolvedCaller } | { ok: false; response: Response }> {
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
    caller: {
      ownerUserId: authority.userId,
      actorUserId: authority.actorUserId,
      ...(serverId ? { serverId } : {}),
      isParticipant,
    },
  };
}

async function resolveSharedAudienceForRequest(
  db: Database,
  caller: ResolvedCaller,
  headers: Headers,
  sessionNameOverride?: string,
  explicitSharedFlag?: boolean,
): Promise<{ ok: true; sharedMode: boolean; audience?: CloudDocSharedSessionAudience } | { ok: false }> {
  const sessionName = sessionNameOverride?.trim()
    || headers.get(CLOUD_DOCS_SESSION_NAME_HEADER)?.trim()
    || undefined;
  const historyIsolated = headers.get(CLOUD_DOCS_HISTORY_ISOLATED_HEADER) === '1';

  if (caller.isParticipant) {
    // Participant daemons always enforce multi-user intersection fail-closed.
    if (!caller.serverId) return { ok: false };
    try {
      const res = await listSharedSessionAudienceUserIds(db, caller.serverId, sessionName);
      if (!res.ownerUserId) return { ok: false };
      const uniq = new Set(
        [res.ownerUserId, caller.actorUserId, ...res.collaboratorUserIds]
          .map((s) => s.trim())
          .filter(Boolean),
      );
      if (uniq.size <= 1) return { ok: false };
      return {
        ok: true,
        sharedMode: true,
        audience: {
          ownerUserId: res.ownerUserId,
          actingUserId: caller.actorUserId,
          collaboratorUserIds: res.collaboratorUserIds,
        },
      };
    } catch {
      return { ok: false };
    }
  }

  if (caller.serverId && !historyIsolated) {
    try {
      const res = await listSharedSessionAudienceUserIds(db, caller.serverId, sessionName);
      if (!res.ownerUserId) return { ok: false };
      const sharedMode = res.collaboratorUserIds.length > 0 || Boolean(explicitSharedFlag);
      if (sharedMode) {
        const uniq = new Set(
          [res.ownerUserId, caller.actorUserId, ...res.collaboratorUserIds]
            .map((s) => s.trim())
            .filter(Boolean),
        );
        // Incomplete audience on an explicitly shared session must fail closed rather than downgrade to private.
        if (uniq.size <= 1) return { ok: false };
        return {
          ok: true,
          sharedMode: true,
          audience: {
            ownerUserId: res.ownerUserId,
            actingUserId: caller.actorUserId,
            collaboratorUserIds: res.collaboratorUserIds,
          },
        };
      }
      return { ok: true, sharedMode: false };
    } catch {
      return { ok: false };
    }
  }

  if (explicitSharedFlag) {
    // Explicit sharedSession=true without a server-verified collaborator list fails closed.
    return { ok: false };
  }
  return { ok: true, sharedMode: false };
}

function handleError(c: Context, err: unknown): Response {
  if (err instanceof KnowledgeMountValidationError) {
    return c.json({ error: err.code, message: err.message }, err.status as 400 | 403 | 404 | 409 | 500);
  }
  throw err;
}

async function notifyMountChange(
  db: Database,
  payload: Omit<KnowledgeMountNotifyPayload, 'originPodId'>,
): Promise<void> {
  try {
    broadcastKnowledgeMountLocal(payload.userId, payload);
  } catch {
    // Best-effort browser + daemon push.
  }
  try {
    await emitKnowledgeMountNotify(db, payload);
  } catch {
    // Best-effort cross-pod notify.
  }
  try {
    await globalTaskHub.notifyCloudSkillDocsInvalidated(db, [payload.userId]);
  } catch {
    // Best-effort cache invalidation.
  }
}

function parseCsvIds(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

knowledgeMountsRoutes.use('*', requireAuth());

knowledgeMountsRoutes.get('/', async (c) => {
  const auth = await resolveCaller(c);
  if (!auth.ok) return auth.response;

  const rawScopeType = c.req.query('scopeType')?.trim();
  const scopeType: KnowledgeMountScopeType = isKnowledgeMountScopeType(rawScopeType)
    ? rawScopeType
    : auth.caller.isParticipant
      ? KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT
      : KNOWLEDGE_MOUNT_SCOPE_TYPES.USER;
  const scopeId = normalizeKnowledgeMountScopeId(scopeType, c.req.query('scopeId') ?? '');
  const orgUnitIds = parseCsvIds(c.req.query('orgUnitIds'));
  const projectKey = c.req.query('projectKey')?.trim() || (scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT ? scopeId : null);
  const explicitShared = c.req.query('sharedSession') === '1' || c.req.query('sharedSession') === 'true';

  const audienceRes = await resolveSharedAudienceForRequest(
    c.env.DB,
    auth.caller,
    c.req.raw.headers,
    c.req.query('sessionName'),
    explicitShared,
  );
  if (!audienceRes.ok) {
    return c.json({
      scopeType,
      scopeId,
      inheritUserMounts: false,
      explicitInheritPrefAtCurrentScope: false,
      ownMounts: [],
      inheritedMounts: [],
      legacyPins: [],
      effectiveL0: {
        entries: [],
        effectiveDocIds: [],
        effectiveDocCount: 0,
        foldedFolderCount: 0,
        inheritUserMounts: false,
        explicitInheritPrefAtCurrentScope: false,
        visibility: 'shared_common',
        audienceDigest: 'fail_closed',
        fingerprint: 'fail_closed',
        renderedBlock: '',
        estimatedTokens: 0,
      },
      visibility: 'shared_common',
      audienceDigest: 'fail_closed',
    });
  }

  try {
    const effectiveScopeType = (auth.caller.isParticipant || audienceRes.sharedMode) && scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.USER
      ? KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT
      : scopeType;
    const effectiveScopeId = effectiveScopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT && scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.USER
      ? (projectKey ?? '')
      : scopeId;
    const overview = await buildKnowledgeMountOverview(c.env.DB, {
      ownerUserId: auth.caller.ownerUserId,
      actorUserId: auth.caller.actorUserId,
      scopeType: effectiveScopeType,
      scopeId: effectiveScopeId,
      orgUnitAncestorIds: orgUnitIds,
      projectKey,
      sharedAudience: audienceRes.audience,
      sharedMode: audienceRes.sharedMode,
    });
    return c.json(overview);
  } catch (err) {
    return handleError(c, err);
  }
});

knowledgeMountsRoutes.get('/resolve-l0', async (c) => {
  const auth = await resolveCaller(c);
  if (!auth.ok) return auth.response;

  const orgUnitIds = parseCsvIds(c.req.query('orgUnitIds'));
  const projectKey = c.req.query('projectKey')?.trim() || null;
  const maxTokensRaw = c.req.query('maxTokens');
  const maxTokens = maxTokensRaw ? Math.max(0, Math.min(Number(maxTokensRaw) || KNOWLEDGE_MOUNT_L0_MAX_TOKENS, 8_000)) : undefined;
  const explicitShared = c.req.query('sharedSession') === '1' || c.req.query('sharedSession') === 'true';

  const audienceRes = await resolveSharedAudienceForRequest(
    c.env.DB,
    auth.caller,
    c.req.raw.headers,
    c.req.query('sessionName'),
    explicitShared,
  );
  if (!audienceRes.ok) {
    return c.json({
      entries: [],
      effectiveDocIds: [],
      effectiveDocCount: 0,
      foldedFolderCount: 0,
      inheritUserMounts: false,
      visibility: 'shared_common',
      audienceDigest: 'fail_closed',
      fingerprint: 'fail_closed',
      renderedBlock: '',
      estimatedTokens: 0,
    });
  }

  try {
    const resolved = await resolveScopedKnowledgeL0(c.env.DB, {
      ownerUserId: auth.caller.ownerUserId,
      actorUserId: auth.caller.actorUserId,
      sharedAudience: audienceRes.audience,
      sharedMode: audienceRes.sharedMode,
      orgUnitAncestorIds: orgUnitIds,
      projectKey,
      maxTokens,
    });
    return c.json(resolved);
  } catch (err) {
    return handleError(c, err);
  }
});

knowledgeMountsRoutes.post('/', async (c) => {
  const auth = await resolveCaller(c);
  if (!auth.ok) return auth.response;
  if (auth.caller.isParticipant) {
    return c.json({ error: 'knowledge_mount_forbidden', message: 'Owner authority required to modify mounts' }, 403);
  }
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: 'invalid_json', message: 'JSON object body required' }, 400);
  }
  try {
    const mount = await upsertKnowledgeMount(c.env.DB, {
      userId: auth.caller.ownerUserId,
      scopeType: body.scopeType,
      scopeId: body.scopeId,
      targetType: body.targetType,
      targetId: body.targetId,
      mountMode: body.mountMode,
      note: body.note,
    });
    await notifyMountChange(c.env.DB, {
      userId: auth.caller.ownerUserId,
      scopeType: mount.scopeType,
      scopeId: mount.scopeId,
      action: 'mount',
    });
    return c.json({ mount }, 201);
  } catch (err) {
    return handleError(c, err);
  }
});

knowledgeMountsRoutes.delete('/:id', async (c) => {
  const auth = await resolveCaller(c);
  if (!auth.ok) return auth.response;
  if (auth.caller.isParticipant) {
    return c.json({ error: 'knowledge_mount_forbidden', message: 'Owner authority required to remove mounts' }, 403);
  }
  const id = c.req.param('id')?.trim();
  if (!id) return c.json({ error: 'invalid_id', message: 'Mount ID required' }, 400);
  try {
    const deleted = await deleteKnowledgeMountById(c.env.DB, auth.caller.ownerUserId, id);
    if (!deleted) return c.json({ error: 'knowledge_mount_not_found', message: 'Mount not found' }, 404);
    await notifyMountChange(c.env.DB, {
      userId: auth.caller.ownerUserId,
      scopeType: deleted.scopeType,
      scopeId: deleted.scopeId,
      action: 'unmount',
    });
    return c.json({ ok: true, deleted });
  } catch (err) {
    return handleError(c, err);
  }
});

knowledgeMountsRoutes.put('/prefs', async (c) => {
  const auth = await resolveCaller(c);
  if (!auth.ok) return auth.response;
  if (auth.caller.isParticipant) {
    return c.json({ error: 'knowledge_mount_forbidden', message: 'Owner authority required to update preferences' }, 403);
  }
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: 'invalid_json', message: 'JSON object body required' }, 400);
  }
  try {
    const pref = await setKnowledgeScopeInheritUserMounts(c.env.DB, {
      userId: auth.caller.ownerUserId,
      scopeType: body.scopeType,
      scopeId: body.scopeId,
      inheritUserMounts: body.inheritUserMounts,
    });
    await notifyMountChange(c.env.DB, {
      userId: auth.caller.ownerUserId,
      scopeType: pref.scopeType,
      scopeId: pref.scopeId,
      action: 'prefs',
    });
    return c.json({ pref });
  } catch (err) {
    return handleError(c, err);
  }
});

knowledgeMountsRoutes.post('/move', async (c) => {
  const auth = await resolveCaller(c);
  if (!auth.ok) return auth.response;
  if (auth.caller.isParticipant) {
    return c.json({ error: 'knowledge_mount_forbidden', message: 'Owner authority required to move mounts' }, 403);
  }
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: 'invalid_json', message: 'JSON object body required' }, 400);
  }
  try {
    const result = await moveKnowledgeMountToScope(c.env.DB, {
      userId: auth.caller.ownerUserId,
      mountId: body.mountId,
      targetType: body.targetType,
      targetId: body.targetId,
      targetScopeType: body.targetScopeType,
      targetScopeId: body.targetScopeId,
      note: body.note,
    });
    if (result.previousScope) {
      await notifyMountChange(c.env.DB, {
        userId: auth.caller.ownerUserId,
        scopeType: result.previousScope.scopeType,
        scopeId: result.previousScope.scopeId,
        action: 'move',
      });
    }
    await notifyMountChange(c.env.DB, {
      userId: auth.caller.ownerUserId,
      scopeType: result.mount.scopeType,
      scopeId: result.mount.scopeId,
      action: 'move',
    });
    return c.json(result);
  } catch (err) {
    return handleError(c, err);
  }
});

knowledgeMountsRoutes.post('/migrate-legacy-pin', async (c) => {
  const auth = await resolveCaller(c);
  if (!auth.ok) return auth.response;
  if (auth.caller.isParticipant) {
    return c.json({ error: 'knowledge_mount_forbidden', message: 'Owner authority required to migrate pins' }, 403);
  }
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: 'invalid_json', message: 'JSON object body required' }, 400);
  }
  try {
    const result = await migrateLegacyPinToScope(c.env.DB, {
      userId: auth.caller.ownerUserId,
      targetType: body.targetType,
      targetId: body.targetId,
      targetScopeType: body.targetScopeType,
      targetScopeId: body.targetScopeId,
      note: body.note,
    });
    await notifyMountChange(c.env.DB, {
      userId: auth.caller.ownerUserId,
      scopeType: result.mount.scopeType,
      scopeId: result.mount.scopeId,
      action: 'migrate',
    });
    return c.json(result);
  } catch (err) {
    return handleError(c, err);
  }
});

knowledgeMountsRoutes.get('/folder-outline/:folderId', async (c) => {
  const auth = await resolveCaller(c);
  if (!auth.ok) return auth.response;
  const folderId = c.req.param('folderId')?.trim();
  if (!folderId) return c.json({ error: 'folder_id_required' }, 400);

  const orgUnitIds = parseCsvIds(c.req.query('orgUnitIds'));
  const projectKey = c.req.query('projectKey')?.trim() || null;
  const explicitShared = c.req.query('sharedSession') === '1' || c.req.query('sharedSession') === 'true';
  const audienceRes = await resolveSharedAudienceForRequest(
    c.env.DB,
    auth.caller,
    c.req.raw.headers,
    c.req.query('sessionName'),
    explicitShared,
  );
  if (!audienceRes.ok) {
    return c.json({ error: 'shared_audience_unavailable', visibility: 'shared_common', audienceDigest: 'fail_closed' }, 403);
  }

  // Always intersect folder outlines with the effective mounted doc set (including global user scope).
  const l0 = await resolveScopedKnowledgeL0(c.env.DB, {
    ownerUserId: auth.caller.ownerUserId,
    actorUserId: auth.caller.actorUserId,
    sharedAudience: audienceRes.audience,
    sharedMode: audienceRes.sharedMode,
    orgUnitAncestorIds: orgUnitIds,
    projectKey,
  });
  if (l0.audienceDigest === 'fail_closed') {
    return c.json({ error: 'shared_audience_unavailable', visibility: 'shared_common', audienceDigest: 'fail_closed' }, 403);
  }
  const allowedDocIds: ReadonlySet<string> = new Set(l0.effectiveDocIds);

  const outline = await buildFolderOutlineReadOnly(c.env.DB, {
    userId: auth.caller.actorUserId,
    folderId,
    sharedAudience: audienceRes.audience,
    sharedMode: audienceRes.sharedMode,
    allowedDocIds,
  });
  if (!outline.ok) {
    return c.json({ error: outline.error }, outline.status);
  }
  return c.json(outline);
});

knowledgeMountsRoutes.post('/search', async (c) => {
  const auth = await resolveCaller(c);
  if (!auth.ok) return auth.response;
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: 'invalid_json', message: 'JSON object body required' }, 400);
  }
  const query = typeof body.query === 'string' ? body.query.trim() : '';
  if (!query) {
    return c.json({ error: 'query_required', message: 'query is required' }, 400);
  }
  const rawMode = typeof body.mode === 'string' ? body.mode.trim().toLowerCase() : undefined;
  const mode: CloudDocSearchMode = rawMode && (CLOUD_DOC_SEARCH_MODE_VALUES as readonly string[]).includes(rawMode)
    ? (rawMode as CloudDocSearchMode)
    : CLOUD_DOC_SEARCH_MODES.HYBRID;
  const limit = typeof body.limit === 'number' && Number.isFinite(body.limit)
    ? Math.max(1, Math.min(Math.trunc(body.limit), CLOUD_DOC_SEARCH_MAX_LIMIT))
    : CLOUD_DOC_SEARCH_DEFAULT_LIMIT;
  const maxChunksPerDoc = typeof body.maxChunksPerDoc === 'number' && Number.isFinite(body.maxChunksPerDoc)
    ? Math.max(1, Math.min(Math.trunc(body.maxChunksPerDoc), CLOUD_DOC_SEARCH_MAX_CHUNKS_PER_DOC))
    : undefined;
  const orgUnitIds = Array.isArray(body.orgUnitIds)
    ? body.orgUnitIds.filter((s): s is string => typeof s === 'string').map((s) => s.trim()).filter(Boolean)
    : [];
  const projectKey = typeof body.projectKey === 'string' ? body.projectKey.trim() || null : null;
  const sessionName = typeof body.sessionName === 'string' ? body.sessionName.trim() || undefined : undefined;
  const explicitShared = body.sharedSession === true;

  const audienceRes = await resolveSharedAudienceForRequest(
    c.env.DB,
    auth.caller,
    c.req.raw.headers,
    sessionName,
    explicitShared,
  );
  if (!audienceRes.ok) {
    return c.json({
      query,
      requestedMode: mode,
      effectiveMode: mode === CLOUD_DOC_SEARCH_MODES.LEXICAL ? 'lexical' : 'lexical_fallback',
      embeddingAvailable: false,
      visibility: 'shared_common',
      audienceDigest: 'fail_closed',
      totalAccessibleDocs: 0,
      hits: [],
      mountedDocCount: 0,
      inheritUserMounts: false,
    });
  }

  try {
    const res = await searchScopedKnowledge(c.env.DB, {
      ownerUserId: auth.caller.ownerUserId,
      actorUserId: auth.caller.actorUserId,
      sharedAudience: audienceRes.audience,
      sharedMode: audienceRes.sharedMode,
      orgUnitAncestorIds: orgUnitIds,
      projectKey,
      query,
      mode,
      limit,
      maxChunksPerDoc,
    });
    return c.json(res);
  } catch (err) {
    return handleError(c, err);
  }
});
