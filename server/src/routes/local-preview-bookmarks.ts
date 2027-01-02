/**
 * Atomic per-user local web preview bookmarks endpoint (`/api/local-preview-bookmarks`).
 *
 * Reuses `user_preferences` (`LOCAL_PREVIEW_BOOKMARKS_PREF_KEY`) with per-user
 * in-process + PostgreSQL advisory transaction locking (zero new DB tables),
 * participant-turn denial, tunnel server access checks, serverNameSnapshot
 * backfill, and instant `user_pref.changed` browser broadcasts across pods.
 */

import { Hono, type Context } from 'hono';
import type { Env } from '../env.js';
import type { Database } from '../db/client.js';
import { getUserPref, setUserPref } from '../db/queries.js';
import { requireAuth } from '../security/authorization.js';
import {
  daemonScopeFailure,
  resolveDaemonCallerAuthority,
  type DaemonCallerAuthority,
} from '../security/daemon-scope.js';
import { SHARED_HOST_SCOPE_FORBIDDEN_REASON } from '../../../shared/shared-machine-authority.js';
import {
  LOCAL_PREVIEW_BOOKMARK_ERRORS,
  LOCAL_PREVIEW_BOOKMARKS_LIMITS,
  LOCAL_PREVIEW_BOOKMARKS_MANAGED_SUBPATH,
  LOCAL_PREVIEW_BOOKMARKS_PREF_KEY,
  deleteLocalPreviewBookmark,
  emptyLocalPreviewBookmarkStore,
  makeLocalPreviewBookmarkTargetKey,
  normalizeLocalPreviewBookmarkId,
  normalizeLocalPreviewBookmarkManagedAppId,
  normalizeLocalPreviewBookmarkPath,
  normalizeLocalPreviewBookmarkServerId,
  normalizeLocalPreviewBookmarkStore,
  updateLocalPreviewBookmarkMetadata,
  upsertLocalPreviewBookmark,
  type LocalPreviewBookmark,
  type LocalPreviewBookmarkStore,
} from '../../../shared/local-preview-bookmarks.js';
import { parseTcpTunnelPort } from '../../../shared/local-tcp-tunnel.js';
import { resolveStandardServerTunnelAccess } from './share-http-auth.js';
import { broadcastUserPrefChangedToBrowsers } from '../util/supervision-defaults-sync.js';
import { daemonPodRebalancer } from '../ws/daemon-pod-rebalance.js';

type BookmarksAppEnv = {
  Bindings: Env;
  Variables: {
    userId: string;
    daemonCallerAuthority?: Extract<DaemonCallerAuthority, { ok: true }>;
  };
};

export const localPreviewBookmarksRoutes = new Hono<BookmarksAppEnv>();

localPreviewBookmarksRoutes.use('/*', requireAuth());
localPreviewBookmarksRoutes.use('/*', async (c, next) => {
  const authority = await resolveDaemonCallerAuthority(c, { denyParticipant: true });
  if (!authority.ok) return daemonScopeFailure(c, authority);
  c.set('daemonCallerAuthority', authority);
  await next();
  return;
});

const ownerBookmarkQueues = new Map<string, Promise<unknown>>();

function runKeyedSerial<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const key = userId.trim() || userId;
  const previous = ownerBookmarkQueues.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(fn);
  ownerBookmarkQueues.set(key, next);
  return next.finally(() => {
    if (ownerBookmarkQueues.get(key) === next) {
      ownerBookmarkQueues.delete(key);
    }
  });
}

async function withOwnerBookmarksTransaction<T>(
  db: Database,
  userId: string,
  fn: (tx: Database) => Promise<T>,
): Promise<T> {
  return runKeyedSerial(userId, async () => {
    if (typeof db.transaction !== 'function') {
      return fn(db);
    }
    return db.transaction(async (tx) => {
      const scopedDb = tx && typeof tx.queryOne === 'function' ? tx : db;
      try {
        await scopedDb.queryOne(
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [JSON.stringify([userId, LOCAL_PREVIEW_BOOKMARKS_PREF_KEY])],
        );
      } catch {
        // Non-Postgres or mock DB without pg_advisory_xact_lock relies on in-process queue + tx.
      }
      return fn(scopedDb);
    });
  });
}

export async function readLocalPreviewBookmarkStore(
  db: Database,
  userId: string,
): Promise<LocalPreviewBookmarkStore> {
  const raw = await getUserPref(db, userId, LOCAL_PREVIEW_BOOKMARKS_PREF_KEY);
  if (!raw) return emptyLocalPreviewBookmarkStore();
  try {
    return normalizeLocalPreviewBookmarkStore(JSON.parse(raw));
  } catch {
    return emptyLocalPreviewBookmarkStore();
  }
}

async function lookupServerName(db: Database, serverId: string): Promise<string | null> {
  try {
    const row = await db.queryOne<{ name: string | null }>(
      'SELECT name FROM servers WHERE id = $1',
      [serverId],
    );
    const trimmed = typeof row?.name === 'string' ? row.name.trim() : '';
    return trimmed || null;
  } catch {
    return null;
  }
}

async function publishBookmarkStoreUpdate(
  db: Database,
  userId: string,
  store: LocalPreviewBookmarkStore,
): Promise<void> {
  broadcastUserPrefChangedToBrowsers(
    userId,
    LOCAL_PREVIEW_BOOKMARKS_PREF_KEY,
    store,
    store.revision,
  );
  if (typeof daemonPodRebalancer.publishSupervisionDefaultsPush === 'function') {
    await daemonPodRebalancer.publishSupervisionDefaultsPush(db, {
      userId,
      serverIds: [],
      broadcastLocalPreviewBookmarksPref: true,
    }).catch(() => false);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function scopeBookmarksForCaller(
  items: LocalPreviewBookmark[],
  authority: Extract<DaemonCallerAuthority, { ok: true }> | undefined,
): LocalPreviewBookmark[] {
  if (authority?.kind === 'owner_daemon' && authority.restrictedSharedHost) {
    return items.filter((item) => item.serverId === authority.sourceServerId);
  }
  return items;
}

/** GET /api/local-preview-bookmarks?serverId=... */
localPreviewBookmarksRoutes.get('/', async (c) => {
  const userId = c.get('userId' as never) as string;
  const authority = c.get('daemonCallerAuthority');
  const rawServerId = c.req.query('serverId');
  const filterServerId = rawServerId !== undefined ? normalizeLocalPreviewBookmarkServerId(rawServerId) : null;
  if (rawServerId !== undefined && !filterServerId) {
    return c.json({ error: 'invalid_server_id' }, 400);
  }
  if (authority?.kind === 'owner_daemon' && authority.restrictedSharedHost) {
    if (filterServerId && filterServerId !== authority.sourceServerId) {
      return c.json({ error: 'forbidden', reason: SHARED_HOST_SCOPE_FORBIDDEN_REASON }, 403);
    }
  }

  const store = await readLocalPreviewBookmarkStore(c.env.DB, userId);
  const scopedItems = scopeBookmarksForCaller(store.items, authority);
  const bookmarks = filterServerId
    ? scopedItems.filter((item) => item.serverId === filterServerId)
    : scopedItems;

  return c.json({ ok: true, bookmarks, revision: store.revision });
});

async function handleUpsert(
  c: Context<BookmarksAppEnv>,
  options: { requireManagedContract: boolean },
): Promise<Response> {
  const userId = c.get('userId' as never) as string;
  const authority = c.get('daemonCallerAuthority');

  let body: Record<string, unknown>;
  try {
    const parsed = await c.req.json();
    if (!isPlainRecord(parsed)) return c.json({ error: 'invalid_payload' }, 400);
    body = parsed;
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  const explicitId = body.id !== undefined ? normalizeLocalPreviewBookmarkId(body.id) : undefined;
  if (body.id !== undefined && !explicitId) {
    return c.json({ error: 'invalid_id' }, 400);
  }

  const rawServerId = body.serverId !== undefined
    ? body.serverId
    : (authority?.kind === 'owner_daemon' ? authority.sourceServerId : undefined);
  const serverId = normalizeLocalPreviewBookmarkServerId(rawServerId);
  if (!serverId) {
    return c.json({ error: 'invalid_server_id' }, 400);
  }

  if (authority?.kind === 'owner_daemon' && authority.restrictedSharedHost && serverId !== authority.sourceServerId) {
    return c.json({ error: 'forbidden', reason: SHARED_HOST_SCOPE_FORBIDDEN_REASON }, 403);
  }

  const port = parseTcpTunnelPort(body.port);
  if (port === null) {
    return c.json({ error: 'invalid_port' }, 400);
  }

  const title = body.title !== undefined
    ? (typeof body.title === 'string' ? body.title : null)
    : undefined;
  if (title === null) {
    return c.json({ error: 'invalid_title' }, 400);
  }
  const hasExplicitPath = body.path !== undefined;
  if (hasExplicitPath && typeof body.path !== 'string') {
    return c.json({ error: 'invalid_path' }, 400);
  }
  const pinned = body.pinned !== undefined
    ? (typeof body.pinned === 'boolean' ? body.pinned : null)
    : undefined;
  if (pinned === null) {
    return c.json({ error: 'invalid_pinned' }, 400);
  }
  let managedAppId: string | null | undefined;
  if (body.managedAppId === null) {
    if (options.requireManagedContract) {
      return c.json({ error: LOCAL_PREVIEW_BOOKMARK_ERRORS.INVALID_MANAGED_APP_ID }, 400);
    }
    managedAppId = null;
  } else if (body.managedAppId !== undefined) {
    const cleanManagedAppId = normalizeLocalPreviewBookmarkManagedAppId(body.managedAppId);
    if (!cleanManagedAppId) {
      return c.json({ error: LOCAL_PREVIEW_BOOKMARK_ERRORS.INVALID_MANAGED_APP_ID }, 400);
    }
    managedAppId = cleanManagedAppId;
  } else if (options.requireManagedContract) {
    return c.json({ error: LOCAL_PREVIEW_BOOKMARK_ERRORS.INVALID_MANAGED_APP_ID }, 400);
  }
  let expectedManagedAppId: string | undefined;
  if (body.expectedManagedAppId !== undefined) {
    const cleanExpectedManagedAppId = normalizeLocalPreviewBookmarkManagedAppId(body.expectedManagedAppId);
    if (!cleanExpectedManagedAppId) {
      return c.json({ error: LOCAL_PREVIEW_BOOKMARK_ERRORS.INVALID_MANAGED_APP_ID }, 400);
    }
    expectedManagedAppId = cleanExpectedManagedAppId;
  } else if (options.requireManagedContract && typeof managedAppId === 'string') {
    expectedManagedAppId = managedAppId;
  }
  const hasExpectedUpdatedAt = body.expectedUpdatedAt !== undefined;
  const expectedUpdatedAt = hasExpectedUpdatedAt
    ? (typeof body.expectedUpdatedAt === 'number' && Number.isFinite(body.expectedUpdatedAt) && body.expectedUpdatedAt >= 0
      ? Math.trunc(body.expectedUpdatedAt)
      : null)
    : undefined;
  if (expectedUpdatedAt === null) {
    return c.json({ error: 'invalid_expected_updated_at' }, 400);
  }

  const path = normalizeLocalPreviewBookmarkPath(body.path);
  const targetKey = makeLocalPreviewBookmarkTargetKey(serverId, port, path);

  const txOutcome = await withOwnerBookmarksTransaction(c.env.DB, userId, async (tx) => {
    const current = await readLocalPreviewBookmarkStore(tx, userId);
    const existingById = explicitId ? current.items.find((item) => item.id === explicitId) : undefined;

    if (authority?.kind === 'owner_daemon' && authority.restrictedSharedHost && existingById && existingById.serverId !== authority.sourceServerId) {
      return {
        ok: false as const,
        status: 403,
        body: { error: LOCAL_PREVIEW_BOOKMARK_ERRORS.FORBIDDEN, reason: SHARED_HOST_SCOPE_FORBIDDEN_REASON },
      };
    }

    if (explicitId && expectedManagedAppId !== undefined) {
      if (!existingById) {
        return {
          ok: false as const,
          status: 404,
          body: { error: LOCAL_PREVIEW_BOOKMARK_ERRORS.NOT_FOUND },
        };
      }
      if (existingById.serverId !== serverId || existingById.managedAppId !== expectedManagedAppId) {
        return {
          ok: false as const,
          status: 409,
          body: {
            error: LOCAL_PREVIEW_BOOKMARK_ERRORS.CONFLICT,
            bookmark: existingById,
          },
        };
      }
    }

    if (explicitId && expectedUpdatedAt !== undefined) {
      if (!existingById) {
        return {
          ok: false as const,
          status: 404,
          body: { error: LOCAL_PREVIEW_BOOKMARK_ERRORS.NOT_FOUND },
        };
      }
      if (existingById.updatedAt !== expectedUpdatedAt) {
        return {
          ok: false as const,
          status: 409,
          body: {
            error: LOCAL_PREVIEW_BOOKMARK_ERRORS.CONFLICT,
            bookmark: existingById,
          },
        };
      }
    }

    // Offline/removed-server exemption applies strictly to human metadata edits
    // (title / pinned) where the full target triple (serverId, port, path) is unchanged.
    const isUnchangedTargetHumanEdit = authority?.kind !== 'owner_daemon'
      && Boolean(existingById)
      && existingById!.serverId === serverId
      && existingById!.port === port
      && existingById!.path === path;

    let serverNameSnapshot = existingById?.serverId === serverId ? existingById.serverNameSnapshot : undefined;
    if (!isUnchangedTargetHumanEdit) {
      const access = await resolveStandardServerTunnelAccess(tx, { serverId, userId });
      if (!access.ok) {
        const status = access.reason === 'server_not_found' ? 404 : 403;
        return {
          ok: false as const,
          status,
          body: {
            error: access.reason === 'controlled_node_denied'
              ? LOCAL_PREVIEW_BOOKMARK_ERRORS.CONTROLLED_NODE_DENIED
              : LOCAL_PREVIEW_BOOKMARK_ERRORS.FORBIDDEN,
            reason: access.reason,
          },
        };
      }
    }

    const lookedUpName = await lookupServerName(tx, serverId);
    if (lookedUpName) {
      serverNameSnapshot = lookedUpName;
    } else if (!serverNameSnapshot) {
      const existingSameTarget = current.items.find(
        (item) => makeLocalPreviewBookmarkTargetKey(item.serverId, item.port, item.path) === targetKey,
      );
      serverNameSnapshot = existingSameTarget?.serverNameSnapshot || serverId;
    }

    const upserted = upsertLocalPreviewBookmark(current, {
      ...(explicitId ? { id: explicitId } : {}),
      ...(title !== undefined ? { title } : {}),
      serverId,
      serverNameSnapshot,
      port,
      ...(hasExplicitPath ? { path } : {}),
      ...(pinned !== undefined ? { pinned } : {}),
      ...(managedAppId !== undefined ? { managedAppId } : {}),
      ...(expectedManagedAppId !== undefined ? { expectedManagedAppId } : {}),
    });
    if (!upserted.ok) {
      const isConflict = upserted.error === LOCAL_PREVIEW_BOOKMARK_ERRORS.CONFLICT;
      const isNotFound = upserted.error === LOCAL_PREVIEW_BOOKMARK_ERRORS.NOT_FOUND;
      const existingConflict = isConflict
        ? (current.items.find(
          (item) => makeLocalPreviewBookmarkTargetKey(item.serverId, item.port, item.path) === targetKey,
        ) ?? (explicitId ? current.items.find((item) => item.id === explicitId) : undefined))
        : undefined;
      return {
        ok: false as const,
        status: isNotFound ? 404 : (isConflict ? 409 : 400),
        body: {
          error: upserted.error,
          ...(existingConflict ? { bookmark: existingConflict } : {}),
        },
      };
    }

    const serialized = JSON.stringify(upserted.store);
    if (Buffer.byteLength(serialized, 'utf8') > LOCAL_PREVIEW_BOOKMARKS_LIMITS.MAX_STORAGE_BYTES) {
      return {
        ok: false as const,
        status: 400,
        body: { error: LOCAL_PREVIEW_BOOKMARK_ERRORS.PAYLOAD_TOO_LARGE },
      };
    }

    await setUserPref(tx, userId, LOCAL_PREVIEW_BOOKMARKS_PREF_KEY, serialized);
    return {
      ok: true as const,
      bookmark: upserted.bookmark,
      store: upserted.store,
    };
  });

  if (!txOutcome.ok) {
    return c.json(txOutcome.body, txOutcome.status as 400 | 403 | 404 | 409);
  }

  await publishBookmarkStoreUpdate(c.env.DB, userId, txOutcome.store);
  return c.json({
    ok: true,
    bookmark: txOutcome.bookmark,
    bookmarks: scopeBookmarksForCaller(txOutcome.store.items, authority),
    revision: txOutcome.store.revision,
  });
}

/** POST /api/local-preview-bookmarks */
localPreviewBookmarksRoutes.post('/', (c) => handleUpsert(c, { requireManagedContract: false }));

/**
 * POST /api/local-preview-bookmarks/managed
 * Dedicated route for daemon-managed Mini-Apps bookmark sync so older servers
 * reject the request instead of mutating unlinked manual bookmarks.
 */
localPreviewBookmarksRoutes.post(
  LOCAL_PREVIEW_BOOKMARKS_MANAGED_SUBPATH,
  (c) => handleUpsert(c, { requireManagedContract: true }),
);

/** PATCH /api/local-preview-bookmarks/:id — atomic metadata update (`pinned` and/or `managedAppId`). */
localPreviewBookmarksRoutes.patch('/:id', async (c) => {
  const userId = c.get('userId' as never) as string;
  const authority = c.get('daemonCallerAuthority');
  const id = normalizeLocalPreviewBookmarkId(c.req.param('id'));
  if (!id) {
    return c.json({ error: 'invalid_id' }, 400);
  }

  let body: Record<string, unknown>;
  try {
    const parsed = await c.req.json();
    if (!isPlainRecord(parsed)) return c.json({ error: 'invalid_payload' }, 400);
    body = parsed;
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  const hasPinned = body.pinned !== undefined;
  if (hasPinned && typeof body.pinned !== 'boolean') {
    return c.json({ error: 'invalid_pinned' }, 400);
  }
  const hasManagedAppId = Object.prototype.hasOwnProperty.call(body, 'managedAppId') && body.managedAppId !== undefined;
  let managedAppIdPatch: string | null | undefined;
  if (body.managedAppId === null) {
    managedAppIdPatch = null;
  } else if (body.managedAppId !== undefined) {
    const cleanManagedAppId = normalizeLocalPreviewBookmarkManagedAppId(body.managedAppId);
    if (!cleanManagedAppId) {
      return c.json({ error: LOCAL_PREVIEW_BOOKMARK_ERRORS.INVALID_MANAGED_APP_ID }, 400);
    }
    managedAppIdPatch = cleanManagedAppId;
  }
  if (!hasPinned && !hasManagedAppId) {
    return c.json({ error: 'invalid_payload' }, 400);
  }

  const txOutcome = await withOwnerBookmarksTransaction(c.env.DB, userId, async (tx) => {
    const current = await readLocalPreviewBookmarkStore(tx, userId);
    const existing = current.items.find((item) => item.id === id);
    if (!existing) {
      return {
        ok: false as const,
        status: 404,
        body: { error: LOCAL_PREVIEW_BOOKMARK_ERRORS.NOT_FOUND },
      };
    }
    if (authority?.kind === 'owner_daemon' && authority.restrictedSharedHost && existing.serverId !== authority.sourceServerId) {
      return {
        ok: false as const,
        status: 403,
        body: { error: LOCAL_PREVIEW_BOOKMARK_ERRORS.FORBIDDEN, reason: SHARED_HOST_SCOPE_FORBIDDEN_REASON },
      };
    }

    const updated = updateLocalPreviewBookmarkMetadata(current, id, {
      ...(hasPinned ? { pinned: body.pinned as boolean } : {}),
      ...(hasManagedAppId ? { managedAppId: managedAppIdPatch } : {}),
    });
    if (!updated.ok) {
      const status = updated.error === LOCAL_PREVIEW_BOOKMARK_ERRORS.CONFLICT
        ? 409
        : (updated.error === LOCAL_PREVIEW_BOOKMARK_ERRORS.INVALID_MANAGED_APP_ID ? 400 : 404);
      return {
        ok: false as const,
        status,
        body: { error: updated.error },
      };
    }
    await setUserPref(tx, userId, LOCAL_PREVIEW_BOOKMARKS_PREF_KEY, JSON.stringify(updated.store));
    return {
      ok: true as const,
      bookmark: updated.bookmark,
      store: updated.store,
    };
  });

  if (!txOutcome.ok) {
    return c.json(txOutcome.body, txOutcome.status as 400 | 403 | 404 | 409);
  }

  await publishBookmarkStoreUpdate(c.env.DB, userId, txOutcome.store);
  return c.json({
    ok: true,
    bookmark: txOutcome.bookmark,
    bookmarks: scopeBookmarksForCaller(txOutcome.store.items, authority),
    revision: txOutcome.store.revision,
  });
});

async function handleDelete(
  c: {
    get: (key: string) => unknown;
    env: Env;
    json: (data: unknown, status?: number) => Response;
  },
  selector: {
    id?: unknown;
    serverId?: unknown;
    port?: unknown;
    path?: unknown;
    expectedManagedAppId?: unknown;
    expectedServerId?: unknown;
  },
  options: { requireManagedOwner?: boolean } = {},
): Promise<Response> {
  const userId = c.get('userId') as string;
  const authority = c.get('daemonCallerAuthority') as Extract<DaemonCallerAuthority, { ok: true }> | undefined;

  const id = selector.id !== undefined ? normalizeLocalPreviewBookmarkId(selector.id) : undefined;
  if (selector.id !== undefined && !id) {
    return c.json({ error: 'invalid_id' }, 400);
  }
  const expectedManagedAppId = selector.expectedManagedAppId !== undefined
    ? normalizeLocalPreviewBookmarkManagedAppId(selector.expectedManagedAppId)
    : undefined;
  if (selector.expectedManagedAppId !== undefined && !expectedManagedAppId) {
    return c.json({ error: LOCAL_PREVIEW_BOOKMARK_ERRORS.INVALID_MANAGED_APP_ID }, 400);
  }
  if (options.requireManagedOwner && !expectedManagedAppId) {
    return c.json({ error: LOCAL_PREVIEW_BOOKMARK_ERRORS.INVALID_MANAGED_APP_ID }, 400);
  }

  let expectedServerId: string | undefined;
  if (selector.expectedServerId !== undefined) {
    const cleanExpectedServerId = normalizeLocalPreviewBookmarkServerId(selector.expectedServerId);
    if (!cleanExpectedServerId) {
      return c.json({ error: LOCAL_PREVIEW_BOOKMARK_ERRORS.INVALID_SERVER_ID }, 400);
    }
    expectedServerId = cleanExpectedServerId;
  }
  // Bind managed deletes to the authenticated owner daemon's source serverId so
  // uninstalling an app on srv-1 can never delete a bookmark already moved to srv-2.
  if (authority?.kind === 'owner_daemon' && (options.requireManagedOwner || expectedManagedAppId)) {
    if (expectedServerId && expectedServerId !== authority.sourceServerId) {
      return c.json({ error: LOCAL_PREVIEW_BOOKMARK_ERRORS.FORBIDDEN, reason: SHARED_HOST_SCOPE_FORBIDDEN_REASON }, 403);
    }
    expectedServerId = authority.sourceServerId;
  } else if (options.requireManagedOwner && !expectedServerId) {
    return c.json({ error: LOCAL_PREVIEW_BOOKMARK_ERRORS.INVALID_SERVER_ID }, 400);
  }

  const rawServerId = selector.serverId !== undefined
    ? selector.serverId
    : (!id && authority?.kind === 'owner_daemon' ? authority.sourceServerId : undefined);
  const serverId = rawServerId !== undefined ? normalizeLocalPreviewBookmarkServerId(rawServerId) : undefined;
  const port = selector.port !== undefined ? parseTcpTunnelPort(selector.port) : undefined;

  if (!id && (!serverId || port === null || port === undefined)) {
    return c.json({ error: 'invalid_selector' }, 400);
  }
  if (authority?.kind === 'owner_daemon' && authority.restrictedSharedHost && serverId && serverId !== authority.sourceServerId) {
    return c.json({ error: 'forbidden', reason: SHARED_HOST_SCOPE_FORBIDDEN_REASON }, 403);
  }

  const txOutcome = await withOwnerBookmarksTransaction(c.env.DB, userId, async (tx) => {
    const current = await readLocalPreviewBookmarkStore(tx, userId);
    if (authority?.kind === 'owner_daemon' && authority.restrictedSharedHost && id) {
      const target = current.items.find((item) => item.id === id);
      if (target && target.serverId !== authority.sourceServerId) {
        return { ok: false as const, status: 403, body: { error: 'forbidden', reason: SHARED_HOST_SCOPE_FORBIDDEN_REASON } };
      }
    }

    const res = deleteLocalPreviewBookmark(current, {
      ...(id ? { id } : {}),
      ...(serverId ? { serverId } : {}),
      ...(port !== null && port !== undefined ? { port } : {}),
      ...(typeof selector.path === 'string' ? { path: selector.path } : {}),
      ...(expectedManagedAppId ? { expectedManagedAppId } : {}),
      ...(expectedServerId ? { expectedServerId } : {}),
    });
    if (!res.ok) {
      return { ok: false as const, status: 400, body: { error: res.error } };
    }
    if (res.deleted) {
      await setUserPref(tx, userId, LOCAL_PREVIEW_BOOKMARKS_PREF_KEY, JSON.stringify(res.store));
    }
    return { ok: true as const, deleted: res.deleted, store: res.store };
  });

  if (!txOutcome.ok) {
    return c.json(txOutcome.body, txOutcome.status as 400 | 403);
  }

  if (txOutcome.deleted) {
    await publishBookmarkStoreUpdate(c.env.DB, userId, txOutcome.store);
  }

  return c.json({
    ok: true,
    deleted: txOutcome.deleted,
    bookmarks: scopeBookmarksForCaller(txOutcome.store.items, authority),
    revision: txOutcome.store.revision,
  });
}

/**
 * DELETE /api/local-preview-bookmarks/managed/:id
 * Dedicated managed-app delete route enforcing `(id, serverId, expectedManagedAppId)`
 * atomically so older servers reject rather than performing an unguarded delete.
 */
localPreviewBookmarksRoutes.delete(`${LOCAL_PREVIEW_BOOKMARKS_MANAGED_SUBPATH}/:id`, async (c) => {
  const queryExpectedApp = c.req.query('expectedManagedAppId');
  const queryExpectedServer = c.req.query('expectedServerId');
  return handleDelete(
    c as never,
    {
      id: c.req.param('id'),
      ...(queryExpectedApp !== undefined ? { expectedManagedAppId: queryExpectedApp } : {}),
      ...(queryExpectedServer !== undefined ? { expectedServerId: queryExpectedServer } : {}),
    },
    { requireManagedOwner: true },
  );
});

/** DELETE /api/local-preview-bookmarks/:id */
localPreviewBookmarksRoutes.delete('/:id', async (c) => {
  const queryExpectedApp = c.req.query('expectedManagedAppId');
  const queryExpectedServer = c.req.query('expectedServerId');
  return handleDelete(c as never, {
    id: c.req.param('id'),
    ...(queryExpectedApp !== undefined ? { expectedManagedAppId: queryExpectedApp } : {}),
    ...(queryExpectedServer !== undefined ? { expectedServerId: queryExpectedServer } : {}),
  });
});

/** DELETE /api/local-preview-bookmarks (accepts JSON body or query params for id or serverId+port+path) */
localPreviewBookmarksRoutes.delete('/', async (c) => {
  const queryId = c.req.query('id');
  const queryServerId = c.req.query('serverId');
  const queryPort = c.req.query('port');
  const queryPath = c.req.query('path');
  const queryExpectedApp = c.req.query('expectedManagedAppId');
  const queryExpectedServer = c.req.query('expectedServerId');
  if (queryId !== undefined || queryServerId !== undefined || queryPort !== undefined) {
    return handleDelete(c as never, {
      ...(queryId !== undefined ? { id: queryId } : {}),
      ...(queryServerId !== undefined ? { serverId: queryServerId } : {}),
      ...(queryPort !== undefined ? { port: queryPort } : {}),
      ...(queryPath !== undefined ? { path: queryPath } : {}),
      ...(queryExpectedApp !== undefined ? { expectedManagedAppId: queryExpectedApp } : {}),
      ...(queryExpectedServer !== undefined ? { expectedServerId: queryExpectedServer } : {}),
    });
  }
  const body = await c.req.json().catch(() => null);
  if (!isPlainRecord(body)) {
    return c.json({ error: 'invalid_selector' }, 400);
  }
  return handleDelete(c as never, body);
});
