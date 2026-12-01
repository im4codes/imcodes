/**
 * Cross-server projection source resolution.
 *
 * Two routes, both reading `serverId` from the query string per the project's
 * pod-sticky convention (the ingress routes `?serverId=` requests to the pod
 * holding that daemon's WebSocket). See
 * openspec/changes/memory-source-server-routing.
 *
 * - `GET /api/memory/projection-owner?projectionId=...` — cloud-only lookup
 *   returning `{ originServerId }` for the projection row in
 *   `shared_context_projections` if it belongs to the authenticated user.
 *   404s otherwise so cross-user probing returns "missing", not "forbidden".
 *
 * - `GET /api/memory/sources?serverId=...&projectionId=...` — pod-sticky.
 *   Validates the caller owns `serverId`, opens a WsBridge for that server,
 *   forwards `memory.get_sources_request` to the daemon, awaits the keyed
 *   reply, and returns it. Mirrors the file-transfer / Watch API patterns.
 */
import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import type { Env } from '../env.js';
import { authFailureResponse, requireAuth, resolveAuthOutcomeFresh } from '../security/authorization.js';
import { daemonScopeFailure, resolveDaemonCallerAuthority } from '../security/daemon-scope.js';
import { isActorAndServerOwnerActive } from '../security/user-status.js';
import { resolveServerMemberAccessOrShareDeny } from './share-http-auth.js';
import { WsBridge } from '../ws/bridge.js';
import { COOKIE_SESSION } from '../../../shared/cookie-names.js';
import { FS_GENERIC_ERROR_CODES } from '../../../shared/fs-error-codes.js';
import { buildMemoryProjectionFallbackSource } from '../../../shared/memory-projection-source-fallback.js';
import { cleanMemoryProjectId } from '../../../shared/memory-project-scope.js';
import { REPLICABLE_SHARED_PROJECTION_SCOPES } from '../../../shared/memory-scope.js';
import { verifySharedProjectionReadAccess } from '../util/shared-context-auth.js';
import logger from '../util/logger.js';

export const memoryRoutes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();

const SOURCES_REQUEST_TIMEOUT_MS = 8_000;
const SHARED_NON_PERSONAL_SCOPES: ReadonlySet<string> = new Set(REPLICABLE_SHARED_PROJECTION_SCOPES);

function isSharedNonPersonalScope(scope: string | null | undefined): boolean {
  return Boolean(scope && SHARED_NON_PERSONAL_SCOPES.has(scope));
}

type MemorySourcesPayload = Record<string, unknown> & {
  status?: string;
  projectionId?: string;
  sourceEventCount?: number;
  sources?: Array<Record<string, unknown>>;
  projectionSource?: Record<string, unknown>;
  partial?: boolean;
  originServerId?: string;
};

interface SharedProjectionSourceFallbackRow {
  id: string;
  server_id: string;
  source_event_ids_json: unknown;
  summary: string | null;
  content_json: unknown;
  origin?: string | null;
  created_at?: number | string | null;
}

type SharedProjectionSourceRowMeta = SharedProjectionSourceFallbackRow & {
  scope?: string | null;
  enterprise_id?: string | null;
  workspace_id?: string | null;
  user_id?: string | null;
  project_id?: string | null;
  status?: string | null;
};

async function loadAuthorizedProjectionSourceRow(
  db: Env['DB'],
  input: { projectionId: string; userId: string; ownerUserId?: string; originServerId?: string; projectId: string },
): Promise<SharedProjectionSourceRowMeta | undefined> {
  const params: unknown[] = [input.projectionId, input.projectId];
  const projectClause = 'AND project_id = $2';
  let serverClause = '';
  if (input.originServerId) {
    params.push(input.originServerId);
    serverClause = `AND server_id = $${params.length}`;
  }
  const row = await db.queryOne<SharedProjectionSourceRowMeta>(
    `SELECT id, server_id, scope, enterprise_id, workspace_id, user_id, project_id, status,
            source_event_ids_json, summary, content_json, origin, created_at
       FROM shared_context_projections
      WHERE id = $1
        ${projectClause}
        ${serverClause}
      LIMIT 1`,
    params,
  );
  if (!row?.id) return undefined;
  const allowed = await verifySharedProjectionReadAccess(db, {
    ownerUserId: input.ownerUserId ?? input.userId,
    actorUserId: input.userId,
    projectId: input.projectId,
    forRawSources: true,
  }, row);
  return allowed ? row : undefined;
}

function parseJsonish(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function parseSourceEventIds(value: unknown): string[] {
  const parsed = parseJsonish(value);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0);
}

function hasUsableSource(payload: MemorySourcesPayload): boolean {
  return Array.isArray(payload.sources)
    && payload.sources.some((source) => typeof source.content === 'string' && source.content.trim().length > 0);
}

function canUseProjectionFallback(payload: MemorySourcesPayload): boolean {
  if (!Array.isArray(payload.sources) || payload.sources.length === 0) return true;
  return payload.sources.every((source) => source.content == null && source.status === 'missing');
}

function buildProjectionFallbackPayload(
  projectionId: string,
  row: SharedProjectionSourceFallbackRow,
  originServerId: string,
): MemorySourcesPayload | undefined {
  const sourceEventIds = parseSourceEventIds(row.source_event_ids_json);
  const content = parseJsonish(row.content_json);
  const createdAt = typeof row.created_at === 'number'
    ? row.created_at
    : typeof row.created_at === 'string'
      ? Number(row.created_at)
      : undefined;
  const fallback = buildMemoryProjectionFallbackSource({
    id: row.id,
    sourceEventIds,
    summary: row.summary ?? '',
    content,
    origin: row.origin,
    createdAt: typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : undefined,
  });
  if (!fallback) return undefined;
  return {
    status: 'ok',
    projectionId,
    sourceEventCount: Math.max(sourceEventIds.length, 1),
    sources: [fallback],
    projectionSource: fallback,
    partial: false,
    originServerId: row.server_id || originServerId,
  };
}

async function withProjectionFallback(
  input: { payload: MemorySourcesPayload; projectionId: string; originServerId: string; row: SharedProjectionSourceFallbackRow },
): Promise<MemorySourcesPayload> {
  if (input.payload.partial === true) return input.payload;
  if (input.payload.status !== 'ok' || hasUsableSource(input.payload) || !canUseProjectionFallback(input.payload)) return input.payload;
  const fallback = buildProjectionFallbackPayload(input.projectionId, input.row, input.originServerId);
  if (!fallback) return input.payload;
  return {
    ...input.payload,
    sourceEventCount: Math.max(
      typeof input.payload.sourceEventCount === 'number' ? input.payload.sourceEventCount : 0,
      typeof fallback.sourceEventCount === 'number' ? fallback.sourceEventCount : 0,
    ),
    sources: fallback.sources,
    projectionSource: input.payload.projectionSource || fallback.projectionSource,
    partial: false,
    originServerId: input.payload.originServerId || fallback.originServerId,
  };
}

// ── projection-owner resolver ───────────────────────────────────────────
//
// Cheap lookup. Caller passes `projectionId`; we return the originating
// `server_id` for the row scoped to the authenticated user. Used by the
// daemon orchestrator when its in-process cache misses (e.g. cold start or
// projection arrived through a non-MCP code path).

memoryRoutes.get('/memory/projection-owner', requireAuth(), async (c) => {
  const authority = await resolveDaemonCallerAuthority(c);
  if (!authority.ok) return daemonScopeFailure(c, authority);
  const userId = authority.actorUserId;
  const projectionId = c.req.query('projectionId')?.trim();
  const projectId = cleanMemoryProjectId(c.req.query('projectId'));
  if (!projectionId) {
    return c.json({ error: 'projection_id_required' }, 400);
  }
  if (!projectId) {
    return c.json({ error: 'not_found' }, 404);
  }
  const row = await c.env.DB.queryOne<SharedProjectionSourceRowMeta>(
    `SELECT id, server_id, scope, enterprise_id, workspace_id, user_id, project_id, status, origin
       FROM shared_context_projections
      WHERE id = $1
        AND project_id = $2
      LIMIT 1`,
    [projectionId, projectId],
  );

  if (!row?.server_id) {
    return c.json({ error: 'not_found' }, 404);
  }
  const allowed = await verifySharedProjectionReadAccess(c.env.DB, {
    ownerUserId: authority.userId,
    actorUserId: userId,
    projectId,
    forRawSources: true,
  }, { ...row, id: row.id ?? projectionId });
  if (!allowed) {
    return c.json({ error: 'not_found' }, 404);
  }
  if (!(await isActorAndServerOwnerActive(c.env.DB, userId, row.server_id))) {
    return c.json({ error: 'not_found' }, 404);
  }
  return c.json({
    originServerId: row.server_id,
    scope: row.scope ?? null,
    enterpriseId: row.enterprise_id ?? null,
    workspaceId: row.workspace_id ?? null,
    userId: row.user_id ?? null,
    projectId: row.project_id ?? null,
  });
});

// ── pod-sticky memory/sources proxy ─────────────────────────────────────
//
// Caller passes `serverId` (read by the ingress for pod routing) and
// `projectionId`. Authorizes either via server ownership/membership (all
// authorized projections including personal) or via verified non-personal
// shared-projection read_sources authorization across independent daemons,
// then forwards `memory.get_sources_request` to `serverId` over WS and
// re-verifies authorization before returning any sources.

memoryRoutes.get('/memory/sources', requireAuth(), async (c) => {
  const serverId = c.req.query('serverId')?.trim();
  const projectionId = c.req.query('projectionId')?.trim();
  const projectId = cleanMemoryProjectId(c.req.query('projectId'));

  if (!serverId) return c.json({ error: 'server_id_required' }, 400);
  if (!projectionId) return c.json({ error: 'projection_id_required' }, 400);
  if (!projectId) return c.json({ error: 'not_found' }, 404);

  // Preserve participant_daemon same-server restrictions before any projection
  // lookup or shared-projection cross-server exception, while letting an
  // owner_daemon or interactive user reach an authorized colleague originServerId.
  const authority = await resolveDaemonCallerAuthority(c, {
    targetServerId: serverId,
    allowOwnerCrossServer: true,
  });
  if (!authority.ok) return daemonScopeFailure(c, authority);
  const userId = authority.actorUserId;
  const entryTokenUserId = c.get('userId' as never) as string;
  const entryTokenServerId = c.get('authServerId' as never) as string | undefined;
  const hasRequestCredential = Boolean(
    c.req.header('Authorization')?.trim()
    || c.req.header('Cookie')?.includes(COOKIE_SESSION),
  );

  const loadAuthorizedRow = () => loadAuthorizedProjectionSourceRow(c.env.DB, {
    projectionId,
    userId,
    ownerUserId: authority.userId,
    originServerId: serverId,
    projectId,
  });

  const authorizeSourcesAccess = async (
    checkFreshCredentials: boolean,
  ): Promise<{ ok: true; row: SharedProjectionSourceRowMeta } | { ok: false; response: Response }> => {
    let currentAuthority = authority;
    if (checkFreshCredentials) {
      if (hasRequestCredential) {
        const freshAuth = await resolveAuthOutcomeFresh(c);
        if (!freshAuth.auth) {
          return { ok: false, response: authFailureResponse(c, freshAuth) };
        }
        if (
          freshAuth.auth.userId !== entryTokenUserId
          || freshAuth.auth.serverId !== entryTokenServerId
        ) {
          return { ok: false, response: c.json({ error: 'unauthorized' }, 401) };
        }
      }
      const recheckedAuthority = await resolveDaemonCallerAuthority(c, {
        targetServerId: serverId,
        allowOwnerCrossServer: true,
      });
      if (!recheckedAuthority.ok) {
        return { ok: false, response: daemonScopeFailure(c, recheckedAuthority) };
      }
      if (
        recheckedAuthority.actorUserId !== userId
        || recheckedAuthority.userId !== authority.userId
      ) {
        return { ok: false, response: c.json({ error: 'unauthorized' }, 401) };
      }
      currentAuthority = recheckedAuthority;
    }

    const row = await loadAuthorizedRow();
    if (!row) {
      return { ok: false, response: c.json({ error: 'not_found' }, 404) };
    }

    if (!(await isActorAndServerOwnerActive(c.env.DB, userId, row.server_id || serverId))) {
      return { ok: false, response: c.json({ error: 'not_found' }, 404) };
    }

    if (!isSharedNonPersonalScope(row.scope)) {
      const access = await resolveServerMemberAccessOrShareDeny(c.env.DB, { serverId, userId });
      const hasDeviceAccess =
        access.ok || (currentAuthority.kind === 'participant_daemon' && access.reason === 'share-direct-surface-denied');
      if (!hasDeviceAccess) {
        return { ok: false, response: c.json({ error: 'forbidden', reason: access.reason }, 403) };
      }
    }

    return { ok: true, row };
  };

  const initialAuth = await authorizeSourcesAccess(false);
  if (!initialAuth.ok) return initialAuth.response;
  const projectionRow = initialAuth.row;

  const bridge = WsBridge.get(serverId);
  if (!bridge.isDaemonConnected()) {
    const fallback = buildProjectionFallbackPayload(projectionId, projectionRow, serverId);
    if (fallback) return c.json(fallback);
    // Match the daemon-offline contract the file-transfer / Watch API
    // routes return so the MCP error mapping on the caller side stays
    // uniform.
    return c.json({ error: 'daemon_offline' }, 409);
  }

  const requestId = `mem-src-${randomUUID()}`;
  try {
    const reply = await bridge.sendMemorySourcesRequest(
      requestId,
      projectionId,
      projectId,
      SOURCES_REQUEST_TIMEOUT_MS,
      {
        expectedScope: projectionRow.scope ?? null,
        expectedUserId: projectionRow.user_id ?? null,
        expectedEnterpriseId: projectionRow.enterprise_id ?? null,
        expectedWorkspaceId: projectionRow.workspace_id ?? null,
      },
    );
    const recheck = await authorizeSourcesAccess(true);
    if (!recheck.ok) {
      return recheck.response;
    }
    // Strip our internal correlation field before returning. The reply
    // already carries `status` / `projectionId` / `sourceEventCount` /
    // `sources` / `partial` / `originServerId` from the daemon handler.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { requestId: _r, type: _t, ...payload } = reply as Record<string, unknown>;
    // Stamp serverId on the reply when daemon didn't include it. The
    // route's serverId IS the canonical origin (pod-sticky-routed here).
    payload.originServerId = serverId;
    payload.projectionId = projectionId;
    const hydrated = await withProjectionFallback({ payload, projectionId, originServerId: serverId, row: recheck.row });
    return c.json(hydrated);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message === 'timeout') {
      // Treat timeout the same as daemon offline so the MCP caller can
      // surface a recoverable error and try again later.
      logger.warn({ serverId, projectionId }, 'memory.get_sources timed out');
      const recheck = await authorizeSourcesAccess(true);
      if (!recheck.ok) return recheck.response;
      const fallback = buildProjectionFallbackPayload(projectionId, recheck.row, serverId);
      return fallback ? c.json(fallback) : c.json({ error: 'daemon_offline' }, 409);
    }
    if (message === 'daemon_offline' || message === 'daemon_disconnected' || message === 'daemon_error') {
      const recheck = await authorizeSourcesAccess(true);
      if (!recheck.ok) return recheck.response;
      const fallback = buildProjectionFallbackPayload(projectionId, recheck.row, serverId);
      return fallback ? c.json(fallback) : c.json({ error: 'daemon_offline' }, 409);
    }
    logger.warn({ serverId, projectionId, err: message }, 'memory.get_sources failed');
    return c.json({ error: FS_GENERIC_ERROR_CODES.INTERNAL_ERROR, message }, 500);
  }
});
