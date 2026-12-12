import type { Database } from '../db/client.js';
import type { ContextNamespace } from '../../../shared/context-types.js';
import {
  getMemoryScopePolicy,
  isMemoryScope,
  type AuthoredContextScope,
  type RawSourceAccessPolicy,
} from '../../../shared/memory-scope.js';
import type {
  EnterpriseAuthorizedSharedMemoryScopeResult,
  EnterpriseServerPlugin,
  EnterpriseSharedMemoryProjectionRef,
} from '../enterprise-contract.js';
import { getLoadedEnterpriseServerPlugin } from '../enterprise-host.js';

export type SharedProjectEnrollmentRow = {
  id: string;
  enterprise_id: string;
  workspace_id: string | null;
  scope: AuthoredContextScope;
  status: 'active' | 'pending_removal' | 'removed';
};

export interface AuthoritativeSharedNamespaceResult {
  refused: boolean;
  pluginHandled: boolean;
  enterpriseId: string | null;
  workspaceId: string | null;
  scope?: AuthoredContextScope;
}

export async function resolveAuthoritativeSharedNamespace(
  db: Database,
  params: {
    serverRow: { teamId?: string | null };
    actorUserId: string;
    canonicalRepoId: string;
    requestedEnterpriseId?: string | null;
    requestedWorkspaceId?: string | null;
  },
): Promise<AuthoritativeSharedNamespaceResult> {
  const plugin = getLoadedEnterpriseServerPlugin();
  if (plugin?.resolveSharedContextNamespace) {
    const resolvedNs = await plugin.resolveSharedContextNamespace(db, {
      userId: params.actorUserId,
      canonicalRepoId: params.canonicalRepoId,
      requestedEnterpriseId: params.requestedEnterpriseId ?? params.serverRow.teamId ?? null,
      requestedWorkspaceId: params.requestedWorkspaceId ?? null,
    });
    if (resolvedNs !== null && resolvedNs !== undefined) {
      if (resolvedNs.enterpriseId === null) {
        return { refused: true, pluginHandled: true, enterpriseId: null, workspaceId: null };
      }
      // Never trust client requestedWorkspaceId when plugin leaves workspaceId unset/null.
      return {
        refused: false,
        pluginHandled: true,
        enterpriseId: resolvedNs.enterpriseId,
        workspaceId: resolvedNs.workspaceId ?? null,
        ...(resolvedNs.scope ? { scope: resolvedNs.scope } : {}),
      };
    }
  }
  return {
    refused: false,
    pluginHandled: false,
    enterpriseId: params.requestedEnterpriseId ?? params.serverRow.teamId ?? null,
    workspaceId: params.requestedWorkspaceId ?? null,
  };
}

/**
 * Exact (enterprise_id, canonical_repo_id, workspace_id, scope) enrollment lookup.
 * Never falls back from an explicit workspace A to another workspace B on the same repo.
 */
export async function lookupExactSharedProjectEnrollment(
  db: Database,
  params: {
    enterpriseId: string;
    canonicalRepoId: string;
    requestedWorkspaceId?: string | null;
    requestedScope?: string | null;
    allowSingleWorkspaceDiscovery?: boolean;
    strictWorkspaceMatch?: boolean;
  },
): Promise<{
  enrollment: SharedProjectEnrollmentRow | null;
  hasAnyRepoEnrollment: boolean;
  scopeMismatch: boolean;
}> {
  const sql = 'SELECT id, enterprise_id, workspace_id, scope, status FROM shared_project_enrollments WHERE enterprise_id = $1 AND canonical_repo_id = $2';
  let list = typeof db.query === 'function'
    ? await db.query<SharedProjectEnrollmentRow>(sql, [params.enterpriseId, params.canonicalRepoId])
    : [];
  if (list.length === 0) {
    const single = await db.queryOne<SharedProjectEnrollmentRow>(sql, [params.enterpriseId, params.canonicalRepoId]);
    if (single) list = [single];
  }
  if (list.length === 0) {
    return { enrollment: null, hasAnyRepoEnrollment: false, scopeMismatch: false };
  }

  const reqWs = params.requestedWorkspaceId?.trim() || null;
  const reqScope = params.requestedScope?.trim() || null;

  const pickBest = (candidates: SharedProjectEnrollmentRow[]): SharedProjectEnrollmentRow | null => {
    if (candidates.length === 0) return null;
    if (reqScope) {
      const exactScopeActive = candidates.find((r) => r.scope === reqScope && r.status === 'active');
      if (exactScopeActive) return exactScopeActive;
      const exactScopeAny = candidates.find((r) => r.scope === reqScope);
      if (exactScopeAny) return exactScopeAny;
    }
    return candidates.find((r) => r.status === 'active') ?? candidates[0]!;
  };

  let matched: SharedProjectEnrollmentRow | null = null;
  if (params.strictWorkspaceMatch) {
    const exactRows = list.filter((r) => (r.workspace_id ?? null) === reqWs);
    matched = pickBest(exactRows);
  } else if (reqWs) {
    const exactWsRows = list.filter((r) => r.workspace_id === reqWs);
    if (exactWsRows.length > 0) {
      matched = pickBest(exactWsRows);
    } else if (reqScope !== 'workspace_shared') {
      // Non-workspace-only scopes may ride on an enterprise-wide (workspace_id IS NULL) enrollment,
      // but NEVER substitute another concrete workspace's enrollment.
      matched = pickBest(list.filter((r) => !r.workspace_id));
    }
  } else {
    const enterpriseWideRows = list.filter((r) => !r.workspace_id);
    if (enterpriseWideRows.length > 0) {
      matched = pickBest(enterpriseWideRows);
    } else if (params.allowSingleWorkspaceDiscovery && reqScope !== 'workspace_shared') {
      // Single-workspace fallback when caller omitted workspaceId: resolve only if
      // there is a single unambiguous active enrollment matching any requested scope.
      const candidates = reqScope ? list.filter((r) => r.scope === reqScope) : list;
      const activeCandidates = candidates.filter((r) => r.status === 'active');
      if (candidates.length === 1 && activeCandidates.length === 1) {
        matched = activeCandidates[0]!;
      }
    }
  }

  const scopeMismatch = Boolean(matched && reqScope && matched.scope !== reqScope);
  return {
    enrollment: matched,
    hasAnyRepoEnrollment: true,
    scopeMismatch,
  };
}

export interface SharedMemoryScopeFilterSql {
  /** Enterprise scope decision returned by plugin, when a plugin implements resolveAuthorizedSharedMemoryScopes. */
  authorizedScope: EnterpriseAuthorizedSharedMemoryScopeResult | null;
  /** Whether an enterprise row belongs to plugin-managed domain vs normal OSS team_members domain. */
  isManagedEnterprise: (enterpriseId: string | null | undefined) => boolean;
  /** Build parameterized SQL predicate + JOIN clauses permitting EITHER plugin-managed rows OR unmanaged team_members rows. */
  buildEnterprisePredicate: (
    alias: string,
    actorUserId: string,
    p: (value: unknown) => string,
    allowedCandidateScopes: readonly string[],
  ) => string;
  /** Row-level plugin filter that respects managed vs unmanaged domains. */
  canAccessRow: (row: EnterpriseSharedMemoryProjectionRef) => boolean;
}

export async function resolveSharedMemoryReadScope(
  db: Database,
  input: {
    userId: string;
    actorUserId: string;
    enterpriseId?: string | null;
    projectId?: string | null;
    requestedScopes?: string[];
  },
): Promise<SharedMemoryScopeFilterSql> {
  const plugin = getLoadedEnterpriseServerPlugin();
  const authorizedScope = plugin?.resolveAuthorizedSharedMemoryScopes
    ? await plugin.resolveAuthorizedSharedMemoryScopes(db, {
        userId: input.userId,
        actorUserId: input.actorUserId,
        enterpriseId: input.enterpriseId ?? null,
        projectId: input.projectId ?? null,
        requestedScopes: input.requestedScopes,
      })
    : null;

  const hasExplicitManagedList = Array.isArray(authorizedScope?.managedEnterpriseIds);
  const managedSet = hasExplicitManagedList ? new Set(authorizedScope!.managedEnterpriseIds!) : null;

  const isManagedEnterprise = (enterpriseId: string | null | undefined): boolean => {
    if (!authorizedScope) return false;
    if (!enterpriseId) return false;
    if (managedSet) return managedSet.has(enterpriseId);
    // Legacy single-plugin behavior when managedEnterpriseIds is omitted: all enterprise_id rows go through plugin.
    return true;
  };

  const canAccessRow = (row: EnterpriseSharedMemoryProjectionRef): boolean => {
    if ((row.status ?? 'active') !== 'active') return false;
    if (row.scope === 'personal') {
      return !row.userId || row.userId === input.actorUserId;
    }
    if (!authorizedScope) return true;
    if (!isManagedEnterprise(row.enterpriseId)) {
      // Unmanaged OSS team rows already satisfied team_members SQL predicate.
      return true;
    }
    if (!row.enterpriseId || !authorizedScope.enterpriseIds.includes(row.enterpriseId)) return false;
    if (!authorizedScope.allowedScopes.includes(row.scope)) return false;
    if (row.workspaceId && !authorizedScope.allowedTeamIds.includes(row.workspaceId)) return false;
    if (authorizedScope.canAccessProjection && !authorizedScope.canAccessProjection(row)) return false;
    return true;
  };

  const buildEnterprisePredicate = (
    tableAlias: string,
    actorUserId: string,
    p: (value: unknown) => string,
    allowedCandidateScopes: readonly string[],
  ): string => {
    const col = tableAlias ? `${tableAlias}.` : '';
    const candidateScopesList = [...allowedCandidateScopes];
    const makeScopeGuard = (): string => (
      candidateScopesList.length > 0
        ? `${col}scope = ANY(${p(candidateScopesList)}::text[])`
        : 'FALSE'
    );

    if (!authorizedScope) {
      return `${makeScopeGuard()} AND EXISTS (
        SELECT 1 FROM team_members tm
        WHERE tm.team_id = ${col}enterprise_id AND tm.user_id = ${p(actorUserId)}
      )`;
    }

    const permittedPluginScopes = candidateScopesList.filter((scope) => authorizedScope.allowedScopes.includes(scope));
    const makePluginPredicate = (): string => (
      permittedPluginScopes.length > 0 && authorizedScope.enterpriseIds.length > 0
        ? `(${col}scope = ANY(${p(permittedPluginScopes)}::text[])
            AND ${col}enterprise_id = ANY(${p(authorizedScope.enterpriseIds)}::text[])
            AND (${col}workspace_id IS NULL OR ${col}workspace_id = ANY(${p(authorizedScope.allowedTeamIds)}::text[])))`
        : 'FALSE'
    );

    if (!hasExplicitManagedList) {
      return makePluginPredicate();
    }

    const managedIds = authorizedScope.managedEnterpriseIds!;
    const makeUnmanagedBranch = (): string => `(${makeScopeGuard()}
      AND (${col}enterprise_id IS NOT NULL)
      ${managedIds.length > 0 ? `AND NOT (${col}enterprise_id = ANY(${p(managedIds)}::text[]))` : ''}
      AND EXISTS (
        SELECT 1 FROM team_members tm
        WHERE tm.team_id = ${col}enterprise_id AND tm.user_id = ${p(actorUserId)}
      ))`;

    if (managedIds.length === 0) {
      return makeUnmanagedBranch();
    }
    return `((${col}enterprise_id = ANY(${p(managedIds)}::text[]) AND ${makePluginPredicate()}) OR ${makeUnmanagedBranch()})`;
  };

  return {
    authorizedScope,
    isManagedEnterprise,
    buildEnterprisePredicate,
    canAccessRow,
  };
}

/**
 * Paginate filtered database queries until `limit` authorized rows are collected
 * or the underlying result set is exhausted. Prevents plugin `canAccessProjection`
 * denials at the top of the sort order from dropping older authorized rows.
 */
export async function fetchAuthorizedPagedRows<TRow>(params: {
  limit: number;
  pageSize?: number;
  maxScan?: number;
  fetchPage: (offset: number, pageLimit: number) => Promise<TRow[]>;
  canAccess: (row: TRow) => boolean;
}): Promise<TRow[]> {
  const limit = Math.max(1, params.limit);
  let pageSize = Math.max(params.pageSize ?? Math.max(limit * 4, 50), limit);
  const maxBatchSize = 1000;
  const accepted: TRow[] = [];
  let offset = 0;

  while (accepted.length < limit) {
    if (params.maxScan !== undefined && offset >= params.maxScan) {
      break;
    }
    const batch = await params.fetchPage(offset, pageSize);
    if (batch.length === 0) break;
    for (const row of batch) {
      if (params.canAccess(row)) {
        accepted.push(row);
        if (accepted.length >= limit) break;
      }
    }
    if (batch.length < pageSize) break;
    offset += batch.length;
    if (pageSize < maxBatchSize) {
      pageSize = Math.min(maxBatchSize, pageSize * 2);
    }
  }
  return accepted;
}

export interface SharedProjectionReadRow {
  id: string;
  server_id?: string | null;
  scope?: string | null;
  enterprise_id?: string | null;
  workspace_id?: string | null;
  user_id?: string | null;
  project_id?: string | null;
  status?: string | null;
  origin?: string | null;
}

export async function verifySharedProjectionReadAccess(
  db: Database,
  input: {
    ownerUserId: string;
    actorUserId: string;
    projectId: string;
    forRawSources?: boolean;
  },
  row: SharedProjectionReadRow,
  pluginOverride?: EnterpriseServerPlugin | null,
): Promise<boolean> {
  if ((row.status ?? 'active') !== 'active') return false;
  if (!row.scope || row.scope === 'personal') {
    if (row.user_id && row.user_id !== input.actorUserId) return false;
    if (input.forRawSources) {
      const policy = getMemoryScopePolicy('personal').rawSourceAccess;
      if (policy === 'none') return false;
      if (policy === 'owner_only' && row.user_id && row.user_id !== input.actorUserId) return false;
    }
    return true;
  }

  const plugin = pluginOverride !== undefined ? pluginOverride : getLoadedEnterpriseServerPlugin();
  const projectId = row.project_id ?? input.projectId;
  const scopeFilter = await resolveSharedMemoryReadScope(db, {
    userId: input.ownerUserId,
    actorUserId: input.actorUserId,
    enterpriseId: row.enterprise_id ?? null,
    projectId,
    requestedScopes: [row.scope],
  });

  const ref: EnterpriseSharedMemoryProjectionRef = {
    id: row.id,
    scope: row.scope,
    enterpriseId: row.enterprise_id ?? null,
    workspaceId: row.workspace_id ?? null,
    userId: row.user_id ?? null,
    projectId,
    status: row.status ?? 'active',
  };

  const managed = scopeFilter.isManagedEnterprise(row.enterprise_id);
  if (managed) {
    if (!scopeFilter.canAccessRow(ref)) return false;
  } else {
    if (!row.enterprise_id) return false;
    const member = await db.queryOne<{ role: string }>(
      'SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2',
      [row.enterprise_id, input.actorUserId],
    );
    if (!member) return false;
  }

  if (input.forRawSources) {
    let effectiveRawPolicy: RawSourceAccessPolicy;
    if (managed && scopeFilter.authorizedScope?.rawSourcePolicyByScope?.[row.scope]) {
      effectiveRawPolicy = scopeFilter.authorizedScope.rawSourcePolicyByScope[row.scope]!;
    } else if (managed) {
      // Managed enterprise shared scopes default to owner_only unless plugin/policy explicitly relaxes them.
      effectiveRawPolicy = 'owner_only';
    } else {
      effectiveRawPolicy = isMemoryScope(row.scope) ? getMemoryScopePolicy(row.scope).rawSourceAccess : 'none';
    }

    if (effectiveRawPolicy === 'none') return false;
    if (effectiveRawPolicy === 'owner_only') {
      if (!row.user_id || row.user_id !== input.actorUserId) return false;
    } else if (effectiveRawPolicy === 'admin_only') {
      const isAuthor = Boolean(row.user_id && row.user_id === input.actorUserId);
      if (!isAuthor) {
        const pluginAdmin = scopeFilter.authorizedScope?.adminEnterpriseIds
          ? Boolean(row.enterprise_id && scopeFilter.authorizedScope.adminEnterpriseIds.includes(row.enterprise_id))
          : null;
        if (pluginAdmin === false) return false;
        if (pluginAdmin === null) {
          if (!row.enterprise_id) return false;
          const member = await db.queryOne<{ role: string }>(
            'SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2',
            [row.enterprise_id, input.actorUserId],
          );
          if (!member || (member.role !== 'owner' && member.role !== 'admin')) return false;
        }
      }
    }

    if (managed && plugin?.authorizeSharedMemoryMutation) {
      const decision = await plugin.authorizeSharedMemoryMutation(db, {
        userId: input.ownerUserId,
        actorUserId: input.actorUserId,
        action: 'read_sources',
        scope: row.scope,
        enterpriseId: row.enterprise_id ?? null,
        workspaceId: row.workspace_id ?? null,
        projectId,
        targetOwnerUserId: row.user_id ?? null,
        origin: row.origin ?? null,
      });
      if (!decision.allowed) return false;
    }
  }

  return true;
}

export async function verifySharedNamespaceMatchesAuthoritative(
  namespace: Pick<ContextNamespace, 'scope' | 'enterpriseId' | 'workspaceId'>,
  enrollment: SharedProjectEnrollmentRow | null,
): Promise<boolean> {
  if (!enrollment) return true;
  if (enrollment.status !== 'active') return false;
  if (namespace.scope !== enrollment.scope) return false;
  if ((namespace.enterpriseId ?? null) !== enrollment.enterprise_id) return false;
  if (enrollment.workspace_id && (namespace.workspaceId ?? null) !== enrollment.workspace_id) return false;
  return true;
}
