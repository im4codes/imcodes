import { Hono } from 'hono';
import {
  RECENT_TOPICS_SUBPATH,
  RECENT_TOPIC_ERRORS,
  RECENT_TOPIC_LIMITS,
  RECENT_TOPIC_SCOPES,
  isRecentTopicScope,
  isRecentTopicStatus,
  type RecordRecentTopicInput,
  type UpdateRecentTopicInput,
} from '../../../shared/recent-topics.js';
import type { Env } from '../env.js';
import {
  deleteRecentTopic,
  getRecentTopic,
  listRecentTopicOriginSessions,
  listRecentTopics,
  pruneExpiredRecentTopicsIfDue,
  recordRecentTopic,
  updateRecentTopic,
} from '../db/recent-topics.js';
import { requireAuth, resolveServerRole } from '../security/authorization.js';
import { daemonScopeFailure, resolveDaemonCallerAuthority, type DaemonCallerAuthority } from '../security/daemon-scope.js';
import { authorizeTimelineSession } from './timeline-session-access.js';
import { globalTaskHub } from '../services/global-task-hub.js';

export const recentTopicsRoutes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();

function readOptionalBoundedString(
  raw: unknown,
  maxLen: number,
  allowNull = false,
): { ok: true; value: string | null | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) return allowNull ? { ok: true, value: null } : { ok: false };
  if (typeof raw !== 'string') return { ok: false };
  const trimmed = raw.trim();
  if (trimmed.length > maxLen) return { ok: false };
  return { ok: true, value: trimmed || (allowNull ? null : '') };
}

function readOptionalTimestamp(
  raw: unknown,
): { ok: true; value: number | null | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) return { ok: true, value: null };
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) {
    return { ok: true, value: raw };
  }
  return { ok: false };
}

function readId(raw: string | undefined): string | null {
  const id = raw?.trim() ?? '';
  return id && id.length <= RECENT_TOPIC_LIMITS.MAX_ID_CHARS ? id : null;
}

async function authorizeReferencedServers(
  db: Env['DB'],
  authority: Extract<DaemonCallerAuthority, { ok: true }>,
  serverIds: Iterable<string | null | undefined>,
): Promise<boolean> {
  const unique = new Set<string>();
  for (const sid of serverIds) {
    const trimmed = sid?.trim();
    if (trimmed) unique.add(trimmed);
  }
  for (const serverId of unique) {
    if (authority.kind === 'participant_daemon') {
      if (serverId !== authority.sourceServerId) return false;
      continue;
    }
    const role = await resolveServerRole(db, serverId, authority.actorUserId);
    if (role === 'none') return false;
  }
  return true;
}

async function authorizeLinkedSession(
  db: Env['DB'],
  authority: Extract<DaemonCallerAuthority, { ok: true }>,
  serverId: string | null | undefined,
  sessionName: string | null | undefined,
): Promise<boolean> {
  const sid = serverId?.trim();
  const sess = sessionName?.trim();
  if (!sid || !sess) return true;
  if (authority.kind === 'participant_daemon') {
    if (sid !== authority.sourceServerId) return false;
    if (authority.claims.shareTarget.kind !== 'server' && sess !== authority.claims.sessionName) {
      return false;
    }
  }
  const access = await authorizeTimelineSession(db, {
    serverId: sid,
    userId: authority.actorUserId,
    sessionName: sess,
  });
  return access.ok;
}

recentTopicsRoutes.get(RECENT_TOPICS_SUBPATH, requireAuth(), async (c) => {
  const rawScope = c.req.query('scope')?.trim() || RECENT_TOPIC_SCOPES.ALL;
  if (!isRecentTopicScope(rawScope)) {
    return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: 'invalid scope' }, 400);
  }
  const serverId = c.req.query('serverId')?.trim() || undefined;
  const sessionName = c.req.query('sessionName')?.trim() || undefined;
  const query = c.req.query('q')?.trim() ?? '';
  const rawIncludeArchived = c.req.query('includeArchived')?.trim();
  if (rawIncludeArchived !== undefined && rawIncludeArchived !== '' && rawIncludeArchived !== 'true' && rawIncludeArchived !== 'false') {
    return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: 'invalid includeArchived' }, 400);
  }
  const includeArchived = rawIncludeArchived === 'true';

  if (
    query.length > RECENT_TOPIC_LIMITS.MAX_QUERY_CHARS
    || (serverId && serverId.length > RECENT_TOPIC_LIMITS.MAX_ID_CHARS)
    || (sessionName && sessionName.length > RECENT_TOPIC_LIMITS.MAX_SESSION_NAME_CHARS)
  ) {
    return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD }, 400);
  }

  const rawPage = c.req.query('page')?.trim();
  const page = rawPage ? Number(rawPage) : 1;
  const rawPageSize = c.req.query('pageSize')?.trim();
  const pageSize = rawPageSize ? Number(rawPageSize) : RECENT_TOPIC_LIMITS.DEFAULT_PAGE_SIZE;
  if (
    !Number.isSafeInteger(page) || page < 1
    || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > RECENT_TOPIC_LIMITS.MAX_PAGE_SIZE
  ) {
    return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: 'invalid pagination' }, 400);
  }

  const authority = await resolveDaemonCallerAuthority(c, {
    targetServerId: serverId,
    allowOwnerCrossServer: true,
  });
  if (!authority.ok) return daemonScopeFailure(c, authority);

  const isSessionScopedParticipant =
    authority.kind === 'participant_daemon' && authority.claims.shareTarget.kind !== 'server';
  const restrictServerId = authority.kind === 'participant_daemon' ? authority.sourceServerId : undefined;
  const restrictSessionName = isSessionScopedParticipant ? authority.claims.sessionName : undefined;
  if (restrictSessionName && sessionName && sessionName !== restrictSessionName) {
    return c.json({ error: RECENT_TOPIC_ERRORS.FORBIDDEN }, 403);
  }

  const effectiveServerId = serverId ?? restrictServerId;
  const effectiveSessionName = sessionName ?? restrictSessionName;

  if (rawScope === RECENT_TOPIC_SCOPES.SERVER && !effectiveServerId) {
    return c.json({ error: RECENT_TOPIC_ERRORS.SCOPE_REQUIRED, detail: 'serverId is required for scope=server' }, 400);
  }
  if (rawScope === RECENT_TOPIC_SCOPES.SESSION && !effectiveSessionName) {
    return c.json({ error: RECENT_TOPIC_ERRORS.SCOPE_REQUIRED, detail: 'sessionName is required for scope=session' }, 400);
  }
  if (serverId) {
    if (authority.kind === 'participant_daemon') {
      if (serverId !== authority.sourceServerId) {
        return c.json({ error: RECENT_TOPIC_ERRORS.FORBIDDEN }, 403);
      }
    } else if (rawScope === RECENT_TOPIC_SCOPES.SESSION && effectiveSessionName) {
      if (!await authorizeLinkedSession(c.env.DB, authority, serverId, effectiveSessionName)) {
        return c.json({ error: RECENT_TOPIC_ERRORS.FORBIDDEN }, 403);
      }
    } else if (!await authorizeReferencedServers(c.env.DB, authority, [serverId])) {
      if (!includeArchived) {
        await pruneExpiredRecentTopicsIfDue(c.env.DB, authority.actorUserId);
      }
      // Allow session-shared browser participants to query scope=server / all for their OWN topics,
      // authorizing origin sessions BEFORE SQL counting and pagination so unauthorized rows never
      // crowd out valid rows and total/totalPages/counts stay exact.
      const candidateSessions = await listRecentTopicOriginSessions(c.env.DB, {
        userId: authority.actorUserId,
        serverId,
        includeArchived,
        restrictServerId,
        restrictSessionName,
      });
      const allowedSessionNames: string[] = [];
      for (const originSessionName of candidateSessions) {
        if (await authorizeLinkedSession(c.env.DB, authority, serverId, originSessionName)) {
          allowedSessionNames.push(originSessionName);
        }
      }
      const authorizedResult = await listRecentTopics(c.env.DB, {
        userId: authority.actorUserId,
        scope: rawScope,
        serverId: effectiveServerId,
        sessionName: effectiveSessionName,
        query,
        includeArchived,
        page,
        pageSize,
        restrictServerId: restrictServerId ?? serverId,
        restrictSessionName,
        allowedSessionNames,
      });
      return c.json(authorizedResult);
    }
  }

  if (!includeArchived) {
    await pruneExpiredRecentTopicsIfDue(c.env.DB, authority.actorUserId);
  }
  const result = await listRecentTopics(c.env.DB, {
    userId: authority.actorUserId,
    scope: rawScope,
    serverId: effectiveServerId,
    sessionName: effectiveSessionName,
    query,
    includeArchived,
    page,
    pageSize,
    restrictServerId,
    restrictSessionName,
  });
  return c.json(result);
});

recentTopicsRoutes.post(RECENT_TOPICS_SUBPATH, requireAuth(), async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD }, 400);
  }

  const routingServerId = c.req.query('serverId')?.trim() || undefined;
  if (routingServerId && routingServerId.length > RECENT_TOPIC_LIMITS.MAX_ID_CHARS) {
    return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: 'invalid serverId' }, 400);
  }
  const bodyServerIdRes = readOptionalBoundedString(body.serverId, RECENT_TOPIC_LIMITS.MAX_ID_CHARS, true);
  if (!bodyServerIdRes.ok) return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: 'invalid serverId' }, 400);

  const authority = await resolveDaemonCallerAuthority(c, {
    targetServerId: bodyServerIdRes.value ?? routingServerId,
    allowOwnerCrossServer: true,
  });
  if (!authority.ok) return daemonScopeFailure(c, authority);

  const topicIdRes = readOptionalBoundedString(body.topicId, RECENT_TOPIC_LIMITS.MAX_ID_CHARS);
  if (!topicIdRes.ok) return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: 'invalid topicId' }, 400);
  const topicId = topicIdRes.value || undefined;

  const topicKeyRes = readOptionalBoundedString(body.topicKey, RECENT_TOPIC_LIMITS.MAX_TOPIC_KEY_CHARS);
  if (!topicKeyRes.ok) return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: 'invalid topicKey' }, 400);
  const topicKey = topicKeyRes.value || undefined;
  const hasExistingTarget = Boolean(topicId || topicKey);

  let title: string | undefined;
  if (body.title !== undefined) {
    if (typeof body.title !== 'string') return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: 'invalid title' }, 400);
    const trimmed = body.title.trim();
    if (!trimmed || trimmed.length > RECENT_TOPIC_LIMITS.MAX_TITLE_CHARS) {
      return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: 'invalid title' }, 400);
    }
    title = trimmed;
  } else if (!hasExistingTarget) {
    return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: 'title is required' }, 400);
  }

  const summaryRes = readOptionalBoundedString(body.summary, RECENT_TOPIC_LIMITS.MAX_SUMMARY_CHARS);
  if (!summaryRes.ok) return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: 'invalid summary' }, 400);

  if (body.status !== undefined && !isRecentTopicStatus(body.status)) {
    return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: 'invalid status' }, 400);
  }
  if (body.pinned !== undefined && typeof body.pinned !== 'boolean') {
    return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: 'invalid pinned' }, 400);
  }
  if (body.archived !== undefined && typeof body.archived !== 'boolean') {
    return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: 'invalid archived' }, 400);
  }
  if (body.closePreviousActive !== undefined && typeof body.closePreviousActive !== 'boolean') {
    return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: 'invalid closePreviousActive' }, 400);
  }
  let mergeTopicIds: string[] | undefined;
  if (body.mergeTopicIds !== undefined) {
    if (!Array.isArray(body.mergeTopicIds) || body.mergeTopicIds.length > RECENT_TOPIC_LIMITS.MAX_MERGE_IDS) {
      return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: 'invalid mergeTopicIds' }, 400);
    }
    const cleaned: string[] = [];
    const seen = new Set<string>();
    for (const rawId of body.mergeTopicIds) {
      if (typeof rawId !== 'string') {
        return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: 'invalid mergeTopicIds' }, 400);
      }
      const trimmed = rawId.trim();
      if (!trimmed || trimmed.length > RECENT_TOPIC_LIMITS.MAX_ID_CHARS) {
        return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: 'invalid mergeTopicIds' }, 400);
      }
      if (seen.has(trimmed)) continue;
      seen.add(trimmed);
      cleaned.push(trimmed);
    }
    if (cleaned.length > 0) mergeTopicIds = cleaned;
  }

  const serverNameRes = readOptionalBoundedString(body.serverName, RECENT_TOPIC_LIMITS.MAX_SERVER_NAME_CHARS, true);
  const sessionNameRes = readOptionalBoundedString(body.sessionName, RECENT_TOPIC_LIMITS.MAX_SESSION_NAME_CHARS, true);
  const projectNameRes = readOptionalBoundedString(body.projectName, RECENT_TOPIC_LIMITS.MAX_PROJECT_NAME_CHARS, true);
  const projectDirRes = readOptionalBoundedString(body.projectDir, RECENT_TOPIC_LIMITS.MAX_PROJECT_DIR_CHARS, true);
  const startEventIdRes = readOptionalBoundedString(body.startEventId, RECENT_TOPIC_LIMITS.MAX_EVENT_ID_CHARS, true);
  const endEventIdRes = readOptionalBoundedString(body.endEventId, RECENT_TOPIC_LIMITS.MAX_EVENT_ID_CHARS, true);
  const startEventTsRes = readOptionalTimestamp(body.startEventTs);
  const endEventTsRes = readOptionalTimestamp(body.endEventTs);
  const defaultStartEventIdRes = readOptionalBoundedString(body.defaultStartEventId, RECENT_TOPIC_LIMITS.MAX_EVENT_ID_CHARS, true);
  const defaultEndEventIdRes = readOptionalBoundedString(body.defaultEndEventId, RECENT_TOPIC_LIMITS.MAX_EVENT_ID_CHARS, true);
  const defaultStartEventTsRes = readOptionalTimestamp(body.defaultStartEventTs);
  const defaultEndEventTsRes = readOptionalTimestamp(body.defaultEndEventTs);
  if (
    !serverNameRes.ok || !sessionNameRes.ok || !projectNameRes.ok || !projectDirRes.ok
    || !startEventIdRes.ok || !endEventIdRes.ok || !startEventTsRes.ok || !endEventTsRes.ok
    || !defaultStartEventIdRes.ok || !defaultEndEventIdRes.ok || !defaultStartEventTsRes.ok || !defaultEndEventTsRes.ok
  ) {
    return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD }, 400);
  }

  let restrictServerId: string | undefined;
  let restrictSessionName: string | undefined;
  const effectiveServerId = bodyServerIdRes.value;
  const effectiveSessionName = sessionNameRes.value;

  if (authority.kind === 'participant_daemon') {
    restrictServerId = authority.sourceServerId;
    if (effectiveServerId && effectiveServerId !== authority.sourceServerId) {
      return c.json({ error: RECENT_TOPIC_ERRORS.FORBIDDEN }, 403);
    }
    if (authority.claims.shareTarget.kind !== 'server') {
      restrictSessionName = authority.claims.sessionName;
      if (effectiveSessionName && effectiveSessionName !== authority.claims.sessionName) {
        return c.json({ error: RECENT_TOPIC_ERRORS.FORBIDDEN }, 403);
      }
    }
  }

  if (effectiveServerId && effectiveSessionName) {
    if (!await authorizeLinkedSession(c.env.DB, authority, effectiveServerId, effectiveSessionName)) {
      return c.json({ error: RECENT_TOPIC_ERRORS.FORBIDDEN }, 403);
    }
  } else if (!await authorizeReferencedServers(c.env.DB, authority, [effectiveServerId])) {
    return c.json({ error: RECENT_TOPIC_ERRORS.FORBIDDEN }, 403);
  }

  const input: RecordRecentTopicInput = {
    ...(topicId ? { topicId } : {}),
    ...(topicKey ? { topicKey } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(summaryRes.value !== undefined ? { summary: summaryRes.value ?? '' } : {}),
    ...(body.status !== undefined ? { status: body.status } : {}),
    ...(body.pinned !== undefined ? { pinned: body.pinned } : {}),
    ...(body.archived !== undefined ? { archived: body.archived } : {}),
    ...(effectiveServerId !== undefined ? { serverId: effectiveServerId } : {}),
    ...(serverNameRes.value !== undefined ? { serverName: serverNameRes.value } : {}),
    ...(effectiveSessionName !== undefined ? { sessionName: effectiveSessionName } : {}),
    ...(projectNameRes.value !== undefined ? { projectName: projectNameRes.value } : {}),
    ...(projectDirRes.value !== undefined ? { projectDir: projectDirRes.value } : {}),
    ...(startEventIdRes.value !== undefined ? { startEventId: startEventIdRes.value } : {}),
    ...(startEventTsRes.value !== undefined ? { startEventTs: startEventTsRes.value } : {}),
    ...(endEventIdRes.value !== undefined ? { endEventId: endEventIdRes.value } : {}),
    ...(endEventTsRes.value !== undefined ? { endEventTs: endEventTsRes.value } : {}),
    ...(defaultStartEventIdRes.value !== undefined ? { defaultStartEventId: defaultStartEventIdRes.value } : {}),
    ...(defaultStartEventTsRes.value !== undefined ? { defaultStartEventTs: defaultStartEventTsRes.value } : {}),
    ...(defaultEndEventIdRes.value !== undefined ? { defaultEndEventId: defaultEndEventIdRes.value } : {}),
    ...(defaultEndEventTsRes.value !== undefined ? { defaultEndEventTs: defaultEndEventTsRes.value } : {}),
    ...(body.closePreviousActive === true ? { closePreviousActive: true } : {}),
    ...(mergeTopicIds ? { mergeTopicIds } : {}),
  };

  const result = await recordRecentTopic(c.env.DB, {
    userId: authority.actorUserId,
    input,
    restrictServerId,
    restrictSessionName,
    authorizeEffectiveOrigin: async ({ tx, serverIds, linkedOrigin }) => {
      if (linkedOrigin) {
        return authorizeLinkedSession(tx, authority, linkedOrigin.serverId, linkedOrigin.sessionName);
      }
      if (serverIds.length > 0 && !await authorizeReferencedServers(tx, authority, serverIds)) {
        return false;
      }
      return true;
    },
  });
  if (result.status === 'not_found') return c.json({ error: RECENT_TOPIC_ERRORS.NOT_FOUND }, 404);
  if (result.status === 'forbidden') return c.json({ error: RECENT_TOPIC_ERRORS.FORBIDDEN }, 403);
  if (result.status === 'invalid') {
    return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: result.message }, 400);
  }
  void globalTaskHub.notifyRecentTopicsUpdated(c.env.DB, authority.actorUserId, {
    action: 'upsert',
    topicId: result.topic.id,
    serverId: result.topic.serverId,
    sessionName: result.topic.sessionName,
  }).catch(() => {});
  return c.json({ topic: result.topic, created: result.created }, result.created ? 201 : 200);
});

recentTopicsRoutes.patch(`${RECENT_TOPICS_SUBPATH}/:id`, requireAuth(), async (c) => {
  const id = readId(c.req.param('id'));
  if (!id) return c.json({ error: RECENT_TOPIC_ERRORS.NOT_FOUND }, 404);
  const authority = await resolveDaemonCallerAuthority(c, { allowOwnerCrossServer: true });
  if (!authority.ok) return daemonScopeFailure(c, authority);

  const isSessionScopedParticipant =
    authority.kind === 'participant_daemon' && authority.claims.shareTarget.kind !== 'server';
  const restrictServerId = authority.kind === 'participant_daemon' ? authority.sourceServerId : undefined;
  const restrictSessionName = isSessionScopedParticipant ? authority.claims.sessionName : undefined;

  const existing = await getRecentTopic(c.env.DB, {
    id,
    userId: authority.actorUserId,
    restrictServerId,
    restrictSessionName,
  });
  if (!existing) return c.json({ error: RECENT_TOPIC_ERRORS.NOT_FOUND }, 404);
  if (authority.kind === 'participant_daemon') {
    if (existing.serverId !== authority.sourceServerId) {
      return c.json({ error: RECENT_TOPIC_ERRORS.FORBIDDEN }, 403);
    }
    if (isSessionScopedParticipant && existing.sessionName !== authority.claims.sessionName) {
      return c.json({ error: RECENT_TOPIC_ERRORS.FORBIDDEN }, 403);
    }
  }

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD }, 400);
  }

  const patch: UpdateRecentTopicInput = {};
  if (body.title !== undefined) {
    if (typeof body.title !== 'string') return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: 'invalid title' }, 400);
    const trimmed = body.title.trim();
    if (!trimmed || trimmed.length > RECENT_TOPIC_LIMITS.MAX_TITLE_CHARS) {
      return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: 'invalid title' }, 400);
    }
    patch.title = trimmed;
  }
  if (body.summary !== undefined) {
    const res = readOptionalBoundedString(body.summary, RECENT_TOPIC_LIMITS.MAX_SUMMARY_CHARS);
    if (!res.ok) return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: 'invalid summary' }, 400);
    patch.summary = res.value ?? '';
  }
  if (body.status !== undefined) {
    if (!isRecentTopicStatus(body.status)) {
      return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: 'invalid status' }, 400);
    }
    patch.status = body.status;
  }
  if (body.pinned !== undefined) {
    if (typeof body.pinned !== 'boolean') return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: 'invalid pinned' }, 400);
    patch.pinned = body.pinned;
  }
  if (body.archived !== undefined) {
    if (typeof body.archived !== 'boolean') return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: 'invalid archived' }, 400);
    patch.archived = body.archived;
  }
  const startEventIdRes = readOptionalBoundedString(body.startEventId, RECENT_TOPIC_LIMITS.MAX_EVENT_ID_CHARS, true);
  const endEventIdRes = readOptionalBoundedString(body.endEventId, RECENT_TOPIC_LIMITS.MAX_EVENT_ID_CHARS, true);
  const startEventTsRes = readOptionalTimestamp(body.startEventTs);
  const endEventTsRes = readOptionalTimestamp(body.endEventTs);
  if (!startEventIdRes.ok || !endEventIdRes.ok || !startEventTsRes.ok || !endEventTsRes.ok) {
    return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD }, 400);
  }
  if (startEventIdRes.value !== undefined) patch.startEventId = startEventIdRes.value;
  if (startEventTsRes.value !== undefined) patch.startEventTs = startEventTsRes.value;
  if (endEventIdRes.value !== undefined) patch.endEventId = endEventIdRes.value;
  if (endEventTsRes.value !== undefined) patch.endEventTs = endEventTsRes.value;

  const result = await updateRecentTopic(c.env.DB, {
    id,
    userId: authority.actorUserId,
    patch,
    restrictServerId,
    restrictSessionName,
    authorizeEffectiveOrigin: async ({ tx, serverIds, linkedOrigin }) => {
      if (linkedOrigin) {
        return authorizeLinkedSession(tx, authority, linkedOrigin.serverId, linkedOrigin.sessionName);
      }
      if (serverIds.length > 0 && !await authorizeReferencedServers(tx, authority, serverIds)) {
        return false;
      }
      return true;
    },
  });
  if (result.status === 'not_found') return c.json({ error: RECENT_TOPIC_ERRORS.NOT_FOUND }, 404);
  if (result.status === 'forbidden') return c.json({ error: RECENT_TOPIC_ERRORS.FORBIDDEN }, 403);
  if (result.status === 'invalid') {
    return c.json({ error: RECENT_TOPIC_ERRORS.INVALID_PAYLOAD, detail: result.message }, 400);
  }
  void globalTaskHub.notifyRecentTopicsUpdated(c.env.DB, authority.actorUserId, {
    action: 'update',
    topicId: result.topic.id,
    serverId: result.topic.serverId,
    sessionName: result.topic.sessionName,
  }).catch(() => {});
  return c.json({ topic: result.topic });
});

recentTopicsRoutes.delete(`${RECENT_TOPICS_SUBPATH}/:id`, requireAuth(), async (c) => {
  const id = readId(c.req.param('id'));
  if (!id) return c.json({ deleted: false });
  const authority = await resolveDaemonCallerAuthority(c, { allowOwnerCrossServer: true });
  if (!authority.ok) return daemonScopeFailure(c, authority);

  const isSessionScopedParticipant =
    authority.kind === 'participant_daemon' && authority.claims.shareTarget.kind !== 'server';
  const restrictServerId = authority.kind === 'participant_daemon' ? authority.sourceServerId : undefined;
  const restrictSessionName = isSessionScopedParticipant ? authority.claims.sessionName : undefined;

  const result = await deleteRecentTopic(c.env.DB, {
    id,
    userId: authority.actorUserId,
    restrictServerId,
    restrictSessionName,
  });
  if (result.status === 'forbidden') {
    return c.json({ error: RECENT_TOPIC_ERRORS.FORBIDDEN }, 403);
  }
  if (result.deleted) {
    void globalTaskHub.notifyRecentTopicsUpdated(c.env.DB, authority.actorUserId, {
      action: 'delete',
      topicId: id,
    }).catch(() => {});
  }
  return c.json({ deleted: result.deleted });
});
