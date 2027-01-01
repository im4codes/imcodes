import { randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import type { Env } from '../env.js';
import type { Database } from '../db/client.js';
import type { ImportantMemoryNotifyPayload } from '../../../shared/important-memory.js';
import {
  IMPORTANT_MEMORY_COMPACTION_WS,
  applyLegacyPreferencesCleanupToIdentity,
  buildLegacyPreferencesCleanupPreview,
  type CompactionAction,
  type CompactionCommitRequest,
  type LegacyPreferenceCleanupItem,
  type ResolveConflictRequest,
} from '../../../shared/important-memory-compaction.js';
import { SESSION_IDENTITY_SCOPES } from '../../../shared/session-identity.js';
import { ImportantMemoryValidationError } from '../db/important-memories.js';
import {
  acquireCompactionLease,
  applyLegacyPreferencesCleanupAtomic,
  commitCompactionRun,
  getCompactionRunDetail,
  listCompactionRuns,
  listConflictGroups,
  releaseCompactionLease,
  resolveConflictGroup,
  revertCompactionRun,
} from '../db/important-memory-compaction.js';
import { getSessionIdentityProfile } from '../db/session-identity-queries.js';
import { requireAuth } from '../security/authorization.js';
import { daemonScopeFailure, resolveDaemonCallerAuthority } from '../security/daemon-scope.js';
import { WsBridge } from '../ws/bridge.js';
import {
  broadcastImportantMemoryLocal,
  emitImportantMemoryNotify,
} from '../ws/important-memories-notify.js';

export const importantMemoryCompactionRoutes = new Hono<{
  Bindings: Env;
  Variables: { userId: string; role: string };
}>();

const DAEMON_RPC_TIMEOUT_MS = 20_000;

async function resolveAuthority(
  c: Context<{ Bindings: Env; Variables: { userId: string; role: string } }>,
): Promise<{
  ok: true;
  userId: string;
  actorUserId: string;
  isParticipant: boolean;
  serverId?: string;
} | { ok: false; response: Response }> {
  const serverId = c.req.query('serverId')?.trim() || undefined;
  const authority = await resolveDaemonCallerAuthority(c, {
    targetServerId: serverId,
    allowOwnerCrossServer: true,
  });
  if (!authority.ok) {
    return { ok: false, response: daemonScopeFailure(c, authority) };
  }
  return {
    ok: true,
    userId: authority.userId,
    actorUserId: authority.actorUserId,
    isParticipant: authority.kind === 'participant_daemon',
    serverId,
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
    // Best-effort browser invalidation.
  }
  try {
    await emitImportantMemoryNotify(db, payload);
  } catch {
    // Best-effort cross-pod notify.
  }
}

importantMemoryCompactionRoutes.use('*', requireAuth());

importantMemoryCompactionRoutes.post('/compaction/acquire-lease', async (c) => {
  const auth = await resolveAuthority(c);
  if (!auth.ok) return auth.response;
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: 'important_memory_invalid_request', message: 'JSON body required' }, 400);
  }
  const sharedSession = auth.isParticipant || body.sharedSession === true;
  try {
    const res = await acquireCompactionLease(c.env.DB, {
      userId: auth.userId,
      scopeType: body.scopeType,
      scopeId: body.scopeId,
      leaseOwner: typeof body.leaseOwner === 'string' ? body.leaseOwner : '',
      ttlMs: typeof body.ttlMs === 'number' ? body.ttlMs : undefined,
      sharedSession,
    });
    return c.json(res);
  } catch (err) {
    return handleError(c, err);
  }
});

importantMemoryCompactionRoutes.post('/compaction/release-lease', async (c) => {
  const auth = await resolveAuthority(c);
  if (!auth.ok) return auth.response;
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: 'important_memory_invalid_request', message: 'JSON body required' }, 400);
  }
  const sharedSession = auth.isParticipant || body.sharedSession === true;
  try {
    const res = await releaseCompactionLease(c.env.DB, {
      userId: auth.userId,
      scopeType: body.scopeType,
      scopeId: body.scopeId,
      leaseOwner: typeof body.leaseOwner === 'string' ? body.leaseOwner : '',
      sharedSession,
    });
    return c.json(res);
  } catch (err) {
    return handleError(c, err);
  }
});

importantMemoryCompactionRoutes.post('/compaction/commit', async (c) => {
  const auth = await resolveAuthority(c);
  if (!auth.ok) return auth.response;
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: 'important_memory_invalid_request', message: 'JSON body required' }, 400);
  }
  const sharedSession = auth.isParticipant || body.sharedSession === true;
  try {
    const res = await commitCompactionRun(c.env.DB, {
      userId: auth.userId,
      scopeType: body.scopeType as CompactionCommitRequest['scopeType'],
      scopeId: typeof body.scopeId === 'string' ? body.scopeId : '',
      leaseOwner: typeof body.leaseOwner === 'string' ? body.leaseOwner : '',
      baseRevision: Number(body.baseRevision),
      trigger: body.trigger as CompactionCommitRequest['trigger'],
      actions: (Array.isArray(body.actions) ? body.actions : []) as CompactionAction[],
      summary: typeof body.summary === 'string' ? body.summary : undefined,
      identityTokens: typeof body.identityTokens === 'number' ? body.identityTokens : undefined,
      sharedSession,
    });
    if (!res.ok) {
      const status = res.conflict === 'validation_failed' ? 400 : 409;
      return c.json(res, status);
    }
    if (res.run) {
      // Keep PG NOTIFY payload strictly compact (<300B) so large batch compactions
      // never trip PostgreSQL's 8000-byte pg_notify limit; receivers fetch exact
      // row fingerprints from GET /compaction/runs/:runId.
      await notifyInvalidation(c.env.DB, {
        userId: auth.userId,
        scopeType: res.run.scopeType,
        scopeId: res.run.scopeId,
        revision: res.newRevision,
        action: 'compact',
        silentCompaction: res.semanticPreserving === true,
        compactionRunId: res.run.id,
      });
    }
    return c.json(res);
  } catch (err) {
    return handleError(c, err);
  }
});

/** Trigger daemon-side subscription LLM compaction via WS RPC; Web falls back if daemon is offline. */
importantMemoryCompactionRoutes.post('/compaction/run', async (c) => {
  const auth = await resolveAuthority(c);
  if (!auth.ok) return auth.response;
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: 'important_memory_invalid_request', message: 'JSON body required' }, 400);
  }
  const sharedSession = auth.isParticipant || body.sharedSession === true;
  const scopeType = body.scopeType;
  const scopeId = typeof body.scopeId === 'string' ? body.scopeId : '';
  if (sharedSession && scopeType === 'user') {
    return c.json({ error: 'important_memory_forbidden', message: 'Shared sessions cannot compact user-private scope' }, 403);
  }
  const bridge = auth.serverId ? WsBridge.find?.(auth.serverId) : null;
  if (!bridge || !bridge.isDaemonConnected()) {
    return c.json({ ok: false, errorCode: 'daemon_offline' }, 409);
  }
  try {
    const reply = await bridge.sendMachineConfigRequest({
      type: IMPORTANT_MEMORY_COMPACTION_WS.REQUEST,
      requestId: `mc_run_${randomUUID()}`,
      op: 'compact_now',
      scopeType,
      scopeId,
      trigger: 'manual',
      sharedSession,
    }, DAEMON_RPC_TIMEOUT_MS);
    if (reply?.ok === false || reply?.status === 'failed') {
      return c.json({
        ok: false,
        status: 'failed',
        errorCode: typeof reply.errorCode === 'string' && reply.errorCode.trim()
          ? reply.errorCode
          : 'daemon_outcome_unknown',
      }, 502);
    }
    return c.json(reply);
  } catch {
    // Request was dispatched over WS; outcome is unknown (must NOT blindly double-commit).
    return c.json({ ok: false, errorCode: 'daemon_outcome_unknown' }, 504);
  }
});

importantMemoryCompactionRoutes.get('/compaction/runs', async (c) => {
  const auth = await resolveAuthority(c);
  if (!auth.ok) return auth.response;
  const sharedSession = auth.isParticipant
    || c.req.query('sharedSession') === '1'
    || c.req.query('sharedSession') === 'true';
  const rawLimit = c.req.query('limit');
  const limit = rawLimit ? Number(rawLimit) : undefined;
  try {
    const res = await listCompactionRuns(c.env.DB, {
      userId: auth.userId,
      scopeType: c.req.query('scopeType')?.trim() || undefined,
      scopeId: c.req.query('scopeId')?.trim() || undefined,
      ...(limit && Number.isFinite(limit) ? { limit } : {}),
      sharedSession,
    });
    return c.json(res);
  } catch (err) {
    return handleError(c, err);
  }
});

importantMemoryCompactionRoutes.get('/compaction/runs/:runId', async (c) => {
  const auth = await resolveAuthority(c);
  if (!auth.ok) return auth.response;
  const runId = c.req.param('runId')?.trim();
  if (!runId) {
    return c.json({ error: 'important_memory_invalid_request', message: 'runId required' }, 400);
  }
  const sharedSession = auth.isParticipant
    || c.req.query('sharedSession') === '1'
    || c.req.query('sharedSession') === 'true';
  try {
    const detail = await getCompactionRunDetail(c.env.DB, {
      userId: auth.userId,
      runId,
      sharedSession,
    });
    if (!detail) {
      return c.json({ error: 'compaction_run_not_found', message: 'Compaction run not found' }, 404);
    }
    return c.json(detail);
  } catch (err) {
    return handleError(c, err);
  }
});

importantMemoryCompactionRoutes.post('/compaction/:runId/revert', async (c) => {
  const auth = await resolveAuthority(c);
  if (!auth.ok) return auth.response;
  const runId = c.req.param('runId')?.trim();
  if (!runId) {
    return c.json({ error: 'important_memory_invalid_request', message: 'runId required' }, 400);
  }
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
  const sharedSession = auth.isParticipant
    || c.req.query('sharedSession') === '1'
    || c.req.query('sharedSession') === 'true'
    || body.sharedSession === true;
  try {
    const res = await revertCompactionRun(c.env.DB, {
      userId: auth.userId,
      runId,
      expectedScopeType: c.req.query('scopeType')?.trim() || body.scopeType,
      expectedScopeId: c.req.query('scopeId')?.trim() ?? body.scopeId,
      sharedSession,
    });
    if (!res.ok) {
      return c.json(res, 409);
    }
    if (res.run) {
      await notifyInvalidation(c.env.DB, {
        userId: auth.userId,
        scopeType: res.run.scopeType,
        scopeId: res.run.scopeId,
        revision: res.newRevision,
        action: 'revert',
      });
    }
    return c.json(res);
  } catch (err) {
    return handleError(c, err);
  }
});

importantMemoryCompactionRoutes.get('/conflicts', async (c) => {
  const auth = await resolveAuthority(c);
  if (!auth.ok) return auth.response;
  const sharedSession = auth.isParticipant
    || c.req.query('sharedSession') === '1'
    || c.req.query('sharedSession') === 'true';
  try {
    const res = await listConflictGroups(c.env.DB, {
      userId: auth.userId,
      scopeType: c.req.query('scopeType')?.trim() || undefined,
      scopeId: c.req.query('scopeId')?.trim() || undefined,
      sharedSession,
    });
    return c.json(res);
  } catch (err) {
    return handleError(c, err);
  }
});

importantMemoryCompactionRoutes.post('/conflicts/:groupId/resolve', async (c) => {
  const auth = await resolveAuthority(c);
  if (!auth.ok) return auth.response;
  const groupId = c.req.param('groupId')?.trim();
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!groupId || !body || typeof body !== 'object') {
    return c.json({ error: 'important_memory_invalid_request', message: 'Valid groupId and JSON body required' }, 400);
  }
  const sharedSession = auth.isParticipant || body.sharedSession === true;
  try {
    const res = await resolveConflictGroup(c.env.DB, {
      userId: auth.userId,
      groupId,
      resolution: body.resolution as ResolveConflictRequest['resolution'],
      keepId: typeof body.keepId === 'string' ? body.keepId : undefined,
      expectedMembers: Array.isArray(body.expectedMembers) ? body.expectedMembers as ResolveConflictRequest['expectedMembers'] : undefined,
      merged: body.merged as ResolveConflictRequest['merged'],
      sharedSession,
    });
    if (res.keptMemory) {
      await notifyInvalidation(c.env.DB, {
        userId: auth.userId,
        scopeType: res.keptMemory.scopeType,
        scopeId: res.keptMemory.scopeId,
        revision: res.newRevision,
        action: 'conflict_resolve',
      });
    }
    return c.json(res);
  } catch (err) {
    return handleError(c, err);
  }
});

importantMemoryCompactionRoutes.post('/legacy-preferences/preview', async (c) => {
  const auth = await resolveAuthority(c);
  if (!auth.ok) return auth.response;
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  const scopeKey = typeof body?.scopeKey === 'string' ? body.scopeKey.trim() : '';
  if (!scopeKey) {
    return c.json({ error: 'important_memory_invalid_scope', message: 'scopeKey required' }, 400);
  }
  const profile = await getSessionIdentityProfile(c.env.DB, auth.userId, SESSION_IDENTITY_SCOPES.PROJECT, scopeKey);
  const content = profile?.content ?? '';
  if (!content) {
    return c.json({ items: [], hasBlock: false, identityRevision: profile?.revision ?? null, identityContentHash: profile?.contentHash ?? null, scopeKey, content: '' });
  }
  const fallback = buildLegacyPreferencesCleanupPreview(content);
  if (!fallback.hasBlock || fallback.items.length === 0) {
    return c.json({ ...fallback, identityRevision: profile?.revision ?? null, identityContentHash: profile?.contentHash ?? null, scopeKey, content });
  }

  // Try daemon low-tier subscription classifier first; deterministic heuristic is fallback only.
  const bridge = auth.serverId ? WsBridge.find?.(auth.serverId) : null;
  if (bridge && bridge.isDaemonConnected()) {
    try {
      const reply = await bridge.sendMachineConfigRequest({
        type: IMPORTANT_MEMORY_COMPACTION_WS.REQUEST,
        requestId: `mc_leg_${randomUUID()}`,
        op: 'classify_legacy_prefs',
        content,
      }, DAEMON_RPC_TIMEOUT_MS);
      if (reply?.ok === true && Array.isArray(reply.items)) {
        return c.json({
          items: reply.items,
          hasBlock: true,
          classifiedBy: reply.classifiedBy === 'llm' ? 'llm' : 'deterministic',
          identityRevision: profile?.revision ?? null,
          identityContentHash: profile?.contentHash ?? null,
          scopeKey,
          content,
        });
      }
    } catch {
      // Fall through cleanly to deterministic preview.
    }
  }

  return c.json({
    ...fallback,
    classifiedBy: 'deterministic',
    identityRevision: profile?.revision ?? null,
    identityContentHash: profile?.contentHash ?? null,
    scopeKey,
    content,
  });
});

importantMemoryCompactionRoutes.post('/legacy-preferences/apply', async (c) => {
  const auth = await resolveAuthority(c);
  if (!auth.ok) return auth.response;
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  const scopeKey = typeof body?.scopeKey === 'string' ? body.scopeKey.trim() : '';
  const decisions = Array.isArray(body?.items) ? (body.items as LegacyPreferenceCleanupItem[]) : [];
  if (!scopeKey || decisions.length === 0) {
    return c.json({ error: 'important_memory_invalid_request', message: 'scopeKey and items required' }, 400);
  }
  const expectedRevision = typeof body?.expectedRevision === 'number' && Number.isFinite(body.expectedRevision)
    ? Math.trunc(body.expectedRevision)
    : null;
  const expectedContentHash = typeof body?.expectedContentHash === 'string' && body.expectedContentHash.trim()
    ? body.expectedContentHash.trim()
    : null;

  const profile = await getSessionIdentityProfile(c.env.DB, auth.userId, SESSION_IDENTITY_SCOPES.PROJECT, scopeKey);
  if (!profile) {
    return c.json({ ok: false, errorCode: 'identity_revision_mismatch', currentRevision: null, currentContentHash: null }, 409);
  }
  const cleaned = applyLegacyPreferencesCleanupToIdentity(profile.content, decisions);
  const migrateItems = decisions
    .filter((d) => d.disposition === 'migrate_memory')
    .map((d) => ({
      title: (d.suggestedTitle || d.rawText).slice(0, 160),
      content: d.rawText,
      category: d.suggestedCategory || 'decision',
    }));

  try {
    const res = await applyLegacyPreferencesCleanupAtomic(c.env.DB, {
      userId: auth.userId,
      scopeKey,
      expectedRevision,
      expectedContentHash,
      cleanedContent: cleaned.content,
      migrateItems,
      sharedSession: auth.isParticipant || body?.sharedSession === true,
      // Do NOT exclude auth.serverId: Web wrote directly to PostgreSQL so the
      // initiating machine's daemon must also receive the updated project identity.
    });
    if (!res.ok) {
      return c.json({ ok: false, errorCode: res.conflict, currentRevision: res.currentRevision, currentContentHash: res.currentContentHash }, 409);
    }
    WsBridge.pushProjectIdentityToLocalDaemons({
      userId: auth.userId,
      scopeKey,
      deleted: false,
      content: cleaned.content,
      contentHash: res.identityContentHash,
      revision: res.identityRevision,
      updatedAt: res.updatedAt,
    });
    WsBridge.broadcastSessionIdentityChanged?.({
      ownerUserId: auth.userId,
      scope: SESSION_IDENTITY_SCOPES.PROJECT,
      scopeKey,
      deleted: false,
      revision: res.identityRevision,
      updatedAt: res.updatedAt,
      source: 'web',
    });
    if (res.migratedIds.length > 0) {
      await notifyInvalidation(c.env.DB, {
        userId: auth.userId,
        scopeType: 'project',
        scopeId: scopeKey,
        revision: res.memoryRevision,
        action: 'import',
      });
    }
    return c.json(res);
  } catch (err) {
    return handleError(c, err);
  }
});
