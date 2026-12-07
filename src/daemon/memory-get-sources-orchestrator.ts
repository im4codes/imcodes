/**
 * Cross-server `get_memory_sources` orchestrator.
 *
 * MCP `get_memory_sources(projectionId)` must follow the projection back to
 * the daemon whose local SQLite holds the raw events. Phase-1 of
 * memory-source-server-routing surfaced `originServerId` on every search
 * hit; this orchestrator consumes it. The MCP tool surface stays unchanged
 * — `serverId` remains in `MEMORY_MCP_FORBIDDEN_ARG_NAMES`. The
 * orchestrator resolves the owner from a process-local cache (populated by
 * `searchMcpMemoryRecall`) or a cloud lookup, never from caller input.
 *
 * State machine:
 *   1. resolve originServerId:
 *        cache → cloud projection-owner endpoint → undefined (fallback)
 *   2. dispatch:
 *        owner === self  → local SQLite (existing memoryGetSources helper)
 *        owner !== self  → HTTP GET /api/memory/sources?serverId=...&...
 *        owner unknown   → local SQLite (legacy behaviour, unchanged)
 *
 * Error mapping for the remote path:
 *   HTTP 403            → reason=scope_forbidden
 *   HTTP 409 daemon_offline → reason=projection_unavailable (TIMELINE_HISTORY_ERROR_REASONS.PROJECTION_UNAVAILABLE)
 *   HTTP 404            → empty isomorphic result (same shape as missing)
 *   other / network err → reason=internal_error (TIMELINE_HISTORY_ERROR_REASONS.INTERNAL_ERROR)
 */
import type { MemoryToolCaller } from '../context/memory-read-tools.js';
import { memoryGetSources, type MemoryGetSourcesResult } from '../context/memory-read-tools.js';
import { projectionOwnerCache } from './memory-projection-owner-cache.js';
import { TIMELINE_HISTORY_ERROR_REASONS } from '../../shared/timeline-history-errors.js';
import {
  DaemonSharedMachineAuthorityError,
  readSharedMachineAuthorityInvalidationFromResponse,
  resolveDaemonSharedMachineAuthority,
  withSharedMachineAuthorityRetry,
  type RefreshSharedMachineAuthorityFn,
} from './shared-machine-authority.js';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import logger from '../util/logger.js';
import {
  createSharedMemoryAclSignal,
  getSharedMemoryAclEpoch,
  isEnterpriseSharedScope,
} from './shared-context-acl-state.js';

export interface OrchestratorCredentials {
  workerUrl: string;
  serverId: string;
  token: string;
}

export interface OrchestratorDeps {
  /** Used to bypass real I/O in tests. */
  fetchImpl?: typeof fetch;
  /** Replaces the default `loadCredentials()` from bind-flow. */
  loadCredentials?: () => Promise<OrchestratorCredentials | null>;
  /** Replaces the default cache (for tests). */
  cache?: typeof projectionOwnerCache;
  /** Replaces the default local memoryGetSources (for tests). */
  localGetSources?: typeof memoryGetSources;
  /** Optional helper to inspect local projection scope before deciding cloud verification requirement. */
  getLocalProjectionScope?: (projectionId: string) => Promise<string | undefined>;
  /** Used to short-circuit cloud lookups in tests that want to force local fallback. */
  skipCloudLookup?: boolean;
  /** Override the request timeout. */
  timeoutMs?: number;
  /** Optional abort signal from caller. */
  signal?: AbortSignal;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
}

export interface GetSourcesError {
  status: 'error';
  reason:
    | 'scope_forbidden'
    | typeof TIMELINE_HISTORY_ERROR_REASONS.PROJECTION_UNAVAILABLE
    | typeof TIMELINE_HISTORY_ERROR_REASONS.INTERNAL_ERROR
    | 'validation_failed';
  message?: string;
  projectionId: string;
}

export type GetSourcesOrchestratorResult =
  | (MemoryGetSourcesResult & { status: 'ok'; originServerId?: string })
  | GetSourcesError;

const DEFAULT_TIMEOUT_MS = 10_000;

function cleanBaseUrl(workerUrl: string): string {
  return workerUrl.replace(/\/+$/, '');
}

async function defaultLoadCredentials(): Promise<OrchestratorCredentials | null> {
  try {
    const mod = await import('../bind/bind-flow.js');
    const credentials = await mod.loadCredentials();
    if (!credentials?.workerUrl || !credentials.serverId || !credentials.token) return null;
    return credentials;
  } catch {
    return null;
  }
}

interface CloudProjectionOwnerMeta {
  originServerId: string;
  hasScope: boolean;
  scope: string | null;
  hasEnterpriseId: boolean;
  enterpriseId: string | null;
  hasWorkspaceId: boolean;
  workspaceId: string | null;
  hasUserId: boolean;
  userId: string | null;
  hasProjectId: boolean;
  projectId: string | null;
}

interface LocalProjectionMeta {
  status?: string;
  namespace?: {
    scope?: string;
    projectId?: string;
    userId?: string;
    enterpriseId?: string | null;
    workspaceId?: string | null;
  };
}

function normalizeNullableMetaId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

type CloudOwnerLookupResult =
  | { status: 'ok'; meta: CloudProjectionOwnerMeta }
  | { status: 'not_found' }
  | { status: 'scope_forbidden' }
  | { status: 'unavailable' };

type AuthorizedGetFn = (url: string, signal: AbortSignal) => Promise<
  | { ok: true; response: Response }
  | { ok: false; reason: 'scope_forbidden' }
  | { ok: false; reason: 'network_error'; message: string }
>;

async function resolveOwnerFromCloud(
  projectionId: string,
  projectId: string | undefined,
  credentials: OrchestratorCredentials,
  fetchGet: AuthorizedGetFn,
  signal: AbortSignal,
): Promise<CloudOwnerLookupResult> {
  const params = new URLSearchParams({ projectionId });
  if (projectId) params.set('projectId', projectId);
  const url = `${cleanBaseUrl(credentials.workerUrl)}/api/memory/projection-owner?${params.toString()}`;
  const fetched = await fetchGet(url, signal);
  if (!fetched.ok) {
    logger.debug({ projectionId, reason: fetched.reason }, 'projection-owner resolver request failed');
    return fetched.reason === 'scope_forbidden' ? { status: 'scope_forbidden' } : { status: 'unavailable' };
  }
  const { response } = fetched;
  try {
    if (response.status === 403) return { status: 'scope_forbidden' };
    if (response.status === 404) return { status: 'not_found' };
    if (!response.ok) {
      logger.debug({ projectionId, status: response.status }, 'projection-owner resolver returned non-OK');
      return { status: 'unavailable' };
    }
    const body = await response.json().catch(() => null) as Record<string, unknown> | null;
    const value = body && typeof body.originServerId === 'string' ? body.originServerId.trim() : '';
    if (!value) return { status: 'unavailable' };
    const hasOwn = (k: string): boolean => Boolean(body && Object.prototype.hasOwnProperty.call(body, k));
    return {
      status: 'ok',
      meta: {
        originServerId: value,
        hasScope: hasOwn('scope'),
        scope: normalizeNullableMetaId(body?.scope),
        hasEnterpriseId: hasOwn('enterpriseId'),
        enterpriseId: normalizeNullableMetaId(body?.enterpriseId),
        hasWorkspaceId: hasOwn('workspaceId'),
        workspaceId: normalizeNullableMetaId(body?.workspaceId),
        hasUserId: hasOwn('userId'),
        userId: normalizeNullableMetaId(body?.userId),
        hasProjectId: hasOwn('projectId'),
        projectId: normalizeNullableMetaId(body?.projectId),
      },
    };
  } catch (err) {
    logger.debug({ projectionId, err: err instanceof Error ? err.message : String(err) }, 'projection-owner resolver request failed');
    return { status: 'unavailable' };
  }
}

function isLocalProjectionInactive(localProj: LocalProjectionMeta | undefined): boolean {
  const s = localProj?.status;
  return s === 'archived' || s === 'archived_dedup' || s === 'deleted';
}

function metaMatchesLocalProjection(
  meta: CloudProjectionOwnerMeta,
  localProj: LocalProjectionMeta | undefined,
): boolean {
  if (!localProj) return true;
  if (isLocalProjectionInactive(localProj)) return false;
  const ns = localProj.namespace;
  if (!ns) return true;
  if (meta.hasScope && meta.scope !== normalizeNullableMetaId(ns.scope)) return false;
  if (meta.hasProjectId && meta.projectId !== normalizeNullableMetaId(ns.projectId)) return false;
  if (meta.hasEnterpriseId && meta.enterpriseId !== normalizeNullableMetaId(ns.enterpriseId)) return false;
  if (meta.hasWorkspaceId && meta.workspaceId !== normalizeNullableMetaId(ns.workspaceId)) return false;
  if (meta.hasUserId) {
    const localUserId = normalizeNullableMetaId(ns.userId);
    if (isEnterpriseSharedScope(ns.scope)) {
      if (localUserId !== meta.userId) return false;
    } else if (localUserId === 'daemon-local') {
      if (meta.userId === null) return false;
    } else if (localUserId !== meta.userId) {
      return false;
    }
  }
  return true;
}

function hasVerifiedSharedOwnerMetadata(meta: CloudProjectionOwnerMeta): boolean {
  return (
    meta.hasScope
    && isEnterpriseSharedScope(meta.scope)
    && meta.hasProjectId
    && meta.projectId !== null
    && meta.hasEnterpriseId
    && meta.hasWorkspaceId
    && meta.hasUserId
  );
}

function metaMatchesCaller(
  meta: CloudProjectionOwnerMeta,
  caller: MemoryToolCaller,
  isShared: boolean,
): boolean {
  // Shared raw-source reads must fail closed unless cloud returns full authoritative
  // ownership/scope metadata (old minimal `{ originServerId }` responses cannot authorize).
  if (isShared && !hasVerifiedSharedOwnerMetadata(meta)) {
    return false;
  }
  if (meta.hasScope && meta.scope && meta.scope !== caller.namespace.scope) return false;
  if (meta.hasProjectId && caller.namespace.projectId && meta.projectId !== normalizeNullableMetaId(caller.namespace.projectId)) return false;
  if (meta.hasEnterpriseId && caller.namespace.enterpriseId && meta.enterpriseId !== normalizeNullableMetaId(caller.namespace.enterpriseId)) return false;
  if (meta.hasWorkspaceId && caller.namespace.workspaceId && meta.workspaceId !== normalizeNullableMetaId(caller.namespace.workspaceId)) return false;
  if (!isShared && meta.hasUserId) {
    const callerUserId = normalizeNullableMetaId(caller.userId);
    if (callerUserId && callerUserId !== 'daemon-local' && meta.userId !== callerUserId) {
      return false;
    }
  }
  return true;
}

interface RemoteSourcesEnvelope {
  status?: string;
  projectionId?: string;
  sourceEventCount?: number;
  sources?: MemoryGetSourcesResult['sources'];
  projectionSource?: MemoryGetSourcesResult['projectionSource'];
  partial?: boolean;
  originServerId?: string;
  reason?: string;
  message?: string;
}

async function fetchRemoteSources(
  projectionId: string,
  projectId: string | undefined,
  ownerServerId: string,
  credentials: OrchestratorCredentials,
  fetchGet: AuthorizedGetFn,
  signal: AbortSignal,
): Promise<GetSourcesOrchestratorResult> {
  const params = new URLSearchParams({ serverId: ownerServerId, projectionId });
  if (projectId) params.set('projectId', projectId);
  const url = `${cleanBaseUrl(credentials.workerUrl)}/api/memory/sources?${params.toString()}`;
  const fetched = await fetchGet(url, signal);
  if (!fetched.ok) {
    if (fetched.reason === 'scope_forbidden') {
      return { status: 'error', reason: 'scope_forbidden', projectionId };
    }
    return {
      status: 'error',
      reason: TIMELINE_HISTORY_ERROR_REASONS.INTERNAL_ERROR,
      message: fetched.message,
      projectionId,
    };
  }
  const { response } = fetched;

  if (response.status === 403) {
    return { status: 'error', reason: 'scope_forbidden', projectionId };
  }
  if (response.status === 409) {
    // Daemon offline at the target serverId — pod-sticky route returned the
    // shared offline contract. Map to projection_unavailable so the MCP
    // caller surfaces a recoverable error and can retry later.
    return { status: 'error', reason: TIMELINE_HISTORY_ERROR_REASONS.PROJECTION_UNAVAILABLE, projectionId };
  }
  if (response.status === 404) {
    // Isomorphic with "missing projection" so we don't leak existence.
    return {
      status: 'ok',
      projectionId,
      sourceEventCount: 0,
      sources: [],
      originServerId: ownerServerId,
    };
  }
  if (!response.ok) {
    return { status: 'error', reason: TIMELINE_HISTORY_ERROR_REASONS.INTERNAL_ERROR, projectionId, message: `http_${response.status}` };
  }

  const body = await response.json().catch(() => null) as RemoteSourcesEnvelope | null;
  if (!body || body.status !== 'ok') {
    return { status: 'error', reason: TIMELINE_HISTORY_ERROR_REASONS.INTERNAL_ERROR, projectionId, message: body?.reason ?? 'invalid_body' };
  }
  return {
    status: 'ok',
    projectionId,
    sourceEventCount: typeof body.sourceEventCount === 'number' ? body.sourceEventCount : 0,
    sources: Array.isArray(body.sources) ? body.sources : [],
    ...(body.projectionSource ? { projectionSource: body.projectionSource } : {}),
    ...(typeof body.partial === 'boolean' ? { partial: body.partial } : {}),
    originServerId: body.originServerId && typeof body.originServerId === 'string' ? body.originServerId : ownerServerId,
  };
}

/**
 * Resolve sources for `projectionId` through the appropriate path. Caller
 * supplies the MCP-bound `MemoryToolCaller` so the local fallback continues
 * to enforce the existing same-namespace check.
 */
export async function getMemorySourcesOrchestrated(
  projectionId: string,
  caller: MemoryToolCaller,
  deps: OrchestratorDeps = {},
): Promise<GetSourcesOrchestratorResult> {
  const trimmed = projectionId.trim();
  if (!trimmed) {
    return { status: 'error', reason: 'validation_failed', message: 'projectionId is required', projectionId };
  }

  const cache = deps.cache ?? projectionOwnerCache;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const localGetSources = deps.localGetSources ?? memoryGetSources;
  const projectId = caller.namespace.projectId?.trim();
  if (!projectId) {
    return {
      status: 'ok',
      projectionId: trimmed,
      sourceEventCount: 0,
      sources: [],
    };
  }

  const credentials = await (deps.loadCredentials ?? defaultLoadCredentials)();
  const localServerId = credentials?.serverId ?? null;
  // Authority lookup is only required when making cloud/remote HTTP requests
  // (or enforcing fail-closed session context when credentials exist for remote calls).
  // Pure local SQLite reads without credentials / remote HTTP must not be blocked
  // by standalone stdio MCP environments lacking daemon hook-port env.
  let authorityLoaded = false;
  let cachedAuthority: string | null = null;
  let authorityLoadPromise: Promise<string | null> | undefined;
  const loadAuthorityOnce = async (): Promise<string | null> => {
    if (authorityLoaded) return cachedAuthority;
    authorityLoadPromise ??= resolveDaemonSharedMachineAuthority(deps.loadSharedMachineAuthority).then((authority) => {
      cachedAuthority = authority;
      authorityLoaded = true;
      return authority;
    });
    return authorityLoadPromise;
  };
  const fetchAuthorizedGet = (creds: OrchestratorCredentials): AuthorizedGetFn => async (url, signal) => {
    let currentAuthority: string | null;
    try {
      currentAuthority = await loadAuthorityOnce();
    } catch (err) {
      if (err instanceof DaemonSharedMachineAuthorityError) {
        return { ok: false, reason: 'scope_forbidden' };
      }
      throw err;
    }
    try {
      const response = await withSharedMachineAuthorityRetry(
        {
          initialAuthority: currentAuthority,
          loadSharedMachineAuthority: deps.loadSharedMachineAuthority,
          refreshSharedMachineAuthority: deps.refreshSharedMachineAuthority,
        },
        async (authority) => {
          cachedAuthority = authority;
          authorityLoaded = true;
          const headers = daemonServerAuthHeaders({
            serverId: creds.serverId,
            token: creds.token,
            sharedMachineAuthority: authority,
          });
          const res = await fetchImpl(url, { method: 'GET', headers, signal });
          return {
            result: res,
            authorityInvalidated: await readSharedMachineAuthorityInvalidationFromResponse(res),
          };
        },
      );
      return { ok: true, response };
    } catch (err) {
      return {
        ok: false,
        reason: 'network_error',
        message: err instanceof Error ? err.message : 'network_error',
      };
    }
  };

  let localProjMeta: LocalProjectionMeta | undefined;
  let localProjectionScope: string | undefined;
  if (deps.getLocalProjectionScope) {
    localProjectionScope = await deps.getLocalProjectionScope(trimmed).catch(() => undefined);
    if (localProjectionScope) {
      localProjMeta = { namespace: { scope: localProjectionScope } };
    }
  } else {
    try {
      const { getContextStoreClient } = await import('../store/context-store-worker-client.js');
      const localProj = await getContextStoreClient().run<LocalProjectionMeta | undefined>('getProcessedProjectionById', [trimmed]);
      localProjMeta = localProj;
      localProjectionScope = localProj?.namespace?.scope;
    } catch {
      localProjMeta = undefined;
      localProjectionScope = undefined;
    }
  }
  const initialSharedCaller = isEnterpriseSharedScope(caller.namespace.scope) || isEnterpriseSharedScope(localProjectionScope);
  if (initialSharedCaller && (deps.skipCloudLookup || !credentials)) {
    return { status: 'error', reason: TIMELINE_HISTORY_ERROR_REASONS.PROJECTION_UNAVAILABLE, projectionId: trimmed };
  }

  const aclSelector = { actorUserId: caller.userId, scope: localProjectionScope ?? caller.namespace.scope };
  const acl = initialSharedCaller ? createSharedMemoryAclSignal(deps.signal, aclSelector) : undefined;
  const isAclInvalidated = (): boolean => Boolean(
    acl && (acl.signal.aborted || getSharedMemoryAclEpoch(aclSelector) !== acl.epoch),
  );
  const createStepSignal = (timeoutMs: number): { signal: AbortSignal; cleanup: () => void } => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    const sources: AbortSignal[] = [controller.signal];
    if (acl) sources.push(acl.signal);
    else if (deps.signal) sources.push(deps.signal);
    return {
      signal: sources.length === 1 ? controller.signal : AbortSignal.any(sources),
      cleanup: () => clearTimeout(timer),
    };
  };

  const emptyIsomorphic = (origin?: string): GetSourcesOrchestratorResult => ({
    status: 'ok',
    projectionId: trimmed,
    sourceEventCount: 0,
    sources: [],
    ...(origin ? { originServerId: origin } : {}),
  });

  const lookupCloudOwner = async (): Promise<
    | { ok: true; lookup: CloudOwnerLookupResult }
    | { ok: false; result: GetSourcesOrchestratorResult }
  > => {
    if (!credentials) {
      return { ok: false, result: { status: 'error', reason: TIMELINE_HISTORY_ERROR_REASONS.PROJECTION_UNAVAILABLE, projectionId: trimmed } };
    }
    const step = createStepSignal(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    try {
      const lookup = await resolveOwnerFromCloud(trimmed, projectId, credentials, fetchAuthorizedGet(credentials), step.signal);
      if (isAclInvalidated()) {
        return { ok: false, result: { status: 'error', reason: TIMELINE_HISTORY_ERROR_REASONS.PROJECTION_UNAVAILABLE, projectionId: trimmed } };
      }
      if (lookup.status === 'scope_forbidden') {
        return { ok: false, result: { status: 'error', reason: 'scope_forbidden', projectionId: trimmed } };
      }
      return { ok: true, lookup };
    } finally {
      step.cleanup();
    }
  };

  const dispatchRemote = async (targetOwner: string): Promise<{ result: GetSourcesOrchestratorResult; was404: boolean }> => {
    if (!credentials) {
      return {
        result: { status: 'error', reason: TIMELINE_HISTORY_ERROR_REASONS.PROJECTION_UNAVAILABLE, projectionId: trimmed },
        was404: false,
      };
    }
    const step = createStepSignal(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    try {
      const remoteResult = await fetchRemoteSources(trimmed, projectId, targetOwner, credentials, fetchAuthorizedGet(credentials), step.signal);
      if (isAclInvalidated()) {
        return { result: { status: 'error', reason: TIMELINE_HISTORY_ERROR_REASONS.PROJECTION_UNAVAILABLE, projectionId: trimmed }, was404: false };
      }
      const was404 = remoteResult.status === 'ok' && remoteResult.sourceEventCount === 0 && (remoteResult.sources?.length ?? 0) === 0 && remoteResult.originServerId === targetOwner;
      return { result: remoteResult, was404 };
    } finally {
      step.cleanup();
    }
  };

  const dispatchLocal = async (effectiveShared: boolean, initialMeta: CloudProjectionOwnerMeta | null, usedCachedSelf: boolean, queriedInStep1: boolean): Promise<GetSourcesOrchestratorResult> => {
    if (isLocalProjectionInactive(localProjMeta)) {
      // Inactive local row cannot serve stale local sources; re-check cloud if online or return empty.
      if (!effectiveShared && (!credentials || deps.skipCloudLookup)) {
        return emptyIsomorphic(localServerId ?? undefined);
      }
    }

    // Check cloud before returning local whenever credentials exist and either shared,
    // Step 1 hit SELF cache (to detect personal owner migration), or Step 1 resolved cloud metadata.
    let confirmedMeta: CloudProjectionOwnerMeta | null = null;
    if (credentials && !deps.skipCloudLookup && (effectiveShared || usedCachedSelf || initialMeta !== null || !queriedInStep1)) {
      if (effectiveShared) {
        // Shared reads run localGetSources then re-verify cloud metadata post-read to detect mid-read revocation/migration.
        let local: MemoryGetSourcesResult;
        try {
          local = await localGetSources(trimmed, caller, { verifiedSharedSourceRead: true });
        } catch (err) {
          logger.debug({ projectionId: trimmed, err: err instanceof Error ? err.message : String(err) }, 'local memoryGetSources failed');
          return { status: 'error', reason: TIMELINE_HISTORY_ERROR_REASONS.INTERNAL_ERROR, projectionId: trimmed };
        }
        const reverify = await lookupCloudOwner();
        if (!reverify.ok) return reverify.result;
        if (reverify.lookup.status !== 'ok') {
          cache.delete(trimmed);
          return { status: 'error', reason: TIMELINE_HISTORY_ERROR_REASONS.PROJECTION_UNAVAILABLE, projectionId: trimmed };
        }
        confirmedMeta = reverify.lookup.meta;
        if (!metaMatchesCaller(confirmedMeta, caller, true)) {
          cache.delete(trimmed);
          return emptyIsomorphic();
        }
        if (localServerId && confirmedMeta.originServerId !== localServerId) {
          cache.set(trimmed, confirmedMeta.originServerId);
          return (await dispatchRemote(confirmedMeta.originServerId)).result;
        }
        if (!metaMatchesLocalProjection(confirmedMeta, localProjMeta)) {
          return emptyIsomorphic();
        }
        return {
          status: 'ok',
          ...local,
          ...(localServerId ? { originServerId: localServerId } : {}),
        };
      }

      // Personal / owner_only: verify cached/initial owner with cloud so a migrated ID re-routes instead of returning stale local rows.
      const reverify = await lookupCloudOwner();
      if (!reverify.ok) return reverify.result;
      if (reverify.lookup.status === 'ok') {
        confirmedMeta = reverify.lookup.meta;
        const confirmedShared = isEnterpriseSharedScope(confirmedMeta.scope) || effectiveShared;
        if (!metaMatchesCaller(confirmedMeta, caller, confirmedShared)) {
          cache.delete(trimmed);
          return emptyIsomorphic();
        }
        if (localServerId && confirmedMeta.originServerId !== localServerId) {
          cache.set(trimmed, confirmedMeta.originServerId);
          return (await dispatchRemote(confirmedMeta.originServerId)).result;
        }
        if (!metaMatchesLocalProjection(confirmedMeta, localProjMeta)) {
          return emptyIsomorphic();
        }
      } else if (reverify.lookup.status === 'not_found' && (usedCachedSelf || initialMeta !== null)) {
        // Projection was previously known to cloud under this ID and is now absent/unauthorized -> fail closed.
        cache.delete(trimmed);
        return emptyIsomorphic();
      }
    }

    if (initialMeta) {
      const targetShared = isEnterpriseSharedScope(initialMeta.scope) || effectiveShared;
      if (!metaMatchesCaller(initialMeta, caller, targetShared) || !metaMatchesLocalProjection(initialMeta, localProjMeta)) {
        return emptyIsomorphic();
      }
    }

    let local: MemoryGetSourcesResult;
    try {
      local = await localGetSources(trimmed, caller, { verifiedSharedSourceRead: effectiveShared });
    } catch (err) {
      logger.debug({ projectionId: trimmed, err: err instanceof Error ? err.message : String(err) }, 'local memoryGetSources failed');
      return { status: 'error', reason: TIMELINE_HISTORY_ERROR_REASONS.INTERNAL_ERROR, projectionId: trimmed };
    }
    if (isAclInvalidated()) {
      return { status: 'error', reason: TIMELINE_HISTORY_ERROR_REASONS.PROJECTION_UNAVAILABLE, projectionId: trimmed };
    }
    return {
      status: 'ok',
      ...local,
      ...(localServerId ? { originServerId: localServerId } : {}),
    };
  };

  try {
    // Step 1: resolve owner. Shared callers never rely on cache and always fail closed
    // if cloud verification fails, is denied, or is invalidated by an aclEpoch bump mid-request.
    const cachedOwner = !initialSharedCaller ? (cache.get(trimmed) ?? null) : null;
    let owner: string | null = cachedOwner;
    let initialMeta: CloudProjectionOwnerMeta | null = null;
    let queriedInStep1 = false;

    if (!owner && credentials && !deps.skipCloudLookup) {
      queriedInStep1 = true;
      const lookupRes = await lookupCloudOwner();
      if (!lookupRes.ok) return lookupRes.result;
      if (lookupRes.lookup.status === 'ok') {
        initialMeta = lookupRes.lookup.meta;
        const targetShared = initialSharedCaller || isEnterpriseSharedScope(initialMeta.scope);
        if (!metaMatchesCaller(initialMeta, caller, targetShared)) {
          return emptyIsomorphic();
        }
        owner = initialMeta.originServerId;
        cache.set(trimmed, owner);
      }
    }

    const effectiveShared = initialSharedCaller || isEnterpriseSharedScope(initialMeta?.scope);
    if (effectiveShared && (!owner || isAclInvalidated())) {
      // Cloud rejected / 404 / unverified / ACL invalidated for a shared scope: fail closed, never fall back to local SQLite.
      return emptyIsomorphic();
    }

    // Step 2: dispatch.
    const goLocal = !owner || !credentials || (localServerId && owner === localServerId);
    if (goLocal) {
      return await dispatchLocal(effectiveShared, initialMeta, Boolean(cachedOwner && localServerId && cachedOwner === localServerId), queriedInStep1);
    }

    // Remote path. Both owner and credentials are non-null here.
    const remote = await dispatchRemote(owner!);
    if (remote.was404 && cachedOwner) {
      // Stale cached remote owner may point to pre-migration daemon; verify latest owner once and re-route if changed.
      cache.delete(trimmed);
      const refreshed = await lookupCloudOwner();
      if (!refreshed.ok) return refreshed.result;
      if (refreshed.lookup.status === 'ok') {
        const refreshedMeta = refreshed.lookup.meta;
        const refreshedShared = effectiveShared || isEnterpriseSharedScope(refreshedMeta.scope);
        if (!metaMatchesCaller(refreshedMeta, caller, refreshedShared)) {
          return emptyIsomorphic();
        }
        cache.set(trimmed, refreshedMeta.originServerId);
        if (localServerId && refreshedMeta.originServerId === localServerId) {
          return await dispatchLocal(refreshedShared, refreshedMeta, false, true);
        }
        if (refreshedMeta.originServerId !== owner) {
          return (await dispatchRemote(refreshedMeta.originServerId)).result;
        }
      }
    }
    return remote.result;
  } finally {
    acl?.cleanup();
  }
}
