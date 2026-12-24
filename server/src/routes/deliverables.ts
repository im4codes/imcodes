import { Hono } from 'hono';
import {
  DELIVERABLE_ERRORS,
  DELIVERABLE_ITEM_KINDS,
  DELIVERABLE_LIMITS,
  DELIVERABLE_SCOPES,
  DELIVERABLE_SOURCES,
  classifyDeliverableMediaCategory,
  isDeliverableFilterCategory,
  isDeliverableItemKind,
  isDeliverableMediaCategory,
  isDeliverableScope,
  isDeliverableSource,
  isSafeDeliverableUrl,
  normalizeDeliverableTags,
  type DeliverableItemInput,
  type RecordDeliverableInput,
  type UpdateDeliverableInput,
} from '../../../shared/deliverables.js';
import type { Env } from '../env.js';
import {
  deleteDeliverable,
  getDeliverable,
  listDeliverables,
  recordDeliverable,
  updateDeliverable,
} from '../db/deliverables.js';
import { requireAuth } from '../security/authorization.js';
import { daemonScopeFailure, resolveDaemonCallerAuthority } from '../security/daemon-scope.js';

export const deliverablesRoutes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();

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

function readId(raw: string | undefined): string | null {
  const id = raw?.trim() ?? '';
  return id && id.length <= DELIVERABLE_LIMITS.MAX_ID_CHARS ? id : null;
}

function parseItems(
  raw: unknown,
): { ok: true; items: DeliverableItemInput[] } | { ok: false; detail: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, detail: 'items must be an array' };
  }
  if (raw.length === 0 || raw.length > DELIVERABLE_LIMITS.MAX_ITEMS_PER_DELIVERABLE) {
    return { ok: false, detail: `items count must be between 1 and ${DELIVERABLE_LIMITS.MAX_ITEMS_PER_DELIVERABLE}` };
  }
  const items: DeliverableItemInput[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, detail: 'each item must be an object' };
    }
    const obj = entry as Record<string, unknown>;
    if (!isDeliverableItemKind(obj.kind)) {
      return { ok: false, detail: 'invalid item kind' };
    }
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    if (!name || name.length > DELIVERABLE_LIMITS.MAX_ITEM_NAME_CHARS) {
      return { ok: false, detail: 'invalid item name' };
    }
    const noteRes = readOptionalBoundedString(obj.note, DELIVERABLE_LIMITS.MAX_ITEM_NOTE_CHARS);
    if (!noteRes.ok) return { ok: false, detail: 'invalid item note' };
    const serverIdRes = readOptionalBoundedString(obj.serverId, DELIVERABLE_LIMITS.MAX_ID_CHARS, true);
    if (!serverIdRes.ok) return { ok: false, detail: 'invalid item serverId' };
    const serverNameRes = readOptionalBoundedString(obj.serverName, DELIVERABLE_LIMITS.MAX_ITEM_NAME_CHARS, true);
    if (!serverNameRes.ok) return { ok: false, detail: 'invalid item serverName' };
    const mimeRes = readOptionalBoundedString(obj.mimeType, DELIVERABLE_LIMITS.MAX_MIME_TYPE_CHARS, true);
    if (!mimeRes.ok) return { ok: false, detail: 'invalid item mimeType' };

    let sizeBytes: number | null | undefined;
    if (obj.sizeBytes !== undefined) {
      if (obj.sizeBytes === null) {
        sizeBytes = null;
      } else if (typeof obj.sizeBytes === 'number' && Number.isSafeInteger(obj.sizeBytes) && obj.sizeBytes >= 0) {
        sizeBytes = obj.sizeBytes;
      } else {
        return { ok: false, detail: 'invalid item sizeBytes' };
      }
    }

    let targetPath: string | null = null;
    let cloudDocId: string | null = null;
    let targetUrl: string | null = null;

    if (obj.kind === DELIVERABLE_ITEM_KINDS.LOCAL_FILE || obj.kind === DELIVERABLE_ITEM_KINDS.LOCAL_DIR) {
      targetPath = typeof obj.targetPath === 'string' ? obj.targetPath.trim() : '';
      if (!targetPath || targetPath.length > DELIVERABLE_LIMITS.MAX_PATH_CHARS) {
        return { ok: false, detail: 'targetPath is required for local_file/local_dir' };
      }
    } else if (obj.kind === DELIVERABLE_ITEM_KINDS.CLOUD_DOC) {
      cloudDocId = typeof obj.cloudDocId === 'string' ? obj.cloudDocId.trim() : '';
      if (!cloudDocId || cloudDocId.length > DELIVERABLE_LIMITS.MAX_CLOUD_DOC_ID_CHARS) {
        return { ok: false, detail: 'cloudDocId is required for cloud_doc' };
      }
    } else if (obj.kind === DELIVERABLE_ITEM_KINDS.URL) {
      targetUrl = typeof obj.targetUrl === 'string' ? obj.targetUrl.trim() : '';
      if (!isSafeDeliverableUrl(targetUrl)) {
        return { ok: false, detail: 'targetUrl must be a valid http:// or https:// URL' };
      }
    }

    const mediaCategory = obj.mediaCategory !== undefined
      ? (isDeliverableMediaCategory(obj.mediaCategory) ? obj.mediaCategory : null)
      : classifyDeliverableMediaCategory(obj.kind, targetPath ?? name);
    if (!mediaCategory) return { ok: false, detail: 'invalid item mediaCategory' };

    items.push({
      kind: obj.kind,
      name,
      ...(noteRes.value !== undefined ? { note: noteRes.value ?? '' } : {}),
      ...(serverIdRes.value !== undefined ? { serverId: serverIdRes.value } : {}),
      ...(serverNameRes.value !== undefined ? { serverName: serverNameRes.value } : {}),
      targetPath,
      cloudDocId,
      targetUrl,
      mediaCategory,
      ...(mimeRes.value !== undefined ? { mimeType: mimeRes.value } : {}),
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    });
  }
  return { ok: true, items };
}

deliverablesRoutes.get('/deliverables', requireAuth(), async (c) => {
  const rawScope = c.req.query('scope')?.trim() || DELIVERABLE_SCOPES.ALL;
  if (!isDeliverableScope(rawScope)) {
    return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid scope' }, 400);
  }
  const serverId = c.req.query('serverId')?.trim() || undefined;
  const projectDir = c.req.query('projectDir')?.trim() || undefined;
  const sessionName = c.req.query('sessionName')?.trim() || undefined;
  const rawCategory = c.req.query('category')?.trim() || 'all';
  if (!isDeliverableFilterCategory(rawCategory)) {
    return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid category' }, 400);
  }
  const rawPinnedOnly = c.req.query('pinnedOnly')?.trim();
  if (rawPinnedOnly !== undefined && rawPinnedOnly !== '' && rawPinnedOnly !== 'true' && rawPinnedOnly !== 'false') {
    return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid pinnedOnly' }, 400);
  }
  const pinnedOnly = rawPinnedOnly === 'true';
  const query = c.req.query('q')?.trim() ?? '';
  if (
    query.length > DELIVERABLE_LIMITS.MAX_QUERY_CHARS
    || (serverId && serverId.length > DELIVERABLE_LIMITS.MAX_ID_CHARS)
    || (projectDir && projectDir.length > DELIVERABLE_LIMITS.MAX_PROJECT_DIR_CHARS)
    || (sessionName && sessionName.length > DELIVERABLE_LIMITS.MAX_SESSION_NAME_CHARS)
  ) {
    return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD }, 400);
  }

  const rawPage = c.req.query('page')?.trim();
  const page = rawPage ? Number(rawPage) : 1;
  const rawPageSize = c.req.query('pageSize')?.trim();
  const pageSize = rawPageSize ? Number(rawPageSize) : DELIVERABLE_LIMITS.DEFAULT_PAGE_SIZE;
  if (
    !Number.isSafeInteger(page) || page < 1
    || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > DELIVERABLE_LIMITS.MAX_PAGE_SIZE
  ) {
    return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid pagination' }, 400);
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
    return c.json({ error: DELIVERABLE_ERRORS.FORBIDDEN }, 403);
  }

  const result = await listDeliverables(c.env.DB, {
    userId: authority.actorUserId,
    scope: rawScope,
    serverId,
    projectDir,
    sessionName,
    category: rawCategory,
    pinnedOnly,
    query,
    page,
    pageSize,
    restrictServerId,
    restrictSessionName,
  });
  return c.json(result);
});

deliverablesRoutes.get('/deliverables/:id', requireAuth(), async (c) => {
  const id = readId(c.req.param('id'));
  if (!id) return c.json({ error: DELIVERABLE_ERRORS.NOT_FOUND }, 404);
  const authority = await resolveDaemonCallerAuthority(c, {
    allowOwnerCrossServer: true,
  });
  if (!authority.ok) return daemonScopeFailure(c, authority);

  const record = await getDeliverable(c.env.DB, { id, userId: authority.actorUserId });
  if (!record) return c.json({ error: DELIVERABLE_ERRORS.NOT_FOUND }, 404);
  if (authority.kind === 'participant_daemon') {
    if (record.serverId !== authority.sourceServerId) {
      return c.json({ error: DELIVERABLE_ERRORS.FORBIDDEN }, 403);
    }
    if (authority.claims.shareTarget.kind !== 'server' && record.sessionName !== authority.claims.sessionName) {
      return c.json({ error: DELIVERABLE_ERRORS.FORBIDDEN }, 403);
    }
  }
  return c.json({ deliverable: record });
});

deliverablesRoutes.post('/deliverables', requireAuth(), async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD }, 400);
  }

  const bodyServerIdRes = readOptionalBoundedString(body.serverId ?? c.req.query('serverId'), DELIVERABLE_LIMITS.MAX_ID_CHARS, true);
  if (!bodyServerIdRes.ok) return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid serverId' }, 400);
  const targetServerId = bodyServerIdRes.value ?? undefined;

  const authority = await resolveDaemonCallerAuthority(c, {
    targetServerId,
    allowOwnerCrossServer: true,
  });
  if (!authority.ok) return daemonScopeFailure(c, authority);

  const deliverableIdRes = readOptionalBoundedString(body.deliverableId, DELIVERABLE_LIMITS.MAX_ID_CHARS);
  if (!deliverableIdRes.ok) return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid deliverableId' }, 400);
  const deliverableId = deliverableIdRes.value || undefined;

  let title: string | undefined;
  if (body.title !== undefined) {
    if (typeof body.title !== 'string') return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid title' }, 400);
    const trimmed = body.title.trim();
    if (!trimmed || trimmed.length > DELIVERABLE_LIMITS.MAX_TITLE_CHARS) {
      return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid title' }, 400);
    }
    title = trimmed;
  } else if (!deliverableId) {
    return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'title is required' }, 400);
  }

  const summaryRes = readOptionalBoundedString(body.summary, DELIVERABLE_LIMITS.MAX_SUMMARY_CHARS);
  if (!summaryRes.ok) return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid summary' }, 400);

  let tags: string[] | undefined;
  if (body.tags !== undefined) {
    const normalized = normalizeDeliverableTags(body.tags);
    if (!normalized) return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid tags' }, 400);
    tags = normalized;
  }

  const dedupRes = readOptionalBoundedString(body.dedupKey, DELIVERABLE_LIMITS.MAX_DEDUP_KEY_CHARS);
  if (!dedupRes.ok) return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid dedupKey' }, 400);

  if (body.appendItems !== undefined && typeof body.appendItems !== 'boolean') {
    return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid appendItems' }, 400);
  }
  if (body.pinned !== undefined && typeof body.pinned !== 'boolean') {
    return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid pinned' }, 400);
  }

  let source = DELIVERABLE_SOURCES.MCP as RecordDeliverableInput['source'];
  if (body.source !== undefined) {
    if (!isDeliverableSource(body.source)) {
      return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid source' }, 400);
    }
    source = body.source;
  }

  const serverNameRes = readOptionalBoundedString(body.serverName, DELIVERABLE_LIMITS.MAX_ITEM_NAME_CHARS, true);
  if (!serverNameRes.ok) return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid serverName' }, 400);
  const sessionNameRes = readOptionalBoundedString(body.sessionName, DELIVERABLE_LIMITS.MAX_SESSION_NAME_CHARS, true);
  if (!sessionNameRes.ok) return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid sessionName' }, 400);
  const projectNameRes = readOptionalBoundedString(body.projectName, DELIVERABLE_LIMITS.MAX_PROJECT_NAME_CHARS, true);
  if (!projectNameRes.ok) return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid projectName' }, 400);
  const projectDirRes = readOptionalBoundedString(body.projectDir, DELIVERABLE_LIMITS.MAX_PROJECT_DIR_CHARS, true);
  if (!projectDirRes.ok) return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid projectDir' }, 400);
  const eventIdRes = readOptionalBoundedString(body.sourceEventId, DELIVERABLE_LIMITS.MAX_EVENT_ID_CHARS, true);
  if (!eventIdRes.ok) return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid sourceEventId' }, 400);

  let sourceEventTs: number | null | undefined;
  if (body.sourceEventTs !== undefined) {
    if (body.sourceEventTs === null) {
      sourceEventTs = null;
    } else if (typeof body.sourceEventTs === 'number' && Number.isSafeInteger(body.sourceEventTs) && body.sourceEventTs >= 0) {
      sourceEventTs = body.sourceEventTs;
    } else {
      return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid sourceEventTs' }, 400);
    }
  }

  let items: DeliverableItemInput[] | undefined;
  if (body.items !== undefined) {
    const parsedItems = parseItems(body.items);
    if (!parsedItems.ok) {
      return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: parsedItems.detail }, 400);
    }
    items = parsedItems.items;
  } else if (!deliverableId) {
    return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'items are required' }, 400);
  }

  let restrictServerId: string | undefined;
  let restrictSessionName: string | undefined;
  let effectiveServerId = bodyServerIdRes.value;
  let effectiveSessionName = sessionNameRes.value;

  if (authority.kind === 'participant_daemon') {
    restrictServerId = authority.sourceServerId;
    if (effectiveServerId && effectiveServerId !== authority.sourceServerId) {
      return c.json({ error: DELIVERABLE_ERRORS.FORBIDDEN }, 403);
    }
    effectiveServerId = authority.sourceServerId;
    if (authority.claims.shareTarget.kind !== 'server') {
      restrictSessionName = authority.claims.sessionName;
      if (effectiveSessionName && effectiveSessionName !== authority.claims.sessionName) {
        return c.json({ error: DELIVERABLE_ERRORS.FORBIDDEN }, 403);
      }
      effectiveSessionName = authority.claims.sessionName;
    }
    if (items?.some((it) => it.serverId && it.serverId !== authority.sourceServerId)) {
      return c.json({ error: DELIVERABLE_ERRORS.FORBIDDEN }, 403);
    }
  }

  const input: RecordDeliverableInput = {
    ...(deliverableId ? { deliverableId } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(summaryRes.value !== undefined ? { summary: summaryRes.value ?? '' } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(dedupRes.value ? { dedupKey: dedupRes.value } : {}),
    ...(body.appendItems !== undefined ? { appendItems: body.appendItems } : {}),
    ...(body.pinned !== undefined ? { pinned: body.pinned } : {}),
    source,
    ...(effectiveServerId !== undefined ? { serverId: effectiveServerId } : {}),
    ...(serverNameRes.value !== undefined ? { serverName: serverNameRes.value } : {}),
    ...(effectiveSessionName !== undefined ? { sessionName: effectiveSessionName } : {}),
    ...(projectNameRes.value !== undefined ? { projectName: projectNameRes.value } : {}),
    ...(projectDirRes.value !== undefined ? { projectDir: projectDirRes.value } : {}),
    ...(eventIdRes.value !== undefined ? { sourceEventId: eventIdRes.value } : {}),
    ...(sourceEventTs !== undefined ? { sourceEventTs } : {}),
    ...(items !== undefined ? { items } : {}),
  };

  const result = await recordDeliverable(c.env.DB, {
    userId: authority.actorUserId,
    input,
    restrictServerId,
    restrictSessionName,
  });
  if (result.status === 'not_found') return c.json({ error: DELIVERABLE_ERRORS.NOT_FOUND }, 404);
  if (result.status === 'forbidden') return c.json({ error: DELIVERABLE_ERRORS.FORBIDDEN }, 403);
  if (result.status === 'invalid') {
    return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: result.message }, 400);
  }
  return c.json({ deliverable: result.deliverable, created: result.created }, result.created ? 201 : 200);
});

deliverablesRoutes.patch('/deliverables/:id', requireAuth(), async (c) => {
  const id = readId(c.req.param('id'));
  if (!id) return c.json({ error: DELIVERABLE_ERRORS.NOT_FOUND }, 404);
  const authority = await resolveDaemonCallerAuthority(c, {
    allowOwnerCrossServer: true,
  });
  if (!authority.ok) return daemonScopeFailure(c, authority);

  const existing = await getDeliverable(c.env.DB, { id, userId: authority.actorUserId });
  if (!existing) return c.json({ error: DELIVERABLE_ERRORS.NOT_FOUND }, 404);
  if (authority.kind === 'participant_daemon') {
    if (existing.serverId !== authority.sourceServerId) {
      return c.json({ error: DELIVERABLE_ERRORS.FORBIDDEN }, 403);
    }
    if (authority.claims.shareTarget.kind !== 'server' && existing.sessionName !== authority.claims.sessionName) {
      return c.json({ error: DELIVERABLE_ERRORS.FORBIDDEN }, 403);
    }
  }

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD }, 400);
  }

  const patch: UpdateDeliverableInput = {};
  if (body.title !== undefined) {
    if (typeof body.title !== 'string') return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid title' }, 400);
    const trimmed = body.title.trim();
    if (!trimmed || trimmed.length > DELIVERABLE_LIMITS.MAX_TITLE_CHARS) {
      return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid title' }, 400);
    }
    patch.title = trimmed;
  }
  if (body.summary !== undefined) {
    const res = readOptionalBoundedString(body.summary, DELIVERABLE_LIMITS.MAX_SUMMARY_CHARS);
    if (!res.ok) return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid summary' }, 400);
    patch.summary = res.value ?? '';
  }
  if (body.tags !== undefined) {
    const normalized = normalizeDeliverableTags(body.tags);
    if (!normalized) return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid tags' }, 400);
    patch.tags = normalized;
  }
  if (body.pinned !== undefined) {
    if (typeof body.pinned !== 'boolean') return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid pinned' }, 400);
    patch.pinned = body.pinned;
  }
  if (body.sourceEventId !== undefined) {
    const res = readOptionalBoundedString(body.sourceEventId, DELIVERABLE_LIMITS.MAX_EVENT_ID_CHARS, true);
    if (!res.ok) return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid sourceEventId' }, 400);
    patch.sourceEventId = res.value ?? null;
  }
  if (body.sourceEventTs !== undefined) {
    if (body.sourceEventTs === null) {
      patch.sourceEventTs = null;
    } else if (typeof body.sourceEventTs === 'number' && Number.isSafeInteger(body.sourceEventTs) && body.sourceEventTs >= 0) {
      patch.sourceEventTs = body.sourceEventTs;
    } else {
      return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: 'invalid sourceEventTs' }, 400);
    }
  }
  if (body.items !== undefined) {
    const parsedItems = parseItems(body.items);
    if (!parsedItems.ok) {
      return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: parsedItems.detail }, 400);
    }
    if (authority.kind === 'participant_daemon' && parsedItems.items.some((it) => it.serverId && it.serverId !== authority.sourceServerId)) {
      return c.json({ error: DELIVERABLE_ERRORS.FORBIDDEN }, 403);
    }
    patch.items = parsedItems.items;
  }

  const result = await updateDeliverable(c.env.DB, {
    id,
    userId: authority.actorUserId,
    patch,
  });
  if (result.status === 'not_found') return c.json({ error: DELIVERABLE_ERRORS.NOT_FOUND }, 404);
  if (result.status === 'invalid') {
    return c.json({ error: DELIVERABLE_ERRORS.INVALID_PAYLOAD, detail: result.message }, 400);
  }
  return c.json({ deliverable: result.deliverable });
});

deliverablesRoutes.delete('/deliverables/:id', requireAuth(), async (c) => {
  const id = readId(c.req.param('id'));
  if (!id) return c.json({ deleted: false });
  const authority = await resolveDaemonCallerAuthority(c, {
    allowOwnerCrossServer: true,
  });
  if (!authority.ok) return daemonScopeFailure(c, authority);

  if (authority.kind === 'participant_daemon') {
    const existing = await getDeliverable(c.env.DB, { id, userId: authority.actorUserId });
    if (!existing) return c.json({ deleted: false });
    if (
      existing.serverId !== authority.sourceServerId
      || (authority.claims.shareTarget.kind !== 'server' && existing.sessionName !== authority.claims.sessionName)
    ) {
      return c.json({ error: DELIVERABLE_ERRORS.FORBIDDEN }, 403);
    }
  }

  const deleted = await deleteDeliverable(c.env.DB, { id, userId: authority.actorUserId });
  return c.json({ deleted });
});
