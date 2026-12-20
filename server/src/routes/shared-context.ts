import { Hono, type Context } from 'hono';
import type { Env } from '../env.js';
import { requireAuth, resolveServerRole } from '../security/authorization.js';
import { daemonScopeFailure, resolveDaemonCallerAuthority } from '../security/daemon-scope.js';
import { randomHex } from '../security/crypto.js';
import { logAudit } from '../security/audit.js';
import {
  formatHostWithNonDefaultPort,
  isValidNetworkPort,
  parseCanonicalRepositoryKey,
  parseRemoteTarget,
  parseRemoteUrl,
} from '../../../shared/canonical-repo.js';
import { classifyTimestampFreshness } from '../../../shared/context-freshness.js';
import type { ContextMemoryProjectView, ContextMemoryRecordView, ContextMemoryStatsView, ContextMemoryView } from '../../../shared/context-types.js';
import { computeRelevanceScore, applyRecallCapRule, type ProjectionClass } from '../../../shared/memory-scoring.js';
import { normalizeSharedContextRuntimeConfig } from '../../../shared/shared-context-runtime-config.js';
import { isTemplatePrompt, isTemplateOriginSummary, isImperativeCommand } from '../../../shared/template-prompt-patterns.js';
import { isMemoryNoiseSummary } from '../../../shared/memory-noise-patterns.js';
import { normalizeSummaryForFingerprint } from '../../../shared/memory-fingerprint.js';
import { isMemoryOrigin, type MemoryOrigin } from '../../../shared/memory-origin.js';
import {
  isMemoryScope,
  MEMORY_RETIREMENT_ALLOW,
  MEMORY_RETIREMENT_EVENT,
  REPLICABLE_SHARED_PROJECTION_SCOPES,
} from '../../../shared/memory-scope.js';
import {
  MEMORY_FEATURE_CONFIG_PREF_KEY,
  parseMemoryFeatureFlagValuesJson,
  type MemoryFeatureFlag,
  type MemoryFeatureFlagValues,
} from '../../../shared/feature-flags.js';
import { searchSemanticMemoryView } from '../util/semantic-memory-view.js';
import { clampIntLimit } from '../util/clamp-int-limit.js';
import logger from '../util/logger.js';
import { applyRuntimeAuthoredContextBudget } from '../memory/authored-context-runtime.js';
import {
  broadcastSharedContextAclInvalidated,
  deletePersonalMemoryProjection,
  recordSharedContextAclInvalidation,
  retireSharedContextProjectionInTx,
  type RetireSharedContextProjectionOutcome,
} from '../util/memory-delete.js';
import {
  authoredContextScopeForBinding,
  compareRuntimeAuthoredContextBindings,
  expandSearchRequestScope,
  isMemoryFeatureEnabled,
  isSearchRequestScope,
  isAuthoredContextScope,
  isSharedProjectionScope,
  matchesAuthoredContextPathPattern,
  MEMORY_FEATURES,
  sameShapeMemoryLookupEnvelope,
  sameShapeSearchEnvelope,
  type AuthoredContextScope,
  type MemoryScope,
  type SearchRequestScope,
  type SharedProjectionScope,
} from '../memory/scope-policy.js';
import {
  computeProjectionContentHash,
  consumeCitationCountRateLimit,
  deriveCitationIdempotencyKey,
} from '../memory/citation.js';
import { getUserPref } from '../db/queries.js';
import { getLoadedEnterpriseServerPlugin } from '../enterprise-host.js';
import {
  fetchAuthorizedPagedRows,
  resolveSharedMemoryReadScope,
  verifySharedProjectionReadAccess,
} from '../util/shared-context-auth.js';

type EnterpriseRole = 'owner' | 'admin' | 'member';
type BindingMode = 'required' | 'advisory';
type DocumentKind = 'coding_standard' | 'architecture_guideline' | 'repo_playbook' | 'knowledge_doc';
type RepositoryAliasReason = 'ssh-https-equivalent' | 'explicit-migration';

const SLOW_MEMORY_SEARCH_MS = 200;
const TRIGRAM_FALLBACK_SCAN_LIMIT = 5000;

export const sharedContextRoutes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
sharedContextRoutes.use('*', requireAuth());
type SharedContextRouteContext = Context<{ Bindings: Env; Variables: { userId: string; role: string } }>;

async function getCurrentUserMemoryFeatureFlags(c: SharedContextRouteContext): Promise<MemoryFeatureFlagValues> {
  const userId = c.get('userId' as never) as string;
  return parseMemoryFeatureFlagValuesJson(await getUserPref(c.env.DB, userId, MEMORY_FEATURE_CONFIG_PREF_KEY));
}

function isUserMemoryFeatureEnabled(
  c: SharedContextRouteContext,
  feature: MemoryFeatureFlag,
  flags: MemoryFeatureFlagValues,
): boolean {
  return isMemoryFeatureEnabled(c.env, feature, flags);
}

async function getEnterpriseRole(db: Env['DB'], enterpriseId: string, userId: string): Promise<EnterpriseRole | null> {
  const plugin = getLoadedEnterpriseServerPlugin();
  if (plugin?.resolveSharedContextEnterpriseRole) {
    const resolved = await plugin.resolveSharedContextEnterpriseRole(db, enterpriseId, userId);
    if (resolved.managed) {
      return resolved.role;
    }
  }
  const row = await db.queryOne<{ role: EnterpriseRole }>(
    'SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2',
    [enterpriseId, userId],
  );
  return row?.role ?? null;
}

async function requireEnterpriseRole(
  c: SharedContextRouteContext,
  enterpriseId: string,
  minRole: EnterpriseRole,
): Promise<{ userId: string; role: EnterpriseRole } | Response> {
  const userId = c.get('userId' as never) as string;
  const role = await getEnterpriseRole(c.env.DB, enterpriseId, userId);
  if (!role) return sameShapeNotFound(c);
  const rank: Record<EnterpriseRole, number> = { owner: 3, admin: 2, member: 1 };
  if (rank[role] < rank[minRole]) {
    return c.json({ error: 'forbidden' }, 403);
  }
  return { userId, role };
}

function isDocumentKind(value: unknown): value is DocumentKind {
  return value === 'coding_standard' || value === 'architecture_guideline' || value === 'repo_playbook' || value === 'knowledge_doc';
}

function isBindingMode(value: unknown): value is BindingMode {
  return value === 'required' || value === 'advisory';
}

function isRepositoryAliasReason(value: unknown): value is RepositoryAliasReason {
  return value === 'ssh-https-equivalent' || value === 'explicit-migration';
}

const ALIAS_HOST_PATTERN = /^(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(?::\d{1,5})?$/;

async function validateRepositoryAliasMutation(
  canonicalRepoId: string,
  aliasRepoId: string,
  reason: RepositoryAliasReason,
  resolveTrustedSshEndpoint?: Env['resolveSshAliasEndpoint'],
): Promise<{ ok: true } | { ok: false; error: string }> {
  const canonical = parseCanonicalRepositoryKey(canonicalRepoId);
  if (!canonical) return { ok: false, error: 'invalid_canonical_repo_id' };

  const aliasRemoteTarget = parseRemoteTarget(aliasRepoId);
  const aliasRemote = aliasRemoteTarget ?? parseRemoteUrl(aliasRepoId);
  const aliasCanonical = aliasRemote ? null : parseCanonicalRepositoryKey(aliasRepoId);
  const aliasParts = aliasRemote ?? aliasCanonical;
  let aliasHost = aliasParts?.host.toLowerCase();
  const aliasOwner = aliasParts?.owner.toLowerCase();
  const aliasRepo = aliasParts?.repo.toLowerCase();
  if (!aliasHost || !aliasOwner || !aliasRepo) return { ok: false, error: 'invalid_alias' };
  if (canonical.owner !== aliasOwner || canonical.repo !== aliasRepo) {
    return { ok: false, error: 'invalid_alias_target' };
  }

  let aliasEquivalenceProven = true;
  // Never trust client-reported host fields or raw SSH strings as equivalence proof; OpenSSH
  // HostName/Port can rewrite even public domains or explicit-port IPs, so SSH/SCP equivalence
  // requires a trusted server-verified host+port (or verified host + explicit CLI port).
  if (aliasRemoteTarget && (aliasRemoteTarget.kind === 'scp' || aliasRemoteTarget.protocol === 'ssh')) {
    let trusted: { hostname: string; port?: string | number | null } | null = null;
    if (resolveTrustedSshEndpoint) {
      try {
        trusted = await Promise.resolve(resolveTrustedSshEndpoint(aliasRemoteTarget.hostname, {
          ...(aliasRemoteTarget.username ? { username: aliasRemoteTarget.username } : {}),
          ...(aliasRemoteTarget.port ? { port: aliasRemoteTarget.port } : {}),
          hasExplicitPort: aliasRemoteTarget.hasExplicitPort,
        }));
      } catch {
        trusted = null;
      }
    }

    let trustedApplied = false;
    if (trusted && typeof trusted.hostname === 'string' && trusted.hostname.trim()) {
      const rawHost = trusted.hostname.trim().toLowerCase();
      const bracketedHost = rawHost.includes(':') && !rawHost.startsWith('[') ? `[${rawHost}]` : rawHost;
      const rawTrustedPort = trusted.port === undefined || trusted.port === null ? '' : String(trusted.port).trim();
      const trustedPortValid = rawTrustedPort === ''
        ? aliasRemoteTarget.hasExplicitPort
        : isValidNetworkPort(rawTrustedPort);
      const effectivePort = aliasRemoteTarget.hasExplicitPort
        ? (aliasRemoteTarget.port?.trim() ?? '')
        : rawTrustedPort;
      if (
        !rawHost.startsWith('-')
        && ALIAS_HOST_PATTERN.test(bracketedHost)
        && trustedPortValid
        && isValidNetworkPort(effectivePort)
      ) {
        aliasHost = formatHostWithNonDefaultPort(bracketedHost, effectivePort, '22').toLowerCase();
        trustedApplied = true;
      }
    }

    if (!trustedApplied) {
      aliasEquivalenceProven = false;
    }
  }

  if ((!aliasEquivalenceProven || canonical.host !== aliasHost) && reason !== 'explicit-migration') {
    return { ok: false, error: 'explicit_migration_required' };
  }
  if (aliasEquivalenceProven && canonical.host === aliasHost && reason === 'explicit-migration') {
    return { ok: false, error: 'redundant_migration_reason' };
  }
  return { ok: true };
}

async function readJsonBody<T>(c: SharedContextRouteContext): Promise<T | null> {
  return await c.req.json().catch(() => null) as T | null;
}

function sameShapeNotFound(c: SharedContextRouteContext): Response {
  return c.json(sameShapeMemoryLookupEnvelope(), 404);
}

type EnrollmentVisibilityState =
  | 'unenrolled'
  | 'active'
  | 'pending_removal'
  | 'removed';

type RetrievalMode =
  | 'personal_only'
  | 'shared_active'
  | 'policy_bound_default_deny'
  | 'cleanup_only';

function computeVisibility(state: EnrollmentVisibilityState, remoteProcessedPresent: boolean): {
  visibilityState: EnrollmentVisibilityState;
  retrievalMode: RetrievalMode;
} {
  if (state === 'active') {
    return { visibilityState: state, retrievalMode: 'shared_active' };
  }
  if (state === 'pending_removal') {
    return { visibilityState: state, retrievalMode: 'policy_bound_default_deny' };
  }
  if (state === 'removed') {
    return {
      visibilityState: state,
      retrievalMode: remoteProcessedPresent ? 'cleanup_only' : 'personal_only',
    };
  }
  return { visibilityState: 'unenrolled', retrievalMode: 'personal_only' };
}

type RuntimeAuthoredContextRow = {
  binding_id: string;
  binding_mode: BindingMode;
  workspace_id: string | null;
  enrollment_id: string | null;
  applicability_repo_id: string | null;
  applicability_language: string | null;
  applicability_path_pattern: string | null;
  version_id: string;
  content: string;
};

type RuntimeAuthoredContextFilter = {
  canonicalRepoId: string | null;
  workspaceId: string | null;
  enrollmentId: string | null;
  language: string | null;
  filePath: string | null;
};

const DEFAULT_REMOTE_PROCESSED_FRESH_MS = 6 * 60 * 60 * 1000;

function getRemoteProcessedFreshMs(): number {
  const raw = process.env.IMCODES_REMOTE_PROCESSED_FRESH_MS;
  if (!raw) return DEFAULT_REMOTE_PROCESSED_FRESH_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_REMOTE_PROCESSED_FRESH_MS;
}

function matchesMemoryQuery(summary: string, content: unknown, query: string): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return true;
  return `${summary}\n${JSON.stringify(content ?? {})}`.toLowerCase().includes(normalized);
}

function escapeSqlLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function buildLexicalLikePatterns(query: string): string[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [];
  const patterns = new Set<string>();
  patterns.add(`%${escapeSqlLikePattern(normalized)}%`);
  const tokens = normalized
    .split(/[^\p{L}\p{N}._@-]+/u)
    .map((token) => token.trim())
    .filter((token) => token.length >= 3 || /[\d\u4e00-\u9fff]/.test(token));
  for (const token of tokens) patterns.add(`%${escapeSqlLikePattern(token)}%`);
  const ips = normalized.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? [];
  for (const ip of ips) patterns.add(`%${escapeSqlLikePattern(ip)}%`);
  return [...patterns].slice(0, 32);
}

type MemoryStatsRow = {
  total_records?: number | null;
  recent_summary_count?: number | null;
  durable_candidate_count?: number | null;
  project_count?: number | null;
};

type MemoryProjectStatsRow = {
  project_id: string;
  total_records?: number | null;
  recent_summary_count?: number | null;
  durable_candidate_count?: number | null;
  updated_at?: number | null;
};

type MemoryRecordRow = {
  id: string;
  scope: SharedProjectionScope;
  project_id: string;
  projection_class: 'recent_summary' | 'durable_memory_candidate';
  source_event_ids_json: string | string[];
  summary: string;
  content_json?: string | Record<string, unknown> | null;
  updated_at: number;
  hit_count?: number | null;
  last_used_at?: number | null;
  status?: 'active' | 'archived' | null;
};

function parseRecordContent(raw: string | Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function metadataUserId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function buildMemoryStatsView(
  row: MemoryStatsRow | null | undefined,
  matchedRecords: number,
): ContextMemoryStatsView {
  return {
    totalRecords: row?.total_records ?? 0,
    matchedRecords,
    recentSummaryCount: row?.recent_summary_count ?? 0,
    durableCandidateCount: row?.durable_candidate_count ?? 0,
    projectCount: row?.project_count ?? 0,
    stagedEventCount: 0,
    dirtyTargetCount: 0,
    pendingJobCount: 0,
  };
}

function mapMemoryRecordRows(rows: MemoryRecordRow[]): ContextMemoryRecordView[] {
  return rows.map((row) => {
    const content = parseRecordContent(row.content_json);
    const ownerUserId = metadataUserId(content.ownerUserId) ?? metadataUserId(content.ownedByUserId) ?? metadataUserId(content.userId);
    const createdByUserId = metadataUserId(content.createdByUserId) ?? metadataUserId(content.authorUserId) ?? ownerUserId;
    return {
      id: row.id,
      scope: row.scope,
      projectId: row.project_id,
      ownerUserId,
      createdByUserId,
      updatedByUserId: metadataUserId(content.updatedByUserId) ?? createdByUserId,
      summary: row.summary,
      projectionClass: row.projection_class,
      sourceEventCount: Array.isArray(row.source_event_ids_json)
        ? row.source_event_ids_json.length
        : JSON.parse(row.source_event_ids_json || '[]').length,
      updatedAt: row.updated_at,
      hitCount: row.hit_count ?? 0,
      lastUsedAt: row.last_used_at ?? undefined,
      status: row.status ?? 'active',
    };
  });
}

function mapMemoryProjectRows(rows: MemoryProjectStatsRow[]): ContextMemoryProjectView[] {
  return rows
    .filter((row) => row.project_id)
    .map((row) => ({
      projectId: row.project_id,
      displayName: row.project_id,
      totalRecords: row.total_records ?? 0,
      recentSummaryCount: row.recent_summary_count ?? 0,
      durableCandidateCount: row.durable_candidate_count ?? 0,
      updatedAt: row.updated_at ?? undefined,
    }));
}

function buildMemoryProjectsFromRows(rows: Array<Pick<MemoryProjectStatsRow, 'project_id'> & {
  projection_class: 'recent_summary' | 'durable_memory_candidate';
  updated_at: number;
}>): ContextMemoryProjectView[] {
  const projects = new Map<string, ContextMemoryProjectView>();
  for (const row of rows) {
    if (!row.project_id) continue;
    const current = projects.get(row.project_id) ?? {
      projectId: row.project_id,
      displayName: row.project_id,
      totalRecords: 0,
      recentSummaryCount: 0,
      durableCandidateCount: 0,
      updatedAt: row.updated_at,
    };
    current.totalRecords += 1;
    if (row.projection_class === 'recent_summary') current.recentSummaryCount += 1;
    if (row.projection_class === 'durable_memory_candidate') current.durableCandidateCount += 1;
    current.updatedAt = Math.max(current.updatedAt ?? 0, row.updated_at ?? 0) || undefined;
    projects.set(row.project_id, current);
  }
  return Array.from(projects.values())
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || b.totalRecords - a.totalRecords || a.projectId.localeCompare(b.projectId))
    .slice(0, 200);
}

function buildSharedMemoryResponse(
  rows: Array<{
    id: string;
    scope: SharedProjectionScope;
    project_id: string;
    projection_class: 'recent_summary' | 'durable_memory_candidate';
    source_event_ids_json: string | string[];
    summary: string;
    content_json: string | Record<string, unknown> | null;
    updated_at: number;
    hit_count?: number | null;
    last_used_at?: number | null;
    status?: 'active' | 'archived' | null;
  }>,
  query?: string,
  limit = 20,
): ContextMemoryView {
  const normalizedQuery = query?.trim() ?? '';
  const cleanRows = rows.filter((row) => !isMemoryNoiseSummary(row.summary));
  const filtered = cleanRows.filter((row) => matchesMemoryQuery(
    row.summary,
    typeof row.content_json === 'string' ? JSON.parse(row.content_json) : row.content_json,
    normalizedQuery,
  ));
  const projectIds = new Set(cleanRows.map((row) => row.project_id));
  return {
    stats: buildMemoryStatsView({
      total_records: cleanRows.length,
      recent_summary_count: cleanRows.filter((row) => row.projection_class === 'recent_summary').length,
      durable_candidate_count: cleanRows.filter((row) => row.projection_class === 'durable_memory_candidate').length,
      project_count: projectIds.size,
    }, filtered.length),
    records: mapMemoryRecordRows(filtered.slice(0, limit)),
    projects: buildMemoryProjectsFromRows(cleanRows),
  };
}

sharedContextRoutes.delete('/personal-memory/:memoryId', async (c) => {
  const authority = await resolveDaemonCallerAuthority(c);
  if (!authority.ok) return daemonScopeFailure(c, authority);
  const userId = authority.actorUserId;
  const memoryId = c.req.param('memoryId');
  if (!memoryId) return c.json({ error: 'missing_memory_id' }, 400);
  const deleted = await deletePersonalMemoryProjection(c.env.DB, userId, memoryId);
  if (!deleted) return c.json({ error: 'not_found' }, 404);
  await logAudit({ userId, action: 'shared_context.personal_memory_deleted', details: { memoryId } }, c.env.DB);
  return c.json({ ok: true, id: memoryId });
});

sharedContextRoutes.get('/personal-memory', async (c) => {
  const authority = await resolveDaemonCallerAuthority(c);
  if (!authority.ok) return daemonScopeFailure(c, authority);
  const userId = authority.actorUserId;
  const projectId = c.req.query('projectId')?.trim();
  const projectionClass = c.req.query('projectionClass') === 'recent_summary' || c.req.query('projectionClass') === 'durable_memory_candidate'
    ? c.req.query('projectionClass') as 'recent_summary' | 'durable_memory_candidate'
    : undefined;
  const query = c.req.query('query')?.trim();
  const limit = clampIntLimit(c.req.query('limit'), 20, 1, 100);

  if (query) {
    const semanticView = await searchSemanticMemoryView({
      db: c.env.DB,
      userId,
      scope: 'personal',
      query,
      projectId: projectId || undefined,
      projectionClass,
      limit,
    });
    if (semanticView) return c.json(semanticView);
  }

  if (!query) {
    const stats = await c.env.DB.queryOne<MemoryStatsRow>(
      `SELECT COUNT(*)::int AS total_records,
              COUNT(*) FILTER (WHERE projection_class = 'recent_summary')::int AS recent_summary_count,
              COUNT(*) FILTER (WHERE projection_class = 'durable_memory_candidate')::int AS durable_candidate_count,
              COUNT(DISTINCT project_id)::int AS project_count
       FROM shared_context_projections
       WHERE user_id = $1
         AND scope = 'personal'
         AND status = 'active'
         ${projectId ? 'AND project_id = $2' : ''}
         ${projectionClass ? `AND projection_class = $${projectId ? 3 : 2}` : ''}`,
      [userId, ...(projectId ? [projectId] : []), ...(projectionClass ? [projectionClass] : [])],
    );
    const rows = await c.env.DB.query<MemoryRecordRow>(
      `SELECT id, scope, project_id, projection_class, source_event_ids_json, summary, updated_at, hit_count, last_used_at, status
       FROM shared_context_projections
       WHERE user_id = $1
         AND scope = 'personal'
         AND status = 'active'
         ${projectId ? 'AND project_id = $2' : ''}
         ${projectionClass ? `AND projection_class = $${projectId ? 3 : 2}` : ''}
       ORDER BY updated_at DESC
       LIMIT $${projectId ? (projectionClass ? 4 : 3) : (projectionClass ? 3 : 2)}`,
      [userId, ...(projectId ? [projectId] : []), ...(projectionClass ? [projectionClass] : []), limit],
    );
    const projectRows = await c.env.DB.query<MemoryProjectStatsRow>(
      `SELECT project_id,
              COUNT(*)::int AS total_records,
              COUNT(*) FILTER (WHERE projection_class = 'recent_summary')::int AS recent_summary_count,
              COUNT(*) FILTER (WHERE projection_class = 'durable_memory_candidate')::int AS durable_candidate_count,
              MAX(updated_at) AS updated_at
       FROM shared_context_projections
       WHERE user_id = $1
         AND scope = 'personal'
         AND status = 'active'
         ${projectId ? 'AND project_id = $2' : ''}
         ${projectionClass ? `AND projection_class = $${projectId ? 3 : 2}` : ''}
       GROUP BY project_id
       ORDER BY MAX(updated_at) DESC
       LIMIT 200`,
      [userId, ...(projectId ? [projectId] : []), ...(projectionClass ? [projectionClass] : [])],
    );
    return c.json({
      stats: buildMemoryStatsView(stats, stats?.total_records ?? 0),
      records: mapMemoryRecordRows(rows.filter((row) => !isMemoryNoiseSummary(row.summary))),
      projects: mapMemoryProjectRows(projectRows),
    });
  }

  const rows = await c.env.DB.query<{
    id: string;
    scope: 'personal';
    project_id: string;
    projection_class: 'recent_summary' | 'durable_memory_candidate';
    source_event_ids_json: string | string[];
    summary: string;
    content_json: string | Record<string, unknown> | null;
    updated_at: number;
    hit_count?: number | null;
    last_used_at?: number | null;
    status?: 'active' | 'archived' | null;
  }>(
    `SELECT id, scope, project_id, projection_class, source_event_ids_json, summary, content_json, updated_at, hit_count, last_used_at, status
     FROM shared_context_projections
     WHERE user_id = $1
       AND scope = 'personal'
       AND status = 'active'
       ${projectId ? 'AND project_id = $2' : ''}
       ${projectionClass ? `AND projection_class = $${projectId ? 3 : 2}` : ''}
     ORDER BY updated_at DESC`,
    [userId, ...(projectId ? [projectId] : []), ...(projectionClass ? [projectionClass] : [])],
  );
  return c.json(buildSharedMemoryResponse(rows, query, limit));
});

sharedContextRoutes.post('/memory/search', async (c) => {
  const authority = await resolveDaemonCallerAuthority(c);
  if (!authority.ok) return daemonScopeFailure(c, authority);
  const userId = authority.actorUserId;
  const body = await readJsonBody<{
    query?: string;
    scope?: SearchRequestScope;
    projectId?: string;
    limit?: number;
    excludeSourceSessionName?: string;
    mode?: 'search' | 'list';
    projectionClass?: 'recent_summary' | 'durable_memory_candidate';
  }>(c);
  const query = body?.query?.trim() ?? '';
  const listMode = body?.mode === 'list' || body?.projectionClass === 'recent_summary' || body?.projectionClass === 'durable_memory_candidate';
  const projectionClass = body?.projectionClass === 'recent_summary' || body?.projectionClass === 'durable_memory_candidate'
    ? body.projectionClass
    : null;
  if (!query && !listMode) {
    return c.json(sameShapeSearchEnvelope());
  }
  const featureFlags = await getCurrentUserMemoryFeatureFlags(c);
  if (!isUserMemoryFeatureEnabled(c, MEMORY_FEATURES.quickSearch, featureFlags)) {
    return c.json(sameShapeSearchEnvelope());
  }
  const requestedScope = isSearchRequestScope(body?.scope) ? body.scope : 'all_authorized';
  const limit = clampIntLimit(body?.limit, 20, 1, 100);
  const excludeSourceSessionName = typeof body?.excludeSourceSessionName === 'string'
    ? body.excludeSourceSessionName.trim().slice(0, 512) || null
    : null;
  const userPrivateSyncEnabled = isUserMemoryFeatureEnabled(c, MEMORY_FEATURES.userPrivateSync, featureFlags);
  const scopes = expandSearchRequestScope(requestedScope, { includeOwnerPrivate: userPrivateSyncEnabled && !listMode });
  if (scopes.length === 0) return c.json(sameShapeSearchEnvelope());

  type SearchProjectionRow = {
    id: string;
    scope: Exclude<MemoryScope, 'user_private'>;
    project_id: string;
    projection_class: ProjectionClass;
    summary: string;
    updated_at: number;
    hit_count: number | null;
    cite_count: number | null;
    origin: MemoryOrigin | null;
    origin_server_id: string;
  };
  type OwnerPrivateRow = {
    id: string;
    kind: string;
    origin: MemoryOrigin | null;
    text: string;
    updated_at: number;
  };

  const includeUserPrivate = !listMode && userPrivateSyncEnabled && scopes.includes('user_private');
  const sharedScopes = scopes.filter((scope) => scope !== 'user_private' && isSharedProjectionScope(scope));
  const results: Array<{
    id: string;
    scope: MemoryScope;
    class: string;
    projectionClass?: ProjectionClass;
    preview: string;
    origin?: MemoryOrigin;
    originServerId?: string;
    projectId?: string;
    updatedAt: number;
    score: number;
  }> = [];

  if (includeUserPrivate) {
    const ownerRows = await c.env.DB.query<OwnerPrivateRow>(
      `SELECT id, kind, origin, text, updated_at
       FROM owner_private_memories
       WHERE owner_user_id = $1
         ${query ? 'AND text ILIKE $2' : ''}
       ORDER BY updated_at DESC
       LIMIT $${query ? 3 : 2}`,
      [userId, ...(query ? [`%${query}%`] : []), limit],
    );
    for (const row of ownerRows) {
      results.push({
        id: row.id,
        scope: 'user_private',
        class: row.kind,
        preview: row.text.slice(0, 240),
        origin: isMemoryOrigin(row.origin) ? row.origin : undefined,
        updatedAt: row.updated_at,
        score: row.updated_at,
      });
    }
  }

  if (sharedScopes.length > 0) {
    const citeCountEnabled = isUserMemoryFeatureEnabled(c, MEMORY_FEATURES.citeCount, featureFlags);
    const scopeFilter = await resolveSharedMemoryReadScope(c.env.DB, {
      userId: authority.userId,
      actorUserId: userId,
      projectId: body?.projectId?.trim() || null,
      requestedScopes: sharedScopes,
    });

    type ExtendedSearchRow = SearchProjectionRow & {
      enterprise_id?: string | null;
      workspace_id?: string | null;
      user_id?: string | null;
    };

    const allowedPersonal = sharedScopes.includes('personal');
    const enterpriseCandidateScopes = sharedScopes.filter((scope) => scope !== 'personal');

    const searchStartedAt = Date.now();
    const rows = await fetchAuthorizedPagedRows({
      limit,
      fetchPage: async (offset, pageLimit) => {
        const params: unknown[] = [];
        const p = (value: unknown): string => {
          params.push(value);
          return `$${params.length}`;
        };
        const projectParam = p(body?.projectId?.trim() || null);
        const queryParam = p(query);
        const likeParam = p(`%${query}%`);
        const userParam = p(userId);
        const citeParam = p(citeCountEnabled);
        const excludeParam = p(excludeSourceSessionName);
        const classParam = p(projectionClass);
        const enterprisePredicate = scopeFilter.buildEnterprisePredicate('p', userId, p, enterpriseCandidateScopes);
        const pageLimitParam = p(pageLimit);
        const offsetParam = p(offset);
        return c.env.DB.query<ExtendedSearchRow>(
          `SELECT p.id, p.scope, p.project_id, p.projection_class, p.summary, p.updated_at, p.origin,
                  p.server_id AS origin_server_id, p.enterprise_id, p.workspace_id, p.user_id,
                  p.hit_count, COALESCE(cc.cite_count, 0) AS cite_count
           FROM shared_context_projections p
           LEFT JOIN shared_context_projection_cite_counts cc ON cc.projection_id = p.id
           WHERE p.status = 'active'
             AND (${projectParam}::text IS NULL OR p.project_id = ${projectParam})
             AND (${classParam}::text IS NULL OR p.projection_class = ${classParam})
             AND (${queryParam}::text = '' OR p.summary ILIKE ${likeParam})
             AND (${excludeParam}::text IS NULL OR COALESCE(p.content_json->>'sessionName', '') <> ${excludeParam})
             AND (
               (${allowedPersonal ? 'TRUE' : 'FALSE'} AND p.scope = 'personal' AND p.user_id = ${userParam})
               OR (
                 p.scope <> 'personal'
                 AND ${enterprisePredicate}
               )
             )
           ORDER BY (p.updated_at + CASE WHEN ${citeParam}::boolean THEN LEAST(COALESCE(cc.cite_count, 0), 100) ELSE 0 END) DESC, p.id ASC
           LIMIT ${pageLimitParam}
           OFFSET ${offsetParam}`,
          params,
        );
      },
      canAccess: (entry) => (
        !isMemoryNoiseSummary(entry.summary)
        && scopeFilter.canAccessRow({
          id: entry.id,
          scope: entry.scope,
          enterpriseId: entry.enterprise_id ?? null,
          workspaceId: entry.workspace_id ?? null,
          userId: entry.user_id ?? null,
          projectId: entry.project_id,
          status: 'active',
        })
      ),
    });
    if (query) {
      const durationMs = Date.now() - searchStartedAt;
      if (durationMs >= SLOW_MEMORY_SEARCH_MS) {
        logger.info(
          {
            durationMs,
            rowCount: rows.length,
            hasProjectId: Boolean(body?.projectId?.trim()),
            scope: requestedScope,
          },
          'memory-search: slow non-empty ILIKE query',
        );
      }
    }

    for (const row of rows) {
      results.push({
        id: row.id,
        scope: row.scope,
        class: row.projection_class,
        projectionClass: row.projection_class,
        preview: row.summary.slice(0, 240),
        origin: isMemoryOrigin(row.origin) ? row.origin : undefined,
        originServerId: row.origin_server_id,
        projectId: row.project_id,
        updatedAt: row.updated_at,
        score: row.updated_at + (citeCountEnabled ? Math.min(row.cite_count ?? 0, 100) : 0),
      });
    }
  }

  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.updatedAt - a.updatedAt;
  });

  return c.json({
    ...(excludeSourceSessionName ? { sourceSessionExclusionApplied: true } : {}),
    results: results.slice(0, limit).map((result) => ({
      id: result.id,
      scope: result.scope,
      class: result.class,
      ...(result.projectionClass ? { projectionClass: result.projectionClass } : {}),
      preview: result.preview,
      origin: result.origin,
      originServerId: result.originServerId,
      projectId: result.projectId,
      updatedAt: result.updatedAt,
    })),
    nextCursor: null,
  });
});

type CitationProjectionRow = {
  id: string;
  scope: SharedProjectionScope;
  enterprise_id: string | null;
  workspace_id: string | null;
  user_id: string | null;
  project_id: string;
  summary: string;
  content_json: string | Record<string, unknown> | null;
  content_hash: string | null;
};

async function getAuthorizedCitationProjection(
  c: SharedContextRouteContext,
  projectionId: string,
  userId: string,
): Promise<CitationProjectionRow | null> {
  const row = await c.env.DB.queryOne<CitationProjectionRow>(
    `SELECT id, scope, enterprise_id, workspace_id, user_id, project_id, summary, content_json, content_hash
     FROM shared_context_projections
     WHERE id = $1 AND status = 'active'`,
    [projectionId],
  );
  if (!row) return null;
  if (row.scope === 'personal') return row.user_id === userId ? row : null;
  if (!isSharedProjectionScope(row.scope) || !row.enterprise_id) return null;
  const allowed = await verifySharedProjectionReadAccess(c.env.DB, {
    ownerUserId: userId,
    actorUserId: userId,
    projectId: row.project_id,
    forRawSources: false,
  }, { ...row, status: 'active' });
  return allowed ? row : null;
}

function parseProjectionContent(contentJson: CitationProjectionRow['content_json']): Record<string, unknown> {
  if (typeof contentJson !== 'string') return contentJson ?? {};
  try {
    const parsed = JSON.parse(contentJson) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

async function getOrRepairProjectionContentHash(
  c: SharedContextRouteContext,
  projection: CitationProjectionRow,
): Promise<string> {
  const persisted = projection.content_hash?.trim();
  if (persisted) return persisted;
  const computed = computeProjectionContentHash({
    summary: projection.summary,
    content: parseProjectionContent(projection.content_json),
  });
  await c.env.DB.execute(
    `UPDATE shared_context_projections
     SET content_hash = $1
     WHERE id = $2 AND (content_hash IS NULL OR content_hash = '')`,
    [computed, projection.id],
  ).catch(() => { /* best-effort repair; caller still uses the computed hash */ });
  return computed;
}

sharedContextRoutes.post('/memory/citations', async (c) => {
  const authority = await resolveDaemonCallerAuthority(c);
  if (!authority.ok) return daemonScopeFailure(c, authority);
  const userId = authority.actorUserId;
  const featureFlags = await getCurrentUserMemoryFeatureFlags(c);
  if (!isUserMemoryFeatureEnabled(c, MEMORY_FEATURES.citation, featureFlags)) return sameShapeNotFound(c);
  const body = await readJsonBody<{ projectionId?: string; citingMessageId?: string }>(c);
  const projectionId = body?.projectionId?.trim();
  const citingMessageId = body?.citingMessageId?.trim();
  if (!projectionId || !citingMessageId) return c.json({ error: 'invalid_body' }, 400);

  const projection = await getAuthorizedCitationProjection(c, projectionId, userId);
  if (!projection) return sameShapeNotFound(c);
  const contentHash = await getOrRepairProjectionContentHash(c, projection);
  const scopeNamespace = `${projection.scope}:${projection.enterprise_id ?? projection.user_id ?? ''}:${projection.project_id}`;
  const idempotencyKey = deriveCitationIdempotencyKey({ scopeNamespace, projectionId, citingMessageId });
  const citationId = randomHex(16);
  const now = Date.now();
  const insert = await c.env.DB.execute(
    `INSERT INTO shared_context_citations (
      id, projection_id, user_id, citing_message_id, idempotency_key, projection_content_hash, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (idempotency_key) DO NOTHING`,
    [citationId, projectionId, userId, citingMessageId, idempotencyKey, contentHash, now],
  );
  const inserted = insert.changes > 0;
  const existingCitation = inserted
    ? null
    : await c.env.DB.queryOne<{
        id: string;
        projection_id: string;
        projection_content_hash: string;
        created_at: number;
      }>(
        'SELECT id, projection_id, projection_content_hash, created_at FROM shared_context_citations WHERE idempotency_key = $1 AND user_id = $2',
        [idempotencyKey, userId],
      );
  if (!inserted && !existingCitation) return sameShapeNotFound(c);
  const countAllowed = inserted && isUserMemoryFeatureEnabled(c, MEMORY_FEATURES.citeCount, featureFlags)
    ? consumeCitationCountRateLimit({ env: c.env, userId, projectionId, now }).allowed
    : false;
  if (countAllowed) {
    await c.env.DB.execute(
      `INSERT INTO shared_context_projection_cite_counts (projection_id, cite_count, updated_at)
       VALUES ($1, 1, $2)
       ON CONFLICT (projection_id) DO UPDATE SET
         cite_count = shared_context_projection_cite_counts.cite_count + 1,
         updated_at = excluded.updated_at`,
      [projectionId, now],
    );
  }
  const drift = existingCitation ? existingCitation.projection_content_hash !== contentHash : false;
  const driftVisible = isUserMemoryFeatureEnabled(c, MEMORY_FEATURES.citeDriftBadge, featureFlags);

  return c.json({
    ok: true,
    citation: {
      id: existingCitation?.id ?? citationId,
      projectionId,
      createdAt: existingCitation?.created_at ?? now,
      drift: driftVisible ? drift : false,
    },
    deduped: !inserted,
  }, inserted ? 201 : 200);
});

sharedContextRoutes.get('/memory/citations/:citationId', async (c) => {
  const authority = await resolveDaemonCallerAuthority(c);
  if (!authority.ok) return daemonScopeFailure(c, authority);
  const userId = authority.actorUserId;
  const featureFlags = await getCurrentUserMemoryFeatureFlags(c);
  if (!isUserMemoryFeatureEnabled(c, MEMORY_FEATURES.citation, featureFlags)) return sameShapeNotFound(c);
  const citationId = c.req.param('citationId');
  const row = await c.env.DB.queryOne<{
    id: string;
    projection_id: string;
    projection_content_hash: string;
    created_at: number;
  }>(
    'SELECT id, projection_id, projection_content_hash, created_at FROM shared_context_citations WHERE id = $1 AND user_id = $2',
    [citationId, userId],
  );
  if (!row) return sameShapeNotFound(c);
  const projection = await getAuthorizedCitationProjection(c, row.projection_id, userId);
  if (!projection) return sameShapeNotFound(c);
  const currentHash = await getOrRepairProjectionContentHash(c, projection);
  const driftVisible = isUserMemoryFeatureEnabled(c, MEMORY_FEATURES.citeDriftBadge, featureFlags);
  return c.json({
    ok: true,
    citation: {
      id: row.id,
      projectionId: row.projection_id,
      createdAt: row.created_at,
      drift: driftVisible ? currentHash !== row.projection_content_hash : false,
    },
  });
});

function matchesRuntimeAuthoredContextRow(
  row: RuntimeAuthoredContextRow,
  filter: RuntimeAuthoredContextFilter,
): boolean {
  if (row.workspace_id) {
    if (!filter.workspaceId) return false;
    if (row.workspace_id !== filter.workspaceId) return false;
  }
  if (row.enrollment_id) {
    if (!filter.enrollmentId) return false;
    if (row.enrollment_id !== filter.enrollmentId) return false;
  }
  if (row.applicability_repo_id) {
    if (!filter.canonicalRepoId) return false;
    if (row.applicability_repo_id !== filter.canonicalRepoId) return false;
  }
  if (row.applicability_language) {
    if (!filter.language) return false;
    if (row.applicability_language !== filter.language) return false;
  }
  if (row.applicability_path_pattern) {
    if (!filter.filePath) return false;
    if (!matchesAuthoredContextPathPattern(row.applicability_path_pattern, filter.filePath)) return false;
  }
  return true;
}

sharedContextRoutes.get('/enterprises/:enterpriseId/workspaces', async (c) => {
  const enterpriseId = c.req.param('enterpriseId');
  const auth = await requireEnterpriseRole(c, enterpriseId, 'member');
  if (auth instanceof Response) return auth;
  const rows = await c.env.DB.query<{ id: string; enterprise_id: string; name: string }>(
    'SELECT id, enterprise_id, name FROM shared_context_workspaces WHERE enterprise_id = $1 ORDER BY name ASC',
    [enterpriseId],
  );
  return c.json({
    enterpriseId,
    workspaces: rows.map((row) => ({
      id: row.id,
      enterpriseId: row.enterprise_id,
      name: row.name,
    })),
  });
});

sharedContextRoutes.get('/enterprises/:enterpriseId/projects', async (c) => {
  const enterpriseId = c.req.param('enterpriseId');
  const auth = await requireEnterpriseRole(c, enterpriseId, 'member');
  if (auth instanceof Response) return auth;
  const rows = await c.env.DB.query<{
    id: string;
    workspace_id: string | null;
    canonical_repo_id: string;
    display_name: string | null;
    scope: AuthoredContextScope;
    status: EnrollmentVisibilityState;
  }>(
    'SELECT id, workspace_id, canonical_repo_id, display_name, scope, status FROM shared_project_enrollments WHERE enterprise_id = $1 ORDER BY id ASC',
    [enterpriseId],
  );
  return c.json({
    enterpriseId,
    projects: rows.map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      canonicalRepoId: row.canonical_repo_id,
      displayName: row.display_name,
      scope: row.scope,
      status: row.status,
    })),
  });
});

sharedContextRoutes.get('/projects/:enrollmentId/policy', async (c) => {
  const enrollmentId = c.req.param('enrollmentId');
  const enrollment = await c.env.DB.queryOne<{ enterprise_id: string }>(
    'SELECT enterprise_id FROM shared_project_enrollments WHERE id = $1',
    [enrollmentId],
  );
  if (!enrollment) return c.json({ error: 'not_found' }, 404);
  const auth = await requireEnterpriseRole(c, enrollment.enterprise_id, 'member');
  if (auth instanceof Response) return auth;
  const row = await c.env.DB.queryOne<{
    allow_degraded_provider_support: boolean;
    allow_local_fallback: boolean;
    require_full_provider_support: boolean;
  }>(
    'SELECT allow_degraded_provider_support, allow_local_fallback, require_full_provider_support FROM shared_scope_policy_overrides WHERE enrollment_id = $1',
    [enrollmentId],
  );
  return c.json({
    enrollmentId,
    enterpriseId: enrollment.enterprise_id,
    allowDegradedProviderSupport: row?.require_full_provider_support
      ? false
      : (row?.allow_degraded_provider_support ?? true),
    allowLocalFallback: row?.allow_local_fallback ?? false,
    requireFullProviderSupport: row?.require_full_provider_support ?? false,
  });
});

sharedContextRoutes.get('/enterprises/:enterpriseId/documents', async (c) => {
  const enterpriseId = c.req.param('enterpriseId');
  const auth = await requireEnterpriseRole(c, enterpriseId, 'member');
  if (auth instanceof Response) return auth;
  const docs = await c.env.DB.query<{ id: string; kind: DocumentKind; title: string; created_by: string }>(
    'SELECT id, kind, title, created_by FROM shared_context_documents WHERE enterprise_id = $1 ORDER BY title ASC',
    [enterpriseId],
  );
  const result = [];
  for (const doc of docs) {
    const versions = await c.env.DB.query<{ id: string; version_number: number; status: string; created_by: string }>(
      'SELECT id, version_number, status, created_by FROM shared_context_document_versions WHERE document_id = $1 ORDER BY version_number DESC',
      [doc.id],
    );
    result.push({
      id: doc.id,
      enterpriseId,
      kind: doc.kind,
      title: doc.title,
      createdByUserId: doc.created_by,
      versions: versions.map((version) => ({
        id: version.id,
        versionNumber: version.version_number,
        status: version.status,
        createdByUserId: version.created_by,
      })),
    });
  }
  return c.json({ enterpriseId, documents: result });
});

sharedContextRoutes.get('/enterprises/:enterpriseId/document-bindings', async (c) => {
  const enterpriseId = c.req.param('enterpriseId');
  const auth = await requireEnterpriseRole(c, enterpriseId, 'member');
  if (auth instanceof Response) return auth;
  const rows = await c.env.DB.query<{
    id: string;
    workspace_id: string | null;
    enrollment_id: string | null;
    document_id: string;
    version_id: string;
    binding_mode: BindingMode;
    applicability_repo_id: string | null;
    applicability_language: string | null;
    applicability_path_pattern: string | null;
    status: string;
    created_by: string;
  }>(
    'SELECT id, workspace_id, enrollment_id, document_id, version_id, binding_mode, applicability_repo_id, applicability_language, applicability_path_pattern, status, created_by FROM shared_context_document_bindings WHERE enterprise_id = $1 ORDER BY id ASC',
    [enterpriseId],
  );
  const featureFlags = await getCurrentUserMemoryFeatureFlags(c);
  const orgAuthoredEnabled = isUserMemoryFeatureEnabled(c, MEMORY_FEATURES.orgSharedAuthoredStandards, featureFlags);
  const visibleRows = rows.filter((row) => {
    const scope = authoredContextScopeForBinding({
      workspaceId: row.workspace_id,
      enrollmentId: row.enrollment_id,
    });
    return scope !== 'org_shared' || orgAuthoredEnabled;
  });
  return c.json({
    enterpriseId,
    bindings: visibleRows.map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      enrollmentId: row.enrollment_id,
      scope: authoredContextScopeForBinding({
        workspaceId: row.workspace_id,
        enrollmentId: row.enrollment_id,
      }),
      documentId: row.document_id,
      versionId: row.version_id,
      mode: row.binding_mode,
      applicabilityRepoId: row.applicability_repo_id,
      applicabilityLanguage: row.applicability_language,
      applicabilityPathPattern: row.applicability_path_pattern,
      status: row.status,
      createdByUserId: row.created_by,
    })),
  });
});

sharedContextRoutes.get('/enterprises/:enterpriseId/runtime-authored-context', async (c) => {
  const enterpriseId = c.req.param('enterpriseId');
  const userId = c.get('userId' as never) as string;
  const role = await getEnterpriseRole(c.env.DB, enterpriseId, userId);
  if (!role) return sameShapeNotFound(c);
  const canonicalRepoId = c.req.query('canonicalRepoId')?.trim() ?? null;
  const workspaceId = c.req.query('workspaceId')?.trim() ?? null;
  const enrollmentId = c.req.query('enrollmentId')?.trim() ?? null;
  const language = c.req.query('language')?.trim() ?? null;
  const filePath = c.req.query('filePath')?.trim() ?? null;
  const rows = await c.env.DB.query<RuntimeAuthoredContextRow>(
    `SELECT
      b.id AS binding_id,
      b.binding_mode,
      b.workspace_id,
      b.enrollment_id,
      b.applicability_repo_id,
      b.applicability_language,
      b.applicability_path_pattern,
      v.id AS version_id,
      v.content_md AS content
    FROM shared_context_document_bindings b
    JOIN shared_context_document_versions v ON v.id = b.version_id
    JOIN shared_context_documents d ON d.id = v.document_id AND d.enterprise_id = b.enterprise_id AND d.id = b.document_id
    WHERE b.enterprise_id = $1 AND b.status = 'active' AND v.status = 'active'
    ORDER BY b.id ASC`,
    [enterpriseId],
  );

  const featureFlags = await getCurrentUserMemoryFeatureFlags(c);
  const orgAuthoredEnabled = isUserMemoryFeatureEnabled(c, MEMORY_FEATURES.orgSharedAuthoredStandards, featureFlags);
  const bindings = rows
    .filter((row) => row.enrollment_id || row.workspace_id || orgAuthoredEnabled)
    .filter((row) => matchesRuntimeAuthoredContextRow(row, {
      canonicalRepoId,
      workspaceId,
      enrollmentId,
      language,
      filePath,
    }))
    .map((row) => ({
      bindingId: row.binding_id,
      documentVersionId: row.version_id,
      mode: row.binding_mode,
      scope: authoredContextScopeForBinding({
        workspaceId: row.workspace_id,
        enrollmentId: row.enrollment_id,
      }),
      repository: row.applicability_repo_id ?? undefined,
      language: row.applicability_language ?? undefined,
      pathPattern: row.applicability_path_pattern ?? undefined,
      content: row.content,
      active: true,
      superseded: false,
    }))
    .sort(compareRuntimeAuthoredContextBindings);
  const budgetBytesRaw = c.req.query('budgetBytes')?.trim();
  const budgetBytes = budgetBytesRaw ? Number(budgetBytesRaw) : undefined;
  const budgeted = applyRuntimeAuthoredContextBudget(bindings, budgetBytes);
  if (!budgeted.ok) {
    return c.json({
      error: budgeted.error,
      enterpriseId,
      bindings: budgeted.bindings,
      diagnostics: budgeted.diagnostics,
    }, 409);
  }

  return c.json({
    enterpriseId,
    bindings: budgeted.bindings,
    ...(budgeted.diagnostics.length > 0 ? { diagnostics: budgeted.diagnostics } : {}),
  });
});

sharedContextRoutes.get('/enterprises/:enterpriseId/diagnostics', async (c) => {
  const enterpriseId = c.req.param('enterpriseId');
  const auth = await requireEnterpriseRole(c, enterpriseId, 'member');
  if (auth instanceof Response) return auth;
  const canonicalRepoId = c.req.query('canonicalRepoId')?.trim();
  if (!canonicalRepoId) return c.json({ error: 'canonical_repo_id_required' }, 400);
  const workspaceId = c.req.query('workspaceId')?.trim() ?? null;
  const enrollmentId = c.req.query('enrollmentId')?.trim() ?? null;
  const language = c.req.query('language')?.trim() ?? null;
  const filePath = c.req.query('filePath')?.trim() ?? null;

  const enrollment = await c.env.DB.queryOne<{ id: string; status: EnrollmentVisibilityState }>(
    'SELECT id, status FROM shared_project_enrollments WHERE enterprise_id = $1 AND canonical_repo_id = $2',
    [enterpriseId, canonicalRepoId],
  );
  const remoteProjection = await c.env.DB.queryOne<{ id: string; updated_at: number }>(
    'SELECT id, updated_at FROM shared_context_projections WHERE enterprise_id = $1 AND project_id = $2 ORDER BY updated_at DESC LIMIT 1',
    [enterpriseId, canonicalRepoId],
  );
  const policy = enrollment
    ? await c.env.DB.queryOne<{
        allow_degraded_provider_support: boolean;
        allow_local_fallback: boolean;
        require_full_provider_support: boolean;
      }>('SELECT allow_degraded_provider_support, allow_local_fallback, require_full_provider_support FROM shared_scope_policy_overrides WHERE enrollment_id = $1', [enrollment.id])
    : null;
  const bindings = await c.env.DB.query<RuntimeAuthoredContextRow>(
    `SELECT
      b.id AS binding_id,
      b.binding_mode,
      b.workspace_id,
      b.enrollment_id,
      b.applicability_repo_id,
      b.applicability_language,
      b.applicability_path_pattern,
      v.id AS version_id,
      v.content_md AS content
    FROM shared_context_document_bindings b
    JOIN shared_context_document_versions v ON v.id = b.version_id
    JOIN shared_context_documents d ON d.id = v.document_id AND d.enterprise_id = b.enterprise_id AND d.id = b.document_id
    WHERE b.enterprise_id = $1 AND b.status = 'active' AND v.status = 'active'
    ORDER BY b.id ASC`,
    [enterpriseId],
  );
  const visibility = computeVisibility(enrollment?.status ?? 'unenrolled', !!remoteProjection);
  const remoteProcessedFreshness = classifyTimestampFreshness(
    remoteProjection?.updated_at,
    Date.now(),
    getRemoteProcessedFreshMs(),
  );
  const featureFlags = await getCurrentUserMemoryFeatureFlags(c);
  const orgAuthoredEnabled = isUserMemoryFeatureEnabled(c, MEMORY_FEATURES.orgSharedAuthoredStandards, featureFlags);
  const matchingBindings = bindings
    .filter((row) => row.enrollment_id || row.workspace_id || orgAuthoredEnabled)
    .filter((row) => matchesRuntimeAuthoredContextRow(row, {
      canonicalRepoId,
      workspaceId,
      enrollmentId,
      language,
      filePath,
    }));
  return c.json({
    enterpriseId,
    canonicalRepoId,
    enrollmentId: enrollment?.id ?? null,
    remoteProcessedFreshness,
    visibilityState: visibility.visibilityState,
    retrievalMode: visibility.retrievalMode,
    policy: {
      allowDegradedProviderSupport: policy?.require_full_provider_support
        ? false
        : (policy?.allow_degraded_provider_support ?? true),
      allowLocalFallback: policy?.allow_local_fallback ?? false,
      requireFullProviderSupport: policy?.require_full_provider_support ?? false,
    },
    diagnostics: {
      derivedOnDemand: true,
      persistedSnapshotAvailable: false,
      activeBindingCount: matchingBindings.length,
      appliedDocumentVersionIds: matchingBindings.map((row) => row.version_id),
    },
  });
});

sharedContextRoutes.post('/enterprises/:enterpriseId/workspaces', async (c) => {
  const enterpriseId = c.req.param('enterpriseId');
  const auth = await requireEnterpriseRole(c, enterpriseId, 'admin');
  if (auth instanceof Response) return auth;
  const body = await readJsonBody<{ name?: string }>(c);
  const name = body?.name?.trim();
  if (!name) return c.json({ error: 'name_required' }, 400);

  const workspaceId = randomHex(16);
  const now = Date.now();
  await c.env.DB.execute(
    'INSERT INTO shared_context_workspaces (id, enterprise_id, name, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)',
    [workspaceId, enterpriseId, name, auth.userId, now],
  );
  await logAudit({ userId: auth.userId, action: 'shared_context.workspace_created', details: { enterpriseId, workspaceId, name } }, c.env.DB);
  return c.json({ id: workspaceId, enterpriseId, name }, 201);
});

sharedContextRoutes.post('/enterprises/:enterpriseId/repository-aliases', async (c) => {
  const enterpriseId = c.req.param('enterpriseId');
  const auth = await requireEnterpriseRole(c, enterpriseId, 'admin');
  if (auth instanceof Response) return auth;
  const body = await readJsonBody<{
    canonicalRepoId?: string;
    aliasRepoId?: string;
    reason?: RepositoryAliasReason;
  }>(c);
  const canonicalRepoId = body?.canonicalRepoId?.trim();
  const aliasRepoId = body?.aliasRepoId?.trim();
  const reason = body?.reason ?? 'ssh-https-equivalent';
  if (!canonicalRepoId || !aliasRepoId) return c.json({ error: 'invalid_alias' }, 400);
  if (!isRepositoryAliasReason(reason)) return c.json({ error: 'invalid_alias_reason' }, 400);
  const validation = await validateRepositoryAliasMutation(
    canonicalRepoId,
    aliasRepoId,
    reason,
    c.env.resolveSshAliasEndpoint,
  );
  if (!validation.ok) return c.json({ error: validation.error }, 400);

  const aliasId = randomHex(16);
  const now = Date.now();
  await c.env.DB.execute(
    'INSERT INTO shared_context_repository_aliases (id, enterprise_id, canonical_repo_id, alias_repo_id, reason, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [aliasId, enterpriseId, canonicalRepoId, aliasRepoId, reason, auth.userId, now],
  );
  await logAudit({ userId: auth.userId, action: 'shared_context.repository_alias_created', details: { enterpriseId, canonicalRepoId, aliasRepoId, reason } }, c.env.DB);
  return c.json({ id: aliasId, enterpriseId, canonicalRepoId, aliasRepoId, reason }, 201);
});

sharedContextRoutes.post('/enterprises/:enterpriseId/projects/enroll', async (c) => {
  const enterpriseId = c.req.param('enterpriseId');
  const auth = await requireEnterpriseRole(c, enterpriseId, 'admin');
  if (auth instanceof Response) return auth;
  const body = await readJsonBody<{
    canonicalRepoId?: string;
    displayName?: string;
    workspaceId?: string | null;
    scope?: AuthoredContextScope;
  }>(c);
  const canonicalRepoId = body?.canonicalRepoId?.trim();
  if (!canonicalRepoId) return c.json({ error: 'canonical_repo_id_required' }, 400);
  if (body?.workspaceId !== undefined && body?.workspaceId !== null && typeof body.workspaceId !== 'string') {
    return c.json({ error: 'invalid_workspace_id' }, 400);
  }
  const workspaceId = typeof body?.workspaceId === 'string' ? body.workspaceId.trim() || null : null;
  if (workspaceId) {
    const ownedWorkspace = await c.env.DB.queryOne<{ id: string }>(
      'SELECT id FROM shared_context_workspaces WHERE id = $1 AND enterprise_id = $2',
      [workspaceId, enterpriseId],
    );
    if (!ownedWorkspace) return sameShapeNotFound(c);
  }
  const scope = body?.scope ?? 'project_shared';
  if (!isAuthoredContextScope(scope)) return c.json({ error: 'invalid_scope' }, 400);

  const enrollmentId = randomHex(16);
  const now = Date.now();
  await c.env.DB.execute(
    'INSERT INTO shared_project_enrollments (id, enterprise_id, workspace_id, canonical_repo_id, display_name, scope, status, auto_enabled_for_members, member_opt_out_allowed, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, FALSE, $8, $9, $9)',
    [enrollmentId, enterpriseId, workspaceId, canonicalRepoId, body?.displayName?.trim() ?? null, scope, 'active', auth.userId, now],
  );
  await logAudit({ userId: auth.userId, action: 'shared_context.project_enrolled', details: { enterpriseId, enrollmentId, canonicalRepoId, scope } }, c.env.DB);
  return c.json({
    id: enrollmentId,
    enterpriseId,
    workspaceId,
    canonicalRepoId,
    displayName: body?.displayName?.trim() ?? null,
    scope,
    status: 'active',
    memberPolicy: { autoEnabledForMembers: true, memberOptOutAllowed: false },
  }, 201);
});

sharedContextRoutes.post('/projects/:enrollmentId/pending-removal', async (c) => {
  const enrollmentId = c.req.param('enrollmentId');
  const enrollment = await c.env.DB.queryOne<{
    enterprise_id: string;
    canonical_repo_id: string;
    workspace_id: string | null;
    scope: string;
  }>(
    'SELECT enterprise_id, canonical_repo_id, workspace_id, scope FROM shared_project_enrollments WHERE id = $1',
    [enrollmentId],
  );
  if (!enrollment) return c.json({ error: 'not_found' }, 404);
  const auth = await requireEnterpriseRole(c, enrollment.enterprise_id, 'admin');
  if (auth instanceof Response) return auth;
  const now = Date.now();
  const invPayload = {
    reason: 'project_pending_removal',
    projectId: enrollment.canonical_repo_id,
    scope: enrollment.scope,
    enterpriseId: enrollment.enterprise_id,
    workspaceId: enrollment.workspace_id,
  };
  const runInTx = <T>(fn: (tx: typeof c.env.DB) => Promise<T>): Promise<T> =>
    typeof c.env.DB.transaction === 'function' ? c.env.DB.transaction(fn) : fn(c.env.DB);
  const preRecordedEventId = await runInTx(async (tx) => {
    await tx.execute(
      "UPDATE shared_project_enrollments SET status = 'pending_removal', updated_at = $1 WHERE id = $2",
      [now, enrollmentId],
    );
    return await recordSharedContextAclInvalidation(tx, invPayload, [auth.userId]);
  });
  await broadcastSharedContextAclInvalidated(c.env.DB, invPayload, [auth.userId], [], { preRecordedEventId });
  await logAudit({ userId: auth.userId, action: 'shared_context.project_pending_removal', details: { enterpriseId: enrollment.enterprise_id, enrollmentId } }, c.env.DB);
  return c.json({ ok: true, enrollmentId, status: 'pending_removal' });
});

sharedContextRoutes.post('/projects/:enrollmentId/remove', async (c) => {
  const enrollmentId = c.req.param('enrollmentId');
  const enrollment = await c.env.DB.queryOne<{
    enterprise_id: string;
    canonical_repo_id: string;
    workspace_id: string | null;
    scope: string;
  }>(
    'SELECT enterprise_id, canonical_repo_id, workspace_id, scope FROM shared_project_enrollments WHERE id = $1',
    [enrollmentId],
  );
  if (!enrollment) return c.json({ error: 'not_found' }, 404);
  const auth = await requireEnterpriseRole(c, enrollment.enterprise_id, 'admin');
  if (auth instanceof Response) return auth;
  const now = Date.now();
  const invPayload = {
    reason: 'project_removed',
    projectId: enrollment.canonical_repo_id,
    scope: enrollment.scope,
    enterpriseId: enrollment.enterprise_id,
    workspaceId: enrollment.workspace_id,
  };
  const runInTx = <T>(fn: (tx: typeof c.env.DB) => Promise<T>): Promise<T> =>
    typeof c.env.DB.transaction === 'function' ? c.env.DB.transaction(fn) : fn(c.env.DB);
  const preRecordedEventId = await runInTx(async (tx) => {
    await tx.execute(
      "UPDATE shared_project_enrollments SET status = 'removed', updated_at = $1 WHERE id = $2",
      [now, enrollmentId],
    );
    return await recordSharedContextAclInvalidation(tx, invPayload, [auth.userId]);
  });
  await broadcastSharedContextAclInvalidated(c.env.DB, invPayload, [auth.userId], [], { preRecordedEventId });
  await logAudit({ userId: auth.userId, action: 'shared_context.project_removed', details: { enterpriseId: enrollment.enterprise_id, enrollmentId } }, c.env.DB);
  return c.json({ ok: true, enrollmentId, status: 'removed' });
});

sharedContextRoutes.get('/enterprises/:enterpriseId/projects/visibility', async (c) => {
  const enterpriseId = c.req.param('enterpriseId');
  const auth = await requireEnterpriseRole(c, enterpriseId, 'member');
  if (auth instanceof Response) return auth;
  const canonicalRepoId = c.req.query('canonicalRepoId')?.trim();
  if (!canonicalRepoId) return c.json({ error: 'canonical_repo_id_required' }, 400);

  const enrollment = await c.env.DB.queryOne<{ id: string; status: EnrollmentVisibilityState }>(
    'SELECT id, status FROM shared_project_enrollments WHERE enterprise_id = $1 AND canonical_repo_id = $2',
    [enterpriseId, canonicalRepoId],
  );
  const remoteProjection = await c.env.DB.queryOne<{ id: string }>(
    'SELECT id FROM shared_context_projections WHERE enterprise_id = $1 AND project_id = $2 LIMIT 1',
    [enterpriseId, canonicalRepoId],
  );
  const visibility = computeVisibility(enrollment?.status ?? 'unenrolled', !!remoteProjection);

  return c.json({
    enterpriseId,
    canonicalRepoId,
    enrollmentId: enrollment?.id ?? null,
    remoteProcessedPresent: !!remoteProjection,
    ...visibility,
  });
});

sharedContextRoutes.delete('/enterprises/:enterpriseId/memory/:memoryId', async (c) => {
  const enterpriseId = c.req.param('enterpriseId');
  const memoryId = c.req.param('memoryId');
  if (!memoryId) return c.json({ error: 'missing_memory_id' }, 400);
  const auth = await requireEnterpriseRole(c, enterpriseId, 'admin');
  if (auth instanceof Response) return auth;
  const runInTx = <T>(fn: (tx: typeof c.env.DB) => Promise<T>): Promise<T> =>
    typeof c.env.DB.transaction === 'function' ? c.env.DB.transaction(fn) : fn(c.env.DB);
  const txResult = await runInTx(async (tx) => {
    const outcome = await retireSharedContextProjectionInTx(tx, {
      memoryId,
      action: 'delete',
      actorUserId: auth.userId,
      userId: auth.userId,
      requiredEnterpriseId: enterpriseId,
      skipFallbackTeamRoleCheckWhenEnterpriseScoped: true,
    });
    if (!outcome.ok) return { outcome, preRecordedEventId: null as string | null };
    const invPayload = {
      reason: 'enterprise_memory_deleted',
      memoryId,
      projectId: outcome.projectId,
      scope: outcome.scope,
      enterpriseId: outcome.enterpriseId ?? enterpriseId,
      workspaceId: outcome.workspaceId,
    };
    const preRecordedEventId = await recordSharedContextAclInvalidation(tx, invPayload, [auth.userId]);
    return { outcome, preRecordedEventId };
  });
  if (!txResult.outcome.ok) return c.json({ error: 'not_found' }, 404);
  const outcome = txResult.outcome;
  await broadcastSharedContextAclInvalidated(c.env.DB, {
    reason: 'enterprise_memory_deleted',
    memoryId,
    projectId: outcome.projectId,
    scope: outcome.scope,
    enterpriseId: outcome.enterpriseId ?? enterpriseId,
    workspaceId: outcome.workspaceId,
  }, [auth.userId], [], { preRecordedEventId: txResult.preRecordedEventId });
  await logAudit({ userId: auth.userId, action: 'shared_context.enterprise_memory_deleted', details: { enterpriseId, memoryId } }, c.env.DB);
  return c.json({ ok: true, id: memoryId });
});

// A daemon can confirm that this server checks retirement's project binding
// before sending a mutation. Older servers ignore the added body fields.
sharedContextRoutes.get('/memory/:id/retire', async (c) => {
  const authority = await resolveDaemonCallerAuthority(c);
  if (!authority.ok) return daemonScopeFailure(c, authority);
  return c.body(null, 204, { Allow: MEMORY_RETIREMENT_ALLOW });
});

sharedContextRoutes.post('/memory/:id/retire', async (c) => {
  const authority = await resolveDaemonCallerAuthority(c);
  if (!authority.ok) return daemonScopeFailure(c, authority);
  const memoryId = c.req.param('id')?.trim();
  if (!memoryId) return c.json({ error: 'missing_memory_id' }, 400);

  const body = await readJsonBody<{
    action?: 'archive' | 'delete' | 'supersede';
    supersededById?: string;
    reason?: string;
    expectedProjectId?: string;
    expectedScope?: string;
  }>(c);
  const action = body?.action;
  if (action !== 'archive' && action !== 'delete' && action !== 'supersede') {
    return c.json({ error: 'invalid_retire_action' }, 400);
  }
  const supersededById = typeof body?.supersededById === 'string' ? body.supersededById.trim() : '';
  if (action === 'supersede') {
    if (!supersededById) return c.json({ error: 'superseded_by_id_required' }, 400);
    if (supersededById === memoryId) return c.json({ error: 'cannot_supersede_self' }, 400);
  }
  const reason = typeof body?.reason === 'string' ? body.reason.trim().slice(0, 500) || null : null;
  const expectedProjectId = typeof body?.expectedProjectId === 'string' ? body.expectedProjectId.trim() : '';
  const expectedScope = body?.expectedScope;
  if ((body?.expectedProjectId !== undefined && !expectedProjectId)
    || (expectedScope !== undefined && !isMemoryScope(expectedScope))) {
    return c.json({ error: 'invalid_retire_scope' }, 400);
  }

  const runInTx = <T>(fn: (tx: typeof c.env.DB) => Promise<T>): Promise<T> =>
    typeof c.env.DB.transaction === 'function' ? c.env.DB.transaction(fn) : fn(c.env.DB);
  const retirementNotification = (outcome: Extract<RetireSharedContextProjectionOutcome, { ok: true }>) => ({
    reason: MEMORY_RETIREMENT_EVENT[action],
    memoryId,
    projectId: outcome.projectId,
    scope: outcome.scope,
    enterpriseId: outcome.enterpriseId,
    workspaceId: outcome.workspaceId,
    ...(outcome.scope === 'personal' && outcome.originServerId && expectedProjectId
      ? { originServerId: outcome.originServerId }
      : {}),
  });
  const txResult: { outcome: RetireSharedContextProjectionOutcome; preRecordedEventId: string | null } = await runInTx(async (tx) => {
    const outcome = await retireSharedContextProjectionInTx(tx, {
      memoryId,
      action,
      ...(supersededById ? { supersededById } : {}),
      reason,
      actorUserId: authority.actorUserId,
      userId: authority.userId,
      isParticipantDaemon: authority.kind === 'participant_daemon',
      ...(expectedProjectId ? { expectedProjectId } : {}),
      ...(expectedScope ? { expectedScope } : {}),
    });
    if (!outcome.ok || outcome.changed === false) return { outcome, preRecordedEventId: null };
    const preRecordedEventId = await recordSharedContextAclInvalidation(tx, retirementNotification(outcome), [authority.userId, authority.actorUserId]);
    return { outcome, preRecordedEventId };
  });

  if (!txResult.outcome.ok) {
    return c.json(txResult.outcome.body, txResult.outcome.status);
  }
  const outcome = txResult.outcome;
  if (outcome.changed === false) {
    return c.json({ ok: true, id: memoryId, status: outcome.status, changed: false });
  }

  await broadcastSharedContextAclInvalidated(
    c.env.DB,
    retirementNotification(outcome),
    [authority.userId, authority.actorUserId],
    [],
    { preRecordedEventId: txResult.preRecordedEventId },
  );

  await logAudit(
    {
      userId: authority.actorUserId,
      action: `shared_context.memory_${action}`,
      details: {
        memoryId,
        enterpriseId: outcome.enterpriseId,
        ...(action === 'supersede' ? { supersededById } : {}),
        ...(reason ? { reason } : {}),
      },
    },
    c.env.DB,
  );
  return c.json({
    ok: true,
    id: memoryId,
    status: outcome.status,
    ...(action === 'supersede' ? { supersededById } : {}),
  });
});

sharedContextRoutes.get('/enterprises/:enterpriseId/memory', async (c) => {
  const enterpriseId = c.req.param('enterpriseId');
  const auth = await requireEnterpriseRole(c, enterpriseId, 'member');
  if (auth instanceof Response) return auth;
  const canonicalRepoId = c.req.query('canonicalRepoId')?.trim();
  const projectionClass = c.req.query('projectionClass') === 'recent_summary' || c.req.query('projectionClass') === 'durable_memory_candidate'
    ? c.req.query('projectionClass') as 'recent_summary' | 'durable_memory_candidate'
    : undefined;
  const query = c.req.query('query')?.trim();
  const limit = clampIntLimit(c.req.query('limit'), 20, 1, 100);
  const scopeFilter = await resolveSharedMemoryReadScope(c.env.DB, {
    userId: auth.userId,
    actorUserId: auth.userId,
    enterpriseId,
    projectId: canonicalRepoId || null,
  });
  const managedEnterprise = scopeFilter.isManagedEnterprise(enterpriseId);
  const authorizedScope = managedEnterprise ? scopeFilter.authorizedScope : null;
  if (authorizedScope && (!authorizedScope.enterpriseIds.includes(enterpriseId) || authorizedScope.allowedScopes.length === 0)) {
    return c.json(sameShapeMemoryLookupEnvelope());
  }

  if (query) {
    const semanticView = await searchSemanticMemoryView({
      db: c.env.DB,
      userId: auth.userId,
      scope: 'enterprise',
      enterpriseId,
      query,
      projectId: canonicalRepoId || undefined,
      projectionClass,
      limit,
    });
    if (semanticView) return c.json(semanticView);
  }

  const filterParams: unknown[] = [];
  const pFilter = (value: unknown): string => {
    filterParams.push(value);
    return `$${filterParams.length}`;
  };
  const whereParts: string[] = [
    `enterprise_id = ${pFilter(enterpriseId)}`,
  ];
  if (canonicalRepoId) {
    whereParts.push(`project_id = ${pFilter(canonicalRepoId)}`);
  }
  if (projectionClass) {
    whereParts.push(`projection_class = ${pFilter(projectionClass)}`);
  }
  whereParts.push(`status = 'active'`);
  if (authorizedScope) {
    whereParts.push(`scope = ANY(${pFilter(authorizedScope.allowedScopes)}::text[])`);
    whereParts.push(`(workspace_id IS NULL OR workspace_id = ANY(${pFilter(authorizedScope.allowedTeamIds)}::text[]))`);
  }
  const whereClause = whereParts.join(' AND ');
  const filterAuthorizedRows = <
    T extends {
      id: string;
      scope: string;
      project_id: string;
      status?: string | null;
      workspace_id?: string | null;
      user_id?: string | null;
    },
  >(raw: T[]): T[] => (
    authorizedScope?.canAccessProjection
      ? raw.filter((row) => authorizedScope.canAccessProjection!({
          id: row.id,
          scope: row.scope,
          enterpriseId,
          workspaceId: row.workspace_id ?? null,
          userId: row.user_id ?? null,
          projectId: row.project_id,
          status: row.status ?? 'active',
        }))
      : raw
  );

  if (!query) {
    if (authorizedScope?.canAccessProjection) {
      const rawRows = await c.env.DB.query<{
        id: string;
        scope: AuthoredContextScope;
        project_id: string;
        projection_class: 'recent_summary' | 'durable_memory_candidate';
        source_event_ids_json: string | string[];
        summary: string;
        updated_at: number;
        hit_count?: number | null;
        last_used_at?: number | null;
        status?: 'active' | 'archived' | null;
        workspace_id?: string | null;
        user_id?: string | null;
      }>(
        `SELECT id, scope, project_id, projection_class, source_event_ids_json, summary, updated_at, hit_count, last_used_at, status, workspace_id, user_id
         FROM shared_context_projections
         WHERE ${whereClause}
         ORDER BY updated_at DESC`,
        filterParams,
      );
      const authorizedRows = filterAuthorizedRows(rawRows);
      const cleanRows = authorizedRows.filter((row) => !isMemoryNoiseSummary(row.summary));
      const projectIds = new Set(authorizedRows.map((row) => row.project_id).filter(Boolean));
      return c.json({
        stats: buildMemoryStatsView({
          total_records: authorizedRows.length,
          recent_summary_count: authorizedRows.filter((row) => row.projection_class === 'recent_summary').length,
          durable_candidate_count: authorizedRows.filter((row) => row.projection_class === 'durable_memory_candidate').length,
          project_count: projectIds.size,
        }, authorizedRows.length),
        records: mapMemoryRecordRows(cleanRows.slice(0, limit)),
        projects: buildMemoryProjectsFromRows(authorizedRows),
      });
    }

    const stats = await c.env.DB.queryOne<MemoryStatsRow>(
      `SELECT COUNT(*)::int AS total_records,
              COUNT(*) FILTER (WHERE projection_class = 'recent_summary')::int AS recent_summary_count,
              COUNT(*) FILTER (WHERE projection_class = 'durable_memory_candidate')::int AS durable_candidate_count,
              COUNT(DISTINCT project_id)::int AS project_count
       FROM shared_context_projections
       WHERE ${whereClause}`,
      filterParams,
    );
    const limitParamIdx = filterParams.length + 1;
    const rows = await c.env.DB.query<MemoryRecordRow & { workspace_id?: string | null; user_id?: string | null }>(
      `SELECT id, scope, project_id, projection_class, source_event_ids_json, summary, updated_at, hit_count, last_used_at, status, workspace_id, user_id
       FROM shared_context_projections
       WHERE ${whereClause}
       ORDER BY updated_at DESC
       LIMIT $${limitParamIdx}`,
      [...filterParams, limit],
    );
    const projectRows = await c.env.DB.query<MemoryProjectStatsRow>(
      `SELECT project_id,
              COUNT(*)::int AS total_records,
              COUNT(*) FILTER (WHERE projection_class = 'recent_summary')::int AS recent_summary_count,
              COUNT(*) FILTER (WHERE projection_class = 'durable_memory_candidate')::int AS durable_candidate_count,
              MAX(updated_at) AS updated_at
       FROM shared_context_projections
       WHERE ${whereClause}
       GROUP BY project_id
       ORDER BY MAX(updated_at) DESC
       LIMIT 200`,
      filterParams,
    );
    return c.json({
      stats: buildMemoryStatsView(stats, stats?.total_records ?? 0),
      records: mapMemoryRecordRows(rows.filter((row) => !isMemoryNoiseSummary(row.summary))),
      projects: mapMemoryProjectRows(projectRows),
    });
  }

  const rawRows = await c.env.DB.query<{
    id: string;
    scope: AuthoredContextScope;
    project_id: string;
    projection_class: 'recent_summary' | 'durable_memory_candidate';
    source_event_ids_json: string | string[];
    summary: string;
    content_json: string | Record<string, unknown> | null;
    updated_at: number;
    hit_count?: number | null;
    last_used_at?: number | null;
    status?: 'active' | 'archived' | null;
    workspace_id?: string | null;
    user_id?: string | null;
  }>(
    `SELECT id, scope, project_id, projection_class, source_event_ids_json, summary, content_json, updated_at, hit_count, last_used_at, status, workspace_id, user_id
     FROM shared_context_projections
     WHERE ${whereClause}
     ORDER BY updated_at DESC`,
    filterParams,
  );
  const rows = filterAuthorizedRows(rawRows);
  return c.json(buildSharedMemoryResponse(rows, query, limit));
});

sharedContextRoutes.put('/projects/:enrollmentId/policy', async (c) => {
  const enrollmentId = c.req.param('enrollmentId');
  const enrollment = await c.env.DB.queryOne<{ enterprise_id: string }>(
    'SELECT enterprise_id FROM shared_project_enrollments WHERE id = $1',
    [enrollmentId],
  );
  if (!enrollment) return c.json({ error: 'not_found' }, 404);
  const auth = await requireEnterpriseRole(c, enrollment.enterprise_id, 'admin');
  if (auth instanceof Response) return auth;
  const body = await readJsonBody<{
    allowDegradedProviderSupport?: boolean;
    allowLocalFallback?: boolean;
    requireFullProviderSupport?: boolean;
  }>(c);
  const overrideId = randomHex(16);
  const now = Date.now();
  await c.env.DB.execute(
    'INSERT INTO shared_scope_policy_overrides (id, enterprise_id, enrollment_id, allow_degraded_provider_support, allow_local_fallback, require_full_provider_support, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8) ON CONFLICT (enrollment_id) DO UPDATE SET allow_degraded_provider_support = excluded.allow_degraded_provider_support, allow_local_fallback = excluded.allow_local_fallback, require_full_provider_support = excluded.require_full_provider_support, updated_at = excluded.updated_at, created_by = excluded.created_by',
    [overrideId, enrollment.enterprise_id, enrollmentId, !!body?.allowDegradedProviderSupport, !!body?.allowLocalFallback, !!body?.requireFullProviderSupport, auth.userId, now],
  );
  await logAudit({ userId: auth.userId, action: 'shared_context.policy_override_upserted', details: { enterpriseId: enrollment.enterprise_id, enrollmentId } }, c.env.DB);
  return c.json({
    enterpriseId: enrollment.enterprise_id,
    enrollmentId,
    allowDegradedProviderSupport: !!body?.allowDegradedProviderSupport,
    allowLocalFallback: !!body?.allowLocalFallback,
    requireFullProviderSupport: !!body?.requireFullProviderSupport,
  });
});

sharedContextRoutes.post('/enterprises/:enterpriseId/documents', async (c) => {
  const enterpriseId = c.req.param('enterpriseId');
  const auth = await requireEnterpriseRole(c, enterpriseId, 'admin');
  if (auth instanceof Response) return auth;
  const body = await readJsonBody<{ kind?: DocumentKind; title?: string }>(c);
  const title = body?.title?.trim();
  if (!title || !isDocumentKind(body?.kind)) return c.json({ error: 'invalid_document' }, 400);

  const documentId = randomHex(16);
  const now = Date.now();
  await c.env.DB.execute(
    'INSERT INTO shared_context_documents (id, enterprise_id, kind, title, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $6)',
    [documentId, enterpriseId, body.kind, title, auth.userId, now],
  );
  await logAudit({ userId: auth.userId, action: 'shared_context.document_created', details: { enterpriseId, documentId, kind: body.kind } }, c.env.DB);
  return c.json({ id: documentId, enterpriseId, kind: body.kind, title }, 201);
});

sharedContextRoutes.post('/documents/:documentId/versions', async (c) => {
  const documentId = c.req.param('documentId');
  const document = await c.env.DB.queryOne<{ enterprise_id: string }>(
    'SELECT enterprise_id FROM shared_context_documents WHERE id = $1',
    [documentId],
  );
  if (!document) return c.json({ error: 'not_found' }, 404);
  const auth = await requireEnterpriseRole(c, document.enterprise_id, 'admin');
  if (auth instanceof Response) return auth;
  const body = await readJsonBody<{ contentMd?: string; label?: string }>(c);
  const contentMd = body?.contentMd?.trim();
  if (!contentMd) return c.json({ error: 'content_required' }, 400);

  const versionId = randomHex(16);
  const now = Date.now();
  const count = await c.env.DB.query<{ id: string }>(
    'SELECT id FROM shared_context_document_versions WHERE document_id = $1',
    [documentId],
  );
  const versionNumber = count.length + 1;
  await c.env.DB.execute(
    "INSERT INTO shared_context_document_versions (id, document_id, version_number, label, content_md, status, created_by, created_at) VALUES ($1, $2, $3, $4, $5, 'draft', $6, $7)",
    [versionId, documentId, versionNumber, body?.label?.trim() ?? null, contentMd, auth.userId, now],
  );
  await logAudit({ userId: auth.userId, action: 'shared_context.document_version_created', details: { documentId, versionId, versionNumber } }, c.env.DB);
  return c.json({ id: versionId, documentId, versionNumber, status: 'draft' }, 201);
});

sharedContextRoutes.post('/document-versions/:versionId/activate', async (c) => {
  const versionId = c.req.param('versionId');
  const version = await c.env.DB.queryOne<{ document_id: string; enterprise_id: string }>(
    'SELECT v.document_id, d.enterprise_id FROM shared_context_document_versions v JOIN shared_context_documents d ON d.id = v.document_id WHERE v.id = $1',
    [versionId],
  );
  if (!version) return c.json({ error: 'not_found' }, 404);
  const auth = await requireEnterpriseRole(c, version.enterprise_id, 'admin');
  if (auth instanceof Response) return auth;
  const now = Date.now();
  await c.env.DB.execute(
    "UPDATE shared_context_document_versions SET status = CASE WHEN id = $1 THEN 'active' ELSE CASE WHEN document_id = $2 AND status = 'active' THEN 'superseded' ELSE status END END, activated_at = CASE WHEN id = $1 THEN $3 ELSE activated_at END WHERE document_id = $2",
    [versionId, version.document_id, now],
  );
  await logAudit({ userId: auth.userId, action: 'shared_context.document_version_activated', details: { documentId: version.document_id, versionId } }, c.env.DB);
  return c.json({ ok: true, versionId, status: 'active' });
});

sharedContextRoutes.post('/enterprises/:enterpriseId/document-bindings', async (c) => {
  const enterpriseId = c.req.param('enterpriseId');
  const auth = await requireEnterpriseRole(c, enterpriseId, 'admin');
  if (auth instanceof Response) return auth;
  const body = await readJsonBody<{
    documentId?: string;
    versionId?: string;
    workspaceId?: string | null;
    enrollmentId?: string | null;
    mode?: BindingMode;
    applicabilityRepoId?: string | null;
    applicabilityLanguage?: string | null;
    applicabilityPathPattern?: string | null;
  }>(c);
  if (!body?.documentId || !body?.versionId || !isBindingMode(body?.mode)) return c.json({ error: 'invalid_binding' }, 400);
  if (
    (body.workspaceId !== undefined && body.workspaceId !== null && typeof body.workspaceId !== 'string')
    || (body.enrollmentId !== undefined && body.enrollmentId !== null && typeof body.enrollmentId !== 'string')
  ) {
    return c.json({ error: 'invalid_binding' }, 400);
  }
  const documentId = body.documentId.trim();
  const versionId = body.versionId.trim();
  const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() || null : null;
  const enrollmentId = typeof body.enrollmentId === 'string' ? body.enrollmentId.trim() || null : null;
  if (!documentId || !versionId) return c.json({ error: 'invalid_binding' }, 400);

  const bindingScope = authoredContextScopeForBinding({
    workspaceId,
    enrollmentId,
  });
  const featureFlags = await getCurrentUserMemoryFeatureFlags(c);
  if (bindingScope === 'org_shared' && !isUserMemoryFeatureEnabled(c, MEMORY_FEATURES.orgSharedAuthoredStandards, featureFlags)) {
    return sameShapeNotFound(c);
  }
  const ownedVersion = await c.env.DB.queryOne<{ id: string }>(
    'SELECT v.id FROM shared_context_document_versions v JOIN shared_context_documents d ON d.id = v.document_id WHERE v.id = $1 AND d.id = $2 AND d.enterprise_id = $3',
    [versionId, documentId, enterpriseId],
  );
  if (!ownedVersion) return sameShapeNotFound(c);
  if (workspaceId) {
    const ownedWorkspace = await c.env.DB.queryOne<{ id: string }>(
      'SELECT id FROM shared_context_workspaces WHERE id = $1 AND enterprise_id = $2',
      [workspaceId, enterpriseId],
    );
    if (!ownedWorkspace) return sameShapeNotFound(c);
  }
  if (enrollmentId) {
    const ownedEnrollment = await c.env.DB.queryOne<{ id: string }>(
      'SELECT id FROM shared_project_enrollments WHERE id = $1 AND enterprise_id = $2',
      [enrollmentId, enterpriseId],
    );
    if (!ownedEnrollment) return sameShapeNotFound(c);
  }
  const bindingId = randomHex(16);
  const now = Date.now();
  await c.env.DB.execute(
    "INSERT INTO shared_context_document_bindings (id, enterprise_id, workspace_id, enrollment_id, document_id, version_id, binding_mode, applicability_repo_id, applicability_language, applicability_path_pattern, status, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'active', $11, $12)",
    [bindingId, enterpriseId, workspaceId, enrollmentId, documentId, versionId, body.mode, body.applicabilityRepoId ?? null, body.applicabilityLanguage ?? null, body.applicabilityPathPattern ?? null, auth.userId, now],
  );
  await logAudit({ userId: auth.userId, action: 'shared_context.document_binding_created', details: { enterpriseId, bindingId, documentId, versionId } }, c.env.DB);
  return c.json({
    id: bindingId,
    enterpriseId,
    workspaceId,
    enrollmentId,
    scope: bindingScope,
    documentId,
    versionId,
    mode: body.mode,
    status: 'active',
  }, 201);
});

sharedContextRoutes.post('/document-bindings/:bindingId/deactivate', async (c) => {
  const bindingId = c.req.param('bindingId');
  const binding = await c.env.DB.queryOne<{
    enterprise_id: string;
    workspace_id: string | null;
    enrollment_id: string | null;
  }>(
    'SELECT enterprise_id, workspace_id, enrollment_id FROM shared_context_document_bindings WHERE id = $1',
    [bindingId],
  );
  if (!binding) return sameShapeNotFound(c);
  const bindingScope = authoredContextScopeForBinding({
    workspaceId: binding.workspace_id,
    enrollmentId: binding.enrollment_id,
  });
  const featureFlags = await getCurrentUserMemoryFeatureFlags(c);
  if (bindingScope === 'org_shared' && !isUserMemoryFeatureEnabled(c, MEMORY_FEATURES.orgSharedAuthoredStandards, featureFlags)) {
    return sameShapeNotFound(c);
  }
  const auth = await requireEnterpriseRole(c, binding.enterprise_id, 'admin');
  if (auth instanceof Response) return auth;
  const now = Date.now();
  await c.env.DB.execute(
    "UPDATE shared_context_document_bindings SET status = 'inactive', deactivated_at = $1 WHERE id = $2",
    [now, bindingId],
  );
  await logAudit({ userId: auth.userId, action: 'shared_context.document_binding_deactivated', details: { enterpriseId: binding.enterprise_id, bindingId } }, c.env.DB);
  return c.json({ ok: true, bindingId, status: 'inactive' });
});

// ── Memory recall — pgvector cosine search with lexical/pg_trgm fallback ────

/**
 * POST /:id/shared-context/memory/recall
 * Searches personal + enterprise memory using pgvector embedding similarity.
 * Always merges an exact lexical fallback so durable facts like hostnames,
 * IPs, ports, IDs, and shell commands cannot be missed by vector ranking.
 * Falls back further to pg_trgm when embedding model is unavailable.
 * Used by daemon send path to auto-inject relevant memories into agent prompts.
 */
sharedContextRoutes.post('/:id/shared-context/memory/recall', async (c) => {
  const serverId = c.req.param('id')!;
  const authority = await resolveDaemonCallerAuthority(c, {
    targetServerId: serverId,
    allowOwnerCrossServer: false,
  });
  if (!authority.ok) return daemonScopeFailure(c, authority);
  const userId = authority.actorUserId;
  const role = await resolveServerRole(c.env.DB, serverId, userId);
  if (role === 'none' && authority.kind !== 'participant_daemon') return c.json({ error: 'forbidden' }, 403);
  const runtimeConfigRow = await c.env.DB.queryOne<{ shared_context_runtime_config: Record<string, unknown> | string | null }>(
    'SELECT shared_context_runtime_config FROM servers WHERE id = $1',
    [serverId],
  );
  const runtimeConfig = normalizeSharedContextRuntimeConfig(
    typeof runtimeConfigRow?.shared_context_runtime_config === 'string'
      ? JSON.parse(runtimeConfigRow.shared_context_runtime_config)
      : runtimeConfigRow?.shared_context_runtime_config,
  );

  let body: { query: string; projectId?: string; limit?: number; mode?: 'recall' | 'search'; sessionKind?: string; hasProjectBinding?: boolean };
  try {
    body = await c.req.json() as typeof body;
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }
  const { query, limit: rawLimit } = body;
  const projectId = typeof body.projectId === 'string' && body.projectId.trim()
    ? body.projectId.trim()
    : undefined;
  if (!query || typeof query !== 'string' || query.trim().length === 0) {
    return c.json({ error: 'query_required' }, 400);
  }
  // Template-prompt skip: OpenSpec / slash-command / skill-template queries
  // are not natural-language requests; a recall over them returns noise.
  // See shared/template-prompt-patterns.ts.
  if (isTemplatePrompt(query)) {
    return c.json({ results: [], vectorSearch: false, skipped: 'template_prompt' });
  }
  // Imperative-command skip: short ops directives ("commit&push", "redeploy",
  // "continue") are task-control verbs, not semantic queries. Running recall
  // on them wastes candidates on the current task's own logs.
  if (isImperativeCommand(query)) {
    return c.json({ results: [], vectorSearch: false, skipped: 'imperative_command' });
  }
  const searchMode = body.mode === 'search';
  const recallMode = body.mode !== 'search';
  const shellOrScratchRecall = recallMode && !projectId && (body.sessionKind === 'shell' || body.sessionKind === 'scratch');
  if (searchMode && !projectId) {
    return c.json({ results: [], vectorSearch: false, skipped: 'project_required' });
  }
  if (recallMode && !projectId && !shellOrScratchRecall) {
    return c.json({ results: [], vectorSearch: false, skipped: 'project_required' });
  }
  const limitCap = searchMode ? 100 : 20;
  const defaultLimit = searchMode ? 20 : 5;
  const limit = clampIntLimit(rawLimit, defaultLimit, 1, limitCap);
  const candidateLimit = Math.max(limit * 4, searchMode ? 40 : 20);

  // Try vector search first, fall back to pg_trgm
  const { generateEmbedding, embeddingToSql } = await import('../util/embedding.js');
  const queryEmbedding = await generateEmbedding(query);

  type RecallRow = {
    id: string;
    project_id: string;
    projection_class: ProjectionClass;
    summary: string;
    updated_at: number;
    score: number;
    hit_count?: number | null;
    last_used_at?: number | null;
    enterprise_id?: string | null;
    // The daemon that originally produced this projection. The daemon needs
    // this to follow `get_memory_sources` back to the owning machine's local
    // SQLite (the only place the raw events live). Without surfacing it,
    // cross-daemon source resolution is impossible. See
    // openspec/changes/memory-source-server-routing.
    origin_server_id: string;
    match_kind?: 'exact' | 'semantic' | 'trigram' | null;
  };

  let currentEnterpriseId: string | undefined;
  const plugin = getLoadedEnterpriseServerPlugin();
  if (projectId && plugin?.resolveSharedContextNamespace) {
    const nsResolved = await plugin.resolveSharedContextNamespace(c.env.DB, {
      userId,
      canonicalRepoId: projectId,
    });
    currentEnterpriseId = nsResolved?.enterpriseId ?? undefined;
  } else if (projectId) {
    const enterpriseRow = await c.env.DB.queryOne<{ enterprise_id: string }>(
      `SELECT e.enterprise_id
       FROM shared_project_enrollments e
       JOIN team_members tm ON tm.team_id = e.enterprise_id AND tm.user_id = $1
       WHERE e.canonical_repo_id = $2
         AND e.status = 'active'
       LIMIT 1`,
      [userId, projectId],
    );
    currentEnterpriseId = enterpriseRow?.enterprise_id;
  }

  const scopeFilter = await resolveSharedMemoryReadScope(c.env.DB, {
    userId: authority.userId,
    actorUserId: userId,
    enterpriseId: currentEnterpriseId ?? null,
    projectId: projectId ?? null,
  });
  const allowedEnterpriseScopes = [...REPLICABLE_SHARED_PROJECTION_SCOPES];

  let personalRows: RecallRow[];
  let enterpriseRows: RecallRow[];
  const lexicalLikePatterns = buildLexicalLikePatterns(query);

  const loadPersonalLexicalRows = () => c.env.DB.query<RecallRow>(
    `SELECT p.id, p.project_id, p.projection_class, p.summary, p.updated_at,
            p.hit_count, p.last_used_at, p.enterprise_id, p.server_id AS origin_server_id,
            1.0 AS score, 'exact' AS match_kind
       FROM shared_context_projections p
      WHERE p.scope = 'personal' AND p.user_id = $1
        AND p.status = 'active'
        ${projectId ? 'AND p.project_id = $2' : 'AND p.project_id IS NULL'}
        AND EXISTS (
          SELECT 1 FROM unnest($${projectId ? 3 : 2}::text[]) AS pat(pattern)
          WHERE LOWER(p.summary) LIKE pat.pattern ESCAPE '\\'
             OR LOWER(COALESCE(p.content_json::text, '')) LIKE pat.pattern ESCAPE '\\'
        )
      ORDER BY p.updated_at DESC
      LIMIT $${projectId ? 4 : 3}`,
    [userId, ...(projectId ? [projectId] : []), lexicalLikePatterns, candidateLimit],
  );

  type ScopedRecallRow = RecallRow & { scope?: string; workspace_id?: string | null; user_id?: string | null };
  const canAccessRecallRow = (row: ScopedRecallRow): boolean => scopeFilter.canAccessRow({
    id: row.id,
    scope: row.scope ?? 'project_shared',
    enterpriseId: row.enterprise_id ?? null,
    workspaceId: row.workspace_id ?? null,
    userId: row.user_id ?? null,
    projectId: row.project_id,
    status: 'active',
  });
  const buildEnterpriseScopeSql = (p: (value: unknown) => string) => {
    const predicate = scopeFilter.buildEnterprisePredicate('p', userId, p, allowedEnterpriseScopes);
    const conditions = [
      `p.status = 'active'`,
      `p.project_id = ${p(projectId!)}`,
      predicate,
    ];
    return { conditions };
  };

  const loadEnterpriseLexicalRows = async (): Promise<RecallRow[]> => {
    if (!projectId) return [];
    return fetchAuthorizedPagedRows({
      limit: candidateLimit,
      fetchPage: async (offset, pageLimit) => {
        const params: unknown[] = [];
        const p = (value: unknown): string => {
          params.push(value);
          return `$${params.length}`;
        };
        const { conditions } = buildEnterpriseScopeSql(p);
        const patPlaceholder = p(lexicalLikePatterns);
        const limitPlaceholder = p(pageLimit);
        const offsetPlaceholder = p(offset);
        return c.env.DB.query<ScopedRecallRow>(
          `SELECT p.id, p.project_id, p.projection_class, p.summary, p.updated_at,
                  p.hit_count, p.last_used_at, p.enterprise_id, p.workspace_id, p.user_id, p.scope,
                  p.server_id AS origin_server_id,
                  1.0 AS score, 'exact' AS match_kind
             FROM shared_context_projections p
            WHERE ${conditions.join('\n              AND ')}
              AND EXISTS (
                SELECT 1 FROM unnest(${patPlaceholder}::text[]) AS pat(pattern)
                WHERE LOWER(p.summary) LIKE pat.pattern ESCAPE '\\'
                   OR LOWER(COALESCE(p.content_json::text, '')) LIKE pat.pattern ESCAPE '\\'
              )
            ORDER BY p.updated_at DESC, p.id ASC
            LIMIT ${limitPlaceholder}
            OFFSET ${offsetPlaceholder}`,
          params,
        );
      },
      canAccess: canAccessRecallRow,
    });
  };

  if (queryEmbedding) {
    const vecSql = embeddingToSql(queryEmbedding);

    // pgvector cosine distance: <=> returns distance (0 = identical), convert to similarity
    const [personalVectorRows, enterpriseVectorRows, personalLexicalRows, enterpriseLexicalRows] = await Promise.all([
      c.env.DB.query<RecallRow>(
      `SELECT p.id, p.project_id, p.projection_class, p.summary, p.updated_at,
              p.hit_count, p.last_used_at, p.enterprise_id, p.server_id AS origin_server_id,
              1 - (e.embedding <=> $1::vector) AS score, 'semantic' AS match_kind
       FROM shared_context_projections p
       JOIN shared_context_embeddings e ON e.source_id = p.id AND e.source_kind = 'projection'
       WHERE p.scope = 'personal' AND p.user_id = $2
         AND p.status = 'active'
         ${projectId ? 'AND p.project_id = $3' : 'AND p.project_id IS NULL'}
       ORDER BY e.embedding <=> $1::vector
       LIMIT $${projectId ? 4 : 3}`,
      [vecSql, userId, ...(projectId ? [projectId] : []), candidateLimit],
      ),
      (async (): Promise<RecallRow[]> => {
        if (!projectId) return [];
        return fetchAuthorizedPagedRows({
          limit: candidateLimit,
          fetchPage: async (offset, pageLimit) => {
            const params: unknown[] = [];
            const p = (value: unknown): string => {
              params.push(value);
              return `$${params.length}`;
            };
            const vecPlaceholder = p(vecSql);
            const { conditions } = buildEnterpriseScopeSql(p);
            const limitPlaceholder = p(pageLimit);
            const offsetPlaceholder = p(offset);
            return c.env.DB.query<ScopedRecallRow>(
              `SELECT p.id, p.project_id, p.projection_class, p.summary, p.updated_at,
                      p.hit_count, p.last_used_at, p.enterprise_id, p.workspace_id, p.user_id, p.scope,
                      p.server_id AS origin_server_id,
                      1 - (e.embedding <=> ${vecPlaceholder}::vector) AS score, 'semantic' AS match_kind
               FROM shared_context_projections p
               JOIN shared_context_embeddings e ON e.source_id = p.id AND e.source_kind = 'projection'
               WHERE ${conditions.join('\n                 AND ')}
               ORDER BY e.embedding <=> ${vecPlaceholder}::vector, p.id ASC
               LIMIT ${limitPlaceholder}
               OFFSET ${offsetPlaceholder}`,
              params,
            );
          },
          canAccess: canAccessRecallRow,
        });
      })(),
      loadPersonalLexicalRows(),
      loadEnterpriseLexicalRows(),
    ]);
    personalRows = [...personalLexicalRows, ...personalVectorRows];
    enterpriseRows = [...enterpriseLexicalRows, ...enterpriseVectorRows];
  } else {
    // Fallback: exact lexical + pg_trgm text similarity (for when embedding model is unavailable)
    const [personalLexicalRows, enterpriseLexicalRows, personalTrigramRows, enterpriseTrigramRows] = await Promise.all([
      loadPersonalLexicalRows(),
      loadEnterpriseLexicalRows(),
      c.env.DB.query<RecallRow>(
      `SELECT p.id, p.project_id, p.projection_class, p.summary, p.updated_at,
              p.hit_count, p.last_used_at, p.enterprise_id, p.server_id AS origin_server_id,
              similarity(p.summary, $1) AS score, 'trigram' AS match_kind
       FROM (
         SELECT id, project_id, projection_class, summary, updated_at,
                hit_count, last_used_at, enterprise_id, server_id
         FROM shared_context_projections
         WHERE scope = 'personal' AND user_id = $2
           AND status = 'active'
           ${projectId ? 'AND project_id = $3' : 'AND project_id IS NULL'}
         ORDER BY updated_at DESC
         LIMIT $${projectId ? 5 : 4}
       ) p
       WHERE p.summary % $1
       ORDER BY score DESC
       LIMIT $${projectId ? 4 : 3}`,
      [query, userId, ...(projectId ? [projectId] : []), candidateLimit, TRIGRAM_FALLBACK_SCAN_LIMIT],
      ),
      (async (): Promise<RecallRow[]> => {
        if (!projectId) return [];
        return fetchAuthorizedPagedRows({
          limit: candidateLimit,
          fetchPage: async (offset, pageLimit) => {
            const params: unknown[] = [];
            const p = (value: unknown): string => {
              params.push(value);
              return `$${params.length}`;
            };
            const queryPlaceholder = p(query);
            const { conditions } = buildEnterpriseScopeSql(p);
            const scanLimitPlaceholder = p(TRIGRAM_FALLBACK_SCAN_LIMIT);
            const limitPlaceholder = p(pageLimit);
            const offsetPlaceholder = p(offset);
            return c.env.DB.query<ScopedRecallRow>(
              `SELECT p.id, p.project_id, p.projection_class, p.summary, p.updated_at,
                      p.hit_count, p.last_used_at, p.enterprise_id, p.workspace_id, p.user_id, p.scope,
                      p.server_id AS origin_server_id,
                      similarity(p.summary, ${queryPlaceholder}) AS score, 'trigram' AS match_kind
               FROM (
                 SELECT p.id, p.project_id, p.projection_class, p.summary, p.updated_at,
                        p.hit_count, p.last_used_at, p.enterprise_id, p.workspace_id, p.user_id, p.scope,
                        p.server_id
                 FROM shared_context_projections p
                 WHERE ${conditions.join('\n                   AND ')}
                 ORDER BY p.updated_at DESC, p.id ASC
                 LIMIT ${scanLimitPlaceholder}
               ) p
               WHERE p.summary % ${queryPlaceholder}
               ORDER BY score DESC, p.id ASC
               LIMIT ${limitPlaceholder}
               OFFSET ${offsetPlaceholder}`,
              params,
            );
          },
          canAccess: canAccessRecallRow,
        });
      })(),
    ]);
    personalRows = [...personalLexicalRows, ...personalTrigramRows];
    enterpriseRows = [...enterpriseLexicalRows, ...enterpriseTrigramRows];
  }

  // Merge, deduplicate by id, sort by composite relevance score.
  // Result-side template filter: legacy projections whose summary reflects
  // a templated workflow origin must not leak back through recall.
  const seen = new Set<string>();
  const currentProjectId = projectId ?? '__unknown_current_project__';
  const results: Array<{
    id: string;
    projectId: string;
    class: string;
    summary: string;
    updatedAt: number;
    score: number;
    source: 'personal' | 'enterprise';
    originServerId: string;
    matchKind: 'exact' | 'semantic' | 'trigram';
  }> = [];
  for (const row of personalRows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    if (isTemplateOriginSummary(row.summary) || isMemoryNoiseSummary(row.summary)) continue;
    results.push({
      id: row.id,
      projectId: row.project_id,
      class: row.projection_class,
      summary: row.summary,
      updatedAt: row.updated_at,
      score: computeRelevanceScore({
        similarity: row.score,
        lastUsedAt: row.last_used_at ?? row.updated_at,
        hitCount: row.hit_count ?? 0,
        projectionClass: row.projection_class,
        memoryProjectId: row.project_id,
        currentProjectId,
      }, runtimeConfig.memoryScoringWeights),
      source: 'personal',
      originServerId: row.origin_server_id,
      matchKind: row.match_kind ?? 'semantic',
    });
  }
  for (const row of enterpriseRows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    if (isTemplateOriginSummary(row.summary) || isMemoryNoiseSummary(row.summary)) continue;
    results.push({
      id: row.id,
      projectId: row.project_id,
      class: row.projection_class,
      summary: row.summary,
      updatedAt: row.updated_at,
      score: computeRelevanceScore({
        similarity: row.score,
        lastUsedAt: row.last_used_at ?? row.updated_at,
        hitCount: row.hit_count ?? 0,
        projectionClass: row.projection_class,
        memoryProjectId: row.project_id,
        currentProjectId,
        memoryEnterpriseId: row.enterprise_id ?? undefined,
        currentEnterpriseId,
      }, runtimeConfig.memoryScoringWeights),
      source: 'enterprise',
      originServerId: row.origin_server_id,
      matchKind: row.match_kind ?? 'semantic',
    });
  }
  // Content-level dedup: projections stored before the writer's store-time
  // dedup landed (or from historical daemons) can produce multiple rows with
  // the same (class, normalized-summary) but different IDs. ID-based dedup
  // above cannot merge them, so they'd surface as three identical
  // Related-history cards at the same score. Collapse by normalized summary
  // here — keep the highest-scoring representative, then prefer personal
  // over enterprise on ties (personal is closer to the current user's work).
  const matchKindRank = { exact: 0, semantic: 1, trigram: 2 } satisfies Record<'exact' | 'semantic' | 'trigram', number>;
  const projectionClassRank = { durable_memory_candidate: 0, recent_summary: 1, master_summary: 2 } satisfies Record<ProjectionClass, number>;
  results.sort((a, b) => {
    if (a.matchKind !== b.matchKind) return matchKindRank[a.matchKind] - matchKindRank[b.matchKind];
    const aClassRank = projectionClassRank[a.class as ProjectionClass] ?? 9;
    const bClassRank = projectionClassRank[b.class as ProjectionClass] ?? 9;
    if (aClassRank !== bClassRank) return aClassRank - bClassRank;
    if (b.score !== a.score) return b.score - a.score;
    if (a.source !== b.source) return a.source === 'personal' ? -1 : 1;
    return b.updatedAt - a.updatedAt;
  });
  const seenFingerprints = new Set<string>();
  const dedupedResults: typeof results = [];
  for (const entry of results) {
    const fp = `${entry.class}\u0000${normalizeSummaryForFingerprint(entry.summary)}`;
    if (seenFingerprints.has(fp)) continue;
    seenFingerprints.add(fp);
    dedupedResults.push(entry);
  }

  // Cap rule: configurable floor (default 0.4), top 3, extend to 5 iff all >= 0.6.
  // See shared/memory-scoring.ts. The client-supplied `limit` is an upper
  // bound on the extend cap — a client asking for <=3 shrinks defaultCap;
  // a client asking for >=5 keeps the default extend cap.
  const cappedDefault = Math.min(limit, 3);
  const cappedExtend = Math.min(Math.max(limit, cappedDefault), 5);
  const topResults = searchMode
    ? dedupedResults.slice(0, limit)
    : applyRecallCapRule(dedupedResults, {
      minFloor: runtimeConfig.memoryRecallMinScore,
      defaultCap: cappedDefault,
      extendCap: cappedExtend,
    });

  // Record hits only for projections that actually survived the cap rule —
  // items dropped by floor or session-side filtering never reached the
  // user's prompt and should not receive a spaced-repetition credit.
  const hitIds = topResults.map((r) => r.id);
  if (hitIds.length > 0) {
    const now = Date.now();
    const placeholders = hitIds.map((_, i) => `$${i + 2}`).join(', ');
    c.env.DB.execute(
      `UPDATE shared_context_projections SET hit_count = hit_count + 1, last_used_at = $1 WHERE id IN (${placeholders})`,
      [now, ...hitIds],
    ).catch(() => { /* non-fatal */ });
  }

  return c.json({ results: topResults, vectorSearch: !!queryEmbedding });
});
