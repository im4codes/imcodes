import type { ContextNamespace, ProcessedContextClass } from '../../shared/context-types.js';
import type { ObservationClass, ObservationState } from '../../shared/memory-observation.js';
import { normalizeSummaryForFingerprint } from '../../shared/memory-fingerprint.js';
import { MEMORY_MCP_DEGRADED_REASON } from '../../shared/memory-ws.js';
import type { MemorySearchQuery, MemorySearchResultItem } from '../context/memory-search.js';
import { searchLocalMemoryForManagement, searchLocalMemorySemanticForManagement } from '../context/memory-recall-client.js';
import { projectionOwnerCache } from './memory-projection-owner-cache.js';
import {
  DaemonSharedMachineAuthorityError,
  readSharedMachineAuthorityInvalidationFromResponse,
  withSharedMachineAuthorityRetry,
  type RefreshSharedMachineAuthorityFn,
} from './shared-machine-authority.js';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import { isMemoryDaemonEnabled } from '../store/memory-daemon-switch.js';
import {
  createSharedMemoryAclSignal,
  getSharedMemoryAclEpoch,
  isEnterpriseSharedScope,
} from './shared-context-acl-state.js';

export type MemoryMcpListProjectionClass = Extract<ProcessedContextClass, 'recent_summary' | 'durable_memory_candidate'>;

export interface MemoryMcpSearchHit {
  recordKind?: 'projection' | 'observation';
  projectionId: string;
  observationId?: string;
  summary: string;
  projectionClass?: ProcessedContextClass | string;
  observationClass?: ObservationClass | string;
  observationState?: ObservationState | string;
  matchKind?: 'exact' | 'semantic' | 'trigram';
  projectId?: string;
  scope?: string;
  createdAt?: number;
  updatedAt?: number;
  relevanceScore?: number;
  source?: 'cloud' | 'local';
  /**
   * The daemon that originally produced this projection. Cloud hits carry the
   * value the server attached from `shared_context_projections.server_id`;
   * local hits are tagged with the local daemon's bound serverId so MCP output
   * is uniformly identifiable. Consumers (e.g. a future cross-server
   * `get_memory_sources` orchestrator) use this to route source lookups back
   * to the daemon whose local SQLite holds the raw events.
   */
  originServerId?: string;
}

export interface MemoryMcpSearchResult {
  items: MemoryMcpSearchHit[];
  localUnavailable?: boolean;
  degradedReasons?: string[];
}

export interface MemoryMcpListSummariesQuery {
  namespace?: MemorySearchQuery['namespace'];
  currentEnterpriseId?: string;
  repo?: string;
  userId?: string;
  includeLegacyPersonalOwner?: boolean;
  projectionClass?: MemoryMcpListProjectionClass;
  limit?: number;
}

export interface MemoryMcpSearchOptions {
  fetchImpl?: typeof fetch;
  credentials?: {
    workerUrl: string;
    serverId: string;
    token: string;
  } | null;
  loadCredentials?: () => Promise<MemoryMcpSearchOptions['credentials']>;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
  /** Fail closed on cloud calls when true and no shared-machine authority header is present (e.g. participant turns). */
  requireSharedMachineAuthority?: boolean;
}

function localMemoryDegradedReason(error: unknown): string {
  const degradedReason = error && typeof error === 'object'
    ? (error as { degradedReason?: unknown }).degradedReason
    : undefined;
  if (typeof degradedReason === 'string' && degradedReason.trim()) return degradedReason;
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (message.includes('semantic memory query embedding unavailable')) {
    return MEMORY_MCP_DEGRADED_REASON.SEMANTIC_EMBEDDING_UNAVAILABLE;
  }
  return MEMORY_MCP_DEGRADED_REASON.LOCAL_CONTEXT_STORE_UNAVAILABLE;
}

interface CloudRecallResponse {
  results?: Array<{
    id?: string;
    projectId?: string;
    class?: string;
    summary?: string;
    updatedAt?: number;
    score?: number;
    matchKind?: 'exact' | 'semantic' | 'trigram';
    source?: 'personal' | 'enterprise';
    /**
     * Added by the server in support of cross-server source resolution. The
     * field is optional in the wire schema so this client stays compatible
     * with servers that have not yet rolled out the addition.
     */
    originServerId?: string;
  }>;
}

interface CloudMemoryListResponse {
  records?: Array<{
    id?: string;
    projectId?: string;
    projectionClass?: string;
    summary?: string;
    updatedAt?: number;
    hitCount?: number;
    lastUsedAt?: number;
  }>;
}

function cleanBaseUrl(workerUrl: string): string {
  return workerUrl.replace(/\/+$/, '');
}

async function defaultLoadCredentials(): Promise<MemoryMcpSearchOptions['credentials']> {
  try {
    const { loadCredentials } = await import('../bind/bind-flow.js');
    return await loadCredentials();
  } catch {
    return null;
  }
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return 20;
  return Math.min(Math.max(1, Math.trunc(limit)), 100);
}

function clampListLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return 20;
  return Math.min(Math.max(1, Math.trunc(limit)), 100);
}

function cloudRecallUrl(workerUrl: string, serverId: string): string {
  return `${cleanBaseUrl(workerUrl)}/api/shared-context/${encodeURIComponent(serverId)}/shared-context/memory/recall`;
}

function cloudSharedMemorySearchUrl(workerUrl: string): string {
  return `${cleanBaseUrl(workerUrl)}/api/shared-context/memory/search`;
}

function cloudPersonalMemoryUrl(workerUrl: string, query: {
  projectId: string;
  projectionClass?: MemoryMcpListProjectionClass;
  limit: number;
}): string {
  const params = new URLSearchParams();
  params.set('projectId', query.projectId);
  if (query.projectionClass) params.set('projectionClass', query.projectionClass);
  params.set('limit', String(query.limit));
  return `${cleanBaseUrl(workerUrl)}/api/shared-context/personal-memory?${params.toString()}`;
}

function currentProjectId(query: { repo?: string; namespace?: Pick<ContextNamespace, 'projectId'> }): string | undefined {
  const repo = query.repo?.trim();
  if (repo) return repo;
  const namespaceProjectId = query.namespace?.projectId?.trim();
  return namespaceProjectId || undefined;
}

export async function resolveMemoryMcpCredentials(options: MemoryMcpSearchOptions): Promise<MemoryMcpSearchOptions['credentials']> {
  if (options.credentials !== undefined) return options.credentials;
  return (options.loadCredentials ?? defaultLoadCredentials)();
}

async function fetchCloudMemoryWithAuthorityRetry(
  credentials: NonNullable<MemoryMcpSearchOptions['credentials']>,
  options: MemoryMcpSearchOptions,
  url: string,
  init: { method: 'GET' | 'POST'; body?: string; signal: AbortSignal },
): Promise<Response | null> {
  try {
    return await withSharedMachineAuthorityRetry(
      {
        loadSharedMachineAuthority: options.loadSharedMachineAuthority,
        refreshSharedMachineAuthority: options.refreshSharedMachineAuthority,
      },
      async (authority) => {
        if (init.signal.aborted) return { result: null, authorityInvalidated: false };
        if (options.requireSharedMachineAuthority && !authority) {
          return { result: null, authorityInvalidated: false };
        }
        const headers = daemonServerAuthHeaders(
          { serverId: credentials.serverId, token: credentials.token, sharedMachineAuthority: authority },
          init.method === 'POST' ? { 'Content-Type': 'application/json' } : undefined,
        );
        const response = await (options.fetchImpl ?? fetch)(url, {
          method: init.method,
          headers,
          ...(init.body !== undefined ? { body: init.body } : {}),
          signal: init.signal,
        });
        return {
          result: response,
          authorityInvalidated: await readSharedMachineAuthorityInvalidationFromResponse(response),
        };
      },
    );
  } catch (err) {
    if (err instanceof DaemonSharedMachineAuthorityError) return null;
    throw err;
  }
}

async function searchCloudMemoryRecall(
  query: MemorySearchQuery,
  options: MemoryMcpSearchOptions,
  credentials: NonNullable<MemoryMcpSearchOptions['credentials']>,
): Promise<MemoryMcpSearchHit[] | null> {
  if (!credentials?.workerUrl || !credentials.serverId || !credentials.token || !query.query?.trim()) return null;
  const requestedProjectId = currentProjectId(query);
  if (!requestedProjectId) return [];

  const aclSelector = {
    actorUserId: query.userId,
    scope: query.namespace?.scope,
    enterpriseId: query.namespace?.enterpriseId,
  };
  const acl = createSharedMemoryAclSignal(undefined, aclSelector);
  try {
    const response = await fetchCloudMemoryWithAuthorityRetry(
      credentials,
      options,
      cloudRecallUrl(credentials.workerUrl, credentials.serverId),
      {
        method: 'POST',
        body: JSON.stringify({
          query: query.query,
          projectId: requestedProjectId,
          limit: clampLimit(query.limit),
          mode: 'search',
        }),
        signal: acl.signal,
      },
    );
    if (!response) return null;
    if (acl.signal.aborted || getSharedMemoryAclEpoch(aclSelector) !== acl.epoch) return null;
    if (!response.ok) return null;
    const body = await response.json().catch(() => null) as CloudRecallResponse | null;
    if (acl.signal.aborted || getSharedMemoryAclEpoch(aclSelector) !== acl.epoch) return null;
    if (!Array.isArray(body?.results)) return [];
    return body.results
      .filter((item): item is Required<Pick<NonNullable<CloudRecallResponse['results']>[number], 'id' | 'summary'>> & NonNullable<CloudRecallResponse['results']>[number] => (
        typeof item?.id === 'string'
        && item.id.trim().length > 0
        && typeof item.summary === 'string'
        && item.summary.trim().length > 0
      ))
      .filter((item) => item.projectId === requestedProjectId)
      .map((item) => ({
        projectionId: item.id,
        summary: item.summary,
        projectionClass: item.class,
        matchKind: item.matchKind,
        projectId: item.projectId,
        updatedAt: item.updatedAt,
        relevanceScore: item.score,
        scope: item.source === 'enterprise' ? 'project_shared' : 'personal',
        source: 'cloud' as const,
        ...(typeof item.originServerId === 'string' && item.originServerId.trim()
          ? { originServerId: item.originServerId.trim() }
          : {}),
      }));
  } finally {
    acl.cleanup();
  }
}

async function listCloudMemorySummaries(
  query: MemoryMcpListSummariesQuery,
  options: MemoryMcpSearchOptions,
  credentials: NonNullable<MemoryMcpSearchOptions['credentials']>,
  limit: number,
): Promise<MemoryMcpSearchHit[] | null> {
  if (!credentials?.workerUrl || !credentials.serverId || !credentials.token) return null;
  const requestedProjectId = currentProjectId(query);
  if (!requestedProjectId) return [];
  const projectionClass = query.projectionClass ?? 'recent_summary';
  const requestedScope = query.namespace?.scope;
  const aclSelector = {
    actorUserId: query.userId,
    scope: requestedScope,
    enterpriseId: query.namespace?.enterpriseId,
  };
  const acl = createSharedMemoryAclSignal(undefined, aclSelector);
  try {
    if (isEnterpriseSharedScope(requestedScope)) {
      const response = await fetchCloudMemoryWithAuthorityRetry(
        credentials,
        options,
        cloudSharedMemorySearchUrl(credentials.workerUrl),
        {
          method: 'POST',
          body: JSON.stringify({
            mode: 'list',
            scope: requestedScope,
            projectId: requestedProjectId,
            projectionClass,
            limit,
          }),
          signal: acl.signal,
        },
      );
      if (!response) return null;
      if (acl.signal.aborted || getSharedMemoryAclEpoch(aclSelector) !== acl.epoch) return null;
      if (!response.ok) return null;
      const body = await response.json().catch(() => null) as {
        results?: Array<{
          id?: string;
          scope?: string;
          class?: string;
          projectionClass?: string;
          preview?: string;
          originServerId?: string;
          projectId?: string;
          updatedAt?: number;
        }>;
      } | null;
      if (acl.signal.aborted || getSharedMemoryAclEpoch(aclSelector) !== acl.epoch) return null;
      if (!Array.isArray(body?.results)) return [];
      return body.results
        .filter((item): item is Required<Pick<NonNullable<typeof body.results>[number], 'id' | 'preview'>> & NonNullable<typeof body.results>[number] => (
          typeof item?.id === 'string'
          && item.id.trim().length > 0
          && typeof item.preview === 'string'
          && item.preview.trim().length > 0
        ))
        .filter((item) => item.projectId === requestedProjectId)
        .map((item) => ({
          recordKind: 'projection' as const,
          projectionId: item.id,
          summary: item.preview,
          projectionClass: item.projectionClass ?? item.class ?? projectionClass,
          matchKind: 'exact' as const,
          projectId: item.projectId,
          updatedAt: item.updatedAt,
          scope: (item.scope ?? requestedScope) as NonNullable<MemoryMcpSearchHit['scope']>,
          source: 'cloud' as const,
          ...(typeof item.originServerId === 'string' && item.originServerId.trim()
            ? { originServerId: item.originServerId.trim() }
            : {}),
        }));
    }

    const response = await fetchCloudMemoryWithAuthorityRetry(
      credentials,
      options,
      cloudPersonalMemoryUrl(credentials.workerUrl, {
        projectId: requestedProjectId,
        projectionClass,
        limit,
      }),
      {
        method: 'GET',
        signal: acl.signal,
      },
    );
    if (!response) return null;
    if (acl.signal.aborted || getSharedMemoryAclEpoch(aclSelector) !== acl.epoch) return null;
    if (!response.ok) return null;
    const body = await response.json().catch(() => null) as CloudMemoryListResponse | null;
    if (acl.signal.aborted || getSharedMemoryAclEpoch(aclSelector) !== acl.epoch) return null;
    if (!Array.isArray(body?.records)) return [];
    return body.records
      .filter((item): item is Required<Pick<NonNullable<CloudMemoryListResponse['records']>[number], 'id' | 'summary'>> & NonNullable<CloudMemoryListResponse['records']>[number] => (
        typeof item?.id === 'string'
        && item.id.trim().length > 0
        && typeof item.summary === 'string'
        && item.summary.trim().length > 0
      ))
      .filter((item) => item.projectId === requestedProjectId)
      .filter((item) => !item.projectionClass || item.projectionClass === projectionClass)
      .map((item) => ({
        recordKind: 'projection' as const,
        projectionId: item.id,
        summary: item.summary,
        projectionClass: item.projectionClass ?? projectionClass,
        matchKind: 'exact' as const,
        projectId: item.projectId,
        updatedAt: item.updatedAt,
        scope: 'personal',
        source: 'cloud' as const,
      }));
  } finally {
    acl.cleanup();
  }
}

async function searchLocalRecall(
  query: MemorySearchQuery,
  localServerId: string | undefined,
): Promise<MemoryMcpSearchHit[]> {
  // R5 MCP recall via the context-store worker. Do not reuse the R1
  // front-of-turn facade: local unavailable/timeout must be reported as
  // degraded metadata by the caller rather than silently returning empty.
  try {
    const result = await searchLocalMemorySemanticForManagement(query);
    return mapLocalSearchItems(result.items, localServerId);
  } catch (error) {
    if (localMemoryDegradedReason(error) !== MEMORY_MCP_DEGRADED_REASON.SEMANTIC_EMBEDDING_UNAVAILABLE) {
      throw error;
    }
    // MCP `search_memory` is also used for exact/source lookup workflows. A
    // cold or unavailable embedding model should degrade semantic ranking, not
    // make freshly persisted exact text undiscoverable. Fall back to the R5
    // bounded substring worker while preserving the stronger failure behavior
    // for real context-store outages.
    const fallback = await searchLocalMemoryForManagement(query);
    return mapLocalSearchItems(fallback.items, localServerId);
  }
}

function mapLocalSearchItems(
  items: MemorySearchResultItem[],
  localServerId: string | undefined,
): MemoryMcpSearchHit[] {
  return items.map((item) => ({
    recordKind: item.type === 'observation' ? 'observation' as const : 'projection' as const,
    projectionId: item.id,
    ...(item.type === 'observation' ? { observationId: item.id } : {}),
    summary: item.summary,
    projectionClass: item.projectionClass,
    observationClass: item.observationClass,
    observationState: item.observationState,
    matchKind: item.matchKind,
    projectId: item.projectId,
    scope: item.scope,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    relevanceScore: item.relevanceScore,
    source: 'local' as const,
    // Local-source hits live in this daemon's own SQLite file, so they are
    // implicitly owned by this server. Stamping the local daemon's bound
    // serverId here keeps the hit shape uniform with cloud results — every
    // hit a consumer sees can be routed (eventually) to the right daemon
    // without per-source-type branching downstream.
    ...(localServerId ? { originServerId: localServerId } : {}),
  }));
}

async function listLocalMemorySummaries(
  query: MemoryMcpListSummariesQuery,
  localServerId: string | undefined,
  limit: number,
): Promise<MemoryMcpSearchHit[]> {
  const requestedProjectId = currentProjectId(query);
  if (!requestedProjectId) return [];
  const namespace = query.namespace
    ? { ...query.namespace, projectId: requestedProjectId }
    : undefined;
  const local = await searchLocalMemoryForManagement({
    namespace,
    currentEnterpriseId: query.currentEnterpriseId,
    repo: requestedProjectId,
    userId: namespace?.userId ?? query.userId,
    includeLegacyPersonalOwner: query.includeLegacyPersonalOwner,
    projectionClass: query.projectionClass ?? 'recent_summary',
    includeObservations: false,
    limit: Math.max(limit * 2, limit),
  });
  return local.items
    .filter((item) => item.type === 'processed')
    .map((item) => ({
      recordKind: 'projection' as const,
      projectionId: item.id,
      summary: item.summary,
      projectionClass: item.projectionClass,
      matchKind: 'exact' as const,
      projectId: item.projectId,
      scope: item.scope,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      relevanceScore: item.relevanceScore,
      source: 'local' as const,
      ...(localServerId ? { originServerId: localServerId } : {}),
    }));
}

function dedupeAndLimit(items: MemoryMcpSearchHit[], limit: number): MemoryMcpSearchHit[] {
  const matchKindRank = { exact: 0, semantic: 1, trigram: 2 } satisfies Record<'exact' | 'semantic' | 'trigram', number>;
  const itemRank = (item: MemoryMcpSearchHit): number => {
    if (item.observationId || item.recordKind === 'observation') return item.observationClass === 'preference' ? 0 : 1;
    if (item.projectionClass === 'durable_memory_candidate') return 2;
    return 3;
  };
  items.sort((a, b) => {
    const aMatch = a.matchKind ? matchKindRank[a.matchKind] : 3;
    const bMatch = b.matchKind ? matchKindRank[b.matchKind] : 3;
    if (aMatch !== bMatch) return aMatch - bMatch;
    const itemDiff = itemRank(a) - itemRank(b);
    if (itemDiff !== 0) return itemDiff;
    if ((b.relevanceScore ?? 0) !== (a.relevanceScore ?? 0)) return (b.relevanceScore ?? 0) - (a.relevanceScore ?? 0);
    return (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0);
  });
  const seen = new Set<string>();
  const out: MemoryMcpSearchHit[] = [];
  for (const item of items) {
    const key = item.projectionId
      ? `id:${item.projectionId}`
      : item.observationId
        ? `observation:${item.observationId}`
      : `summary:${item.projectionClass ?? ''}:${normalizeSummaryForFingerprint(item.summary)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

function dedupeSummaryListAndLimit(items: MemoryMcpSearchHit[], limit: number): MemoryMcpSearchHit[] {
  items.sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0));
  const seen = new Set<string>();
  const out: MemoryMcpSearchHit[] = [];
  for (const item of items) {
    const key = item.projectionId
      ? `id:${item.projectionId}`
      : `summary:${item.projectionClass ?? ''}:${normalizeSummaryForFingerprint(item.summary)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

export async function searchMcpMemoryRecall(query: MemorySearchQuery, options: MemoryMcpSearchOptions = {}): Promise<MemoryMcpSearchResult> {
  if (!isMemoryDaemonEnabled()) return { items: [] };
  const limit = clampLimit(query.limit);
  const requestedProjectId = currentProjectId(query);
  if (!requestedProjectId) return { items: [] };
  const scopedQuery: MemorySearchQuery = {
    ...query,
    repo: requestedProjectId,
    namespace: query.namespace
      ? { ...query.namespace, projectId: requestedProjectId }
      : query.namespace,
  };
  const aclSelector = {
    actorUserId: scopedQuery.userId,
    scope: scopedQuery.namespace?.scope,
    enterpriseId: scopedQuery.namespace?.enterpriseId,
  };
  const startAclEpoch = getSharedMemoryAclEpoch(aclSelector);
  // Resolve credentials once so cloud and local paths share the same
  // serverId view of the world. The cloud path consumes workerUrl + token;
  // the local path only needs `serverId` to stamp `originServerId` on hits.
  // If credentials are unavailable (offline / unbound daemon), local hits
  // simply omit `originServerId` — backward-compatible with older clients.
  const credentials = await resolveMemoryMcpCredentials(options).catch(() => null);
  const localServerId = credentials?.serverId && credentials.serverId.trim()
    ? credentials.serverId.trim()
    : undefined;
  let localUnavailable = false;
  const degradedReasons = new Set<string>();
  const [cloud, rawLocal] = await Promise.all([
    credentials
      ? searchCloudMemoryRecall(scopedQuery, options, credentials).catch(() => null)
      : Promise.resolve(null),
    searchLocalRecall(scopedQuery, localServerId).catch((error) => {
      localUnavailable = true;
      degradedReasons.add(localMemoryDegradedReason(error));
      return [] as MemoryMcpSearchHit[];
    }),
  ]);
  const aclChanged = getSharedMemoryAclEpoch(aclSelector) !== startAclEpoch;
  // Shared enterprise projections MUST come strictly from server-confirmed active cloud hits
  // (and never merge unconfirmed local shared SQLite rows, even when cloud returns 200 empty []).
  // Personal and user_private scopes remain offline-capable via local SQLite.
  const cloudVerified = credentials !== null && cloud !== null && !aclChanged;
  const effectiveCloud = cloudVerified ? cloud : [];
  const local = rawLocal.filter((item) => !isEnterpriseSharedScope(item.scope));
  if (!cloudVerified && isEnterpriseSharedScope(scopedQuery.namespace?.scope)) {
    degradedReasons.add('shared_scope_unavailable');
  }
  const items = dedupeAndLimit([...effectiveCloud, ...local].filter((item) => item.projectId === requestedProjectId), limit);
  // Populate the projection-owner LRU ONLY when ACL epoch is unchanged.
  if (!aclChanged) {
    for (const item of items) {
      if (item.recordKind !== 'observation' && item.projectionId && item.originServerId) {
        projectionOwnerCache.set(item.projectionId, item.originServerId);
      }
    }
  }
  return {
    items,
    ...(localUnavailable ? { localUnavailable: true } : {}),
    ...(degradedReasons.size > 0 ? { degradedReasons: [...degradedReasons] } : {}),
  };
}

export async function listMcpMemorySummaries(query: MemoryMcpListSummariesQuery, options: MemoryMcpSearchOptions = {}): Promise<MemoryMcpSearchResult> {
  if (!isMemoryDaemonEnabled()) return { items: [] };
  const limit = clampListLimit(query.limit);
  const requestedProjectId = currentProjectId(query);
  if (!requestedProjectId) return { items: [] };
  const scopedQuery: MemoryMcpListSummariesQuery = {
    ...query,
    repo: requestedProjectId,
    namespace: query.namespace
      ? { ...query.namespace, projectId: requestedProjectId }
      : query.namespace,
  };
  const aclSelector = {
    actorUserId: scopedQuery.userId,
    scope: scopedQuery.namespace?.scope,
    enterpriseId: scopedQuery.namespace?.enterpriseId,
  };
  const startAclEpoch = getSharedMemoryAclEpoch(aclSelector);
  const credentials = await resolveMemoryMcpCredentials(options).catch(() => null);
  const localServerId = credentials?.serverId && credentials.serverId.trim()
    ? credentials.serverId.trim()
    : undefined;
  let localUnavailable = false;
  const degradedReasons = new Set<string>();
  const [cloud, rawLocal] = await Promise.all([
    credentials
      ? listCloudMemorySummaries(scopedQuery, options, credentials, limit).catch(() => null)
      : Promise.resolve(null),
    listLocalMemorySummaries(scopedQuery, localServerId, limit).catch((error) => {
      localUnavailable = true;
      degradedReasons.add(localMemoryDegradedReason(error));
      return [] as MemoryMcpSearchHit[];
    }),
  ]);
  const aclChanged = getSharedMemoryAclEpoch(aclSelector) !== startAclEpoch;
  const cloudVerified = credentials !== null && cloud !== null && !aclChanged;
  const effectiveCloud = cloudVerified ? cloud : [];
  const local = rawLocal.filter((item) => !isEnterpriseSharedScope(item.scope));
  if (!cloudVerified && isEnterpriseSharedScope(scopedQuery.namespace?.scope)) {
    degradedReasons.add('shared_scope_unavailable');
  }
  const items = dedupeSummaryListAndLimit([...effectiveCloud, ...local].filter((item) => item.projectId === requestedProjectId), limit);
  if (!aclChanged) {
    for (const item of items) {
      if (item.recordKind !== 'observation' && item.projectionId && item.originServerId) {
        projectionOwnerCache.set(item.projectionId, item.originServerId);
      }
    }
  }
  return {
    items,
    ...(localUnavailable ? { localUnavailable: true } : {}),
    ...(degradedReasons.size > 0 ? { degradedReasons: [...degradedReasons] } : {}),
  };
}
