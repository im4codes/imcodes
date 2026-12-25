import type { Database } from '../db/client.js';
import type { EffectiveTeamMembership } from '../enterprise-contract.js';
import { getLoadedEnterpriseServerPlugin } from '../enterprise-host.js';
import {
  hasActivePersonalShareGrants,
  isSharedOrContributedServer,
} from '../security/server-share-boundary.js';
import { resolveEffectiveTeamMemberships } from '../security/effective-team-membership.js';
import { activeUserExistsSql } from '../security/user-status.js';
import { NODE_ROLE } from '../../../shared/remote-exec.js';
import { isUserStatusActive } from '../../../shared/user-status.js';
import {
  HOST_CLI_POLICY_CACHE_TTL_MS,
  scopeKeysForAdmissionCheck,
  withSubCacheLookup,
  type CachedHostCliPolicy,
} from './machine-admission-cache.js';

export type HostCliControlScopeMode = 'teams' | 'own_solo' | 'owner_and_teams';

export interface HostCliControlContext {
  serverId: string;
  ownerUserId: string;
  enabled: boolean;
  autoUnlockEnabled: boolean;
  serverStatus?: string | null;
  persistedRuntimeStatus?: string | null;
  configuredTeamIds: string[] | null;
  rawConfiguredTeamIds?: string[] | null;
  defaultTeamIds: string[];
  effectiveTeamIds: string[];
  effectiveTeamSet: Set<string>;
  directUserTeamIds: string[];
  memberships: EffectiveTeamMembership[];
  hostHasBoundGroups: boolean;
  hasAnyGroup: boolean;
}

export type HostCliControlPolicy =
  | { enabled: false }
  | {
      enabled: true;
      serverId: string;
      ownerUserId: string;
      mode: HostCliControlScopeMode;
      authorizedTeamIds: string[];
      defaultTeamIds: string[];
      configuredTeamIds: string[] | null;
      hasAnyGroup: boolean;
    };

export function normalizeCliControlTeamIds(ids: readonly unknown[] | null | undefined): string[] {
  if (!Array.isArray(ids)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function hasUsableDb(db: Database): boolean {
  return typeof (db as { queryOne?: unknown })?.queryOne === 'function'
    && typeof (db as { query?: unknown })?.query === 'function';
}

function normalizeRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === 'object' && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

/**
 * Resolve host CLI control configuration and group memberships for an owned,
 * active, non-revoked FULL daemon. Returns `null` when missing, controlled,
 * revoked, owned by someone else, or owned by an inactive account.
 */
export async function resolveHostCliControlContext(
  db: Database,
  input: { serverId: string; ownerUserId: string },
): Promise<HostCliControlContext | null> {
  if (!input.serverId || !input.ownerUserId || !hasUsableDb(db)) {
    return null;
  }
  const serverRow = await db.queryOne<{
    id: string;
    user_id: string;
    status?: string | null;
    node_role?: string | null;
    revoked_at?: number | null;
    cli_control_enabled?: boolean | null;
    cli_control_auto_unlock_enabled?: boolean | null;
    cli_control_team_ids?: string[] | null;
    cli_control_runtime_status?: string | null;
    owner_status?: string | null;
  }>(
    `SELECT s.id,
            s.user_id,
            s.status,
            s.node_role,
            s.revoked_at,
            COALESCE(s.cli_control_enabled, FALSE) AS cli_control_enabled,
            COALESCE(s.cli_control_auto_unlock_enabled, FALSE) AS cli_control_auto_unlock_enabled,
            s.cli_control_team_ids,
            COALESCE(
              s.cli_control_runtime_status,
              CASE WHEN COALESCE(s.cli_control_enabled, FALSE) THEN 'unconfirmed' ELSE 'disabled' END
            ) AS cli_control_runtime_status,
            u.status AS owner_status
       FROM servers s
       JOIN users u ON u.id = s.user_id
      WHERE s.id = $1
      LIMIT 1`,
    [input.serverId],
  );
  if (
    !serverRow
    || serverRow.id !== input.serverId
    || serverRow.user_id !== input.ownerUserId
    || serverRow.revoked_at != null
    || serverRow.node_role === NODE_ROLE.CONTROLLED
    || !isUserStatusActive(serverRow.owner_status)
  ) {
    return null;
  }

  const memberships = await resolveEffectiveTeamMemberships(db, input.ownerUserId);
  const effectiveTeamIds = memberships.map((m) => m.teamId);
  const effectiveTeamSet = new Set(effectiveTeamIds);
  const directUserTeamIds = memberships.filter((m) => m.direct).map((m) => m.teamId);

  const hostGroupRows = normalizeRows<{ team_id: string }>(await db.query<{ team_id: string }>(
    'SELECT team_id FROM machine_groups WHERE server_id = $1 ORDER BY team_id ASC',
    [input.serverId],
  ));
  const rawHostTeamIds = normalizeCliControlTeamIds(hostGroupRows.map((row) => row.team_id));
  const hostHasBoundGroups = rawHostTeamIds.length > 0;
  const hostGroupTeamIds = rawHostTeamIds.filter((teamId) => effectiveTeamSet.has(teamId));
  // Only fall back to user's direct teams when the host itself has NO bound groups.
  // If the host is bound to groups whose intersection with effective memberships is empty,
  // fail closed with [].
  const defaultTeamIds = hostHasBoundGroups ? hostGroupTeamIds : directUserTeamIds;
  const hasAnyGroup = effectiveTeamIds.length > 0 || hostHasBoundGroups;
  const rawConfiguredTeamIds = Array.isArray(serverRow.cli_control_team_ids)
    ? [...serverRow.cli_control_team_ids]
    : null;
  const configuredTeamIds = rawConfiguredTeamIds
    ? normalizeCliControlTeamIds(rawConfiguredTeamIds)
    : null;

  return {
    serverId: input.serverId,
    ownerUserId: input.ownerUserId,
    enabled: serverRow.cli_control_enabled === true,
    autoUnlockEnabled: serverRow.cli_control_enabled === true && serverRow.cli_control_auto_unlock_enabled === true,
    serverStatus: serverRow.status ?? null,
    persistedRuntimeStatus: serverRow.cli_control_runtime_status ?? null,
    configuredTeamIds,
    rawConfiguredTeamIds,
    defaultTeamIds,
    effectiveTeamIds,
    effectiveTeamSet,
    directUserTeamIds,
    memberships,
    hostHasBoundGroups,
    hasAnyGroup,
  };
}

/**
 * Compute default `teamIds` for a batch of owned servers in `GET /api/server`
 * without issuing per-server team membership queries.
 */
export async function computeDefaultCliControlTeamIdsForServers(
  db: Database,
  ownerUserId: string,
  ownedServerIds: readonly string[],
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  if (!ownerUserId || ownedServerIds.length === 0 || !hasUsableDb(db)) {
    return result;
  }
  const memberships = await resolveEffectiveTeamMemberships(db, ownerUserId);
  const effectiveTeamSet = new Set(memberships.map((m) => m.teamId));
  const directUserTeamIds = memberships.filter((m) => m.direct).map((m) => m.teamId);
  const groupRows = normalizeRows<{ server_id: string; team_id: string }>(
    await db.query<{ server_id: string; team_id: string }>(
      `SELECT server_id, team_id
         FROM machine_groups
        WHERE server_id = ANY($1::text[])
        ORDER BY team_id ASC`,
      [ownedServerIds],
    ),
  );
  const byServer = new Map<string, string[]>();
  const serversWithBoundGroups = new Set<string>();
  for (const row of groupRows) {
    if (!row?.server_id || !row?.team_id) continue;
    serversWithBoundGroups.add(row.server_id);
    if (!effectiveTeamSet.has(row.team_id)) continue;
    const list = byServer.get(row.server_id);
    if (list) {
      if (!list.includes(row.team_id)) list.push(row.team_id);
    } else {
      byServer.set(row.server_id, [row.team_id]);
    }
  }
  for (const serverId of ownedServerIds) {
    result.set(
      serverId,
      serversWithBoundGroups.has(serverId) ? (byServer.get(serverId) ?? []) : directUserTeamIds,
    );
  }
  return result;
}

function cloneEnabledHostCliControlPolicy(
  policy: Extract<HostCliControlPolicy, { enabled: true }>,
): Extract<HostCliControlPolicy, { enabled: true }> {
  return {
    ...policy,
    authorizedTeamIds: [...policy.authorizedTeamIds],
    defaultTeamIds: [...policy.defaultTeamIds],
    configuredTeamIds: policy.configuredTeamIds ? [...policy.configuredTeamIds] : null,
  };
}

/**
 * Resolve runtime host CLI control policy from authoritative PostgreSQL state.
 * Shared human participant turns (`authorityKind === 'participant'`) and invalid
 * turn authorities NEVER inherit host CLI control.
 */
export async function resolveHostCliControlPolicyFresh(
  db: Database,
  input: {
    sourceServerId?: string | null;
    sourceOwnerUserId?: string | null;
    authorityKind?: 'absent' | 'owner' | 'participant' | 'invalid';
    now?: number;
  },
): Promise<HostCliControlPolicy> {
  return resolveHostCliControlPolicyInternal(db, input, true);
}

export async function resolveHostCliControlPolicy(
  db: Database,
  input: {
    sourceServerId?: string | null;
    sourceOwnerUserId?: string | null;
    authorityKind?: 'absent' | 'owner' | 'participant' | 'invalid';
    now?: number;
  },
): Promise<HostCliControlPolicy> {
  // Default authoritative (cache-bypassing) so callers without an intent DB epoch barrier
  // never observe stale CLI policies across pods.
  return resolveHostCliControlPolicyInternal(db, input, true);
}

export async function resolveHostCliControlPolicyCached(
  db: Database,
  input: {
    sourceServerId?: string | null;
    sourceOwnerUserId?: string | null;
    authorityKind?: 'absent' | 'owner' | 'participant' | 'invalid';
    now?: number;
  },
): Promise<HostCliControlPolicy> {
  return resolveHostCliControlPolicyInternal(db, input, false);
}

/**
 * Version-verified Host CLI policy lookup strictly for barrier-protected admission cold loads.
 * Reuses a cached policy for `(sourceServerId, sourceOwnerUserId)` ONLY when its recorded
 * `dbEpoch` matches the caller's freshly read `expectedDbEpoch` (and never for `participant`/`invalid`).
 * Singleflight keys include `expectedDbEpoch` so concurrent loads across different epochs never coalesce.
 */
export async function resolveHostCliControlPolicyForAdmission(
  db: Database,
  input: {
    sourceServerId?: string | null;
    sourceOwnerUserId?: string | null;
    authorityKind?: 'absent' | 'owner' | 'participant' | 'invalid';
    now?: number;
  },
  expectedDbEpoch: number | null | undefined,
): Promise<HostCliControlPolicy> {
  if (typeof expectedDbEpoch !== 'number' || !Number.isFinite(expectedDbEpoch)) {
    return resolveHostCliControlPolicyInternal(db, input, true);
  }
  return resolveHostCliControlPolicyInternal(db, input, false, expectedDbEpoch);
}

async function resolveHostCliControlPolicyInternal(
  db: Database,
  input: {
    sourceServerId?: string | null;
    sourceOwnerUserId?: string | null;
    authorityKind?: 'absent' | 'owner' | 'participant' | 'invalid';
    now?: number;
  },
  bypassCache: boolean,
  expectedDbEpoch?: number | null,
): Promise<HostCliControlPolicy> {
  const sourceServerId = input.sourceServerId?.trim();
  const sourceOwnerUserId = input.sourceOwnerUserId?.trim();
  if (
    !sourceServerId
    || !sourceOwnerUserId
    || input.authorityKind === 'participant'
    || input.authorityKind === 'invalid'
  ) {
    return { enabled: false };
  }
  const now = input.now ?? Date.now();
  const pluginRef = getLoadedEnterpriseServerPlugin() ?? null;
  const loadPolicy = async (): Promise<HostCliControlPolicy> => {
    const ctx = await resolveHostCliControlContext(db, {
      serverId: sourceServerId,
      ownerUserId: sourceOwnerUserId,
    });
    if (!ctx || !ctx.enabled) {
      return { enabled: false };
    }

    const plugin = getLoadedEnterpriseServerPlugin();
    if (typeof plugin?.isEnterpriseUnrestrictedCliHost === 'function') {
      const unrestricted = await plugin.isEnterpriseUnrestrictedCliHost(db, {
        serverId: ctx.serverId,
        ownerUserId: ctx.ownerUserId,
        now,
      });
      if (unrestricted) {
        const hasPersonalExposure = typeof plugin.filterPersonalShareBoundaryTeamIds === 'function'
          ? await isSharedOrContributedServer(db, ctx.serverId, now)
          : await hasActivePersonalShareGrants(db, ctx.serverId, now);
        if (!hasPersonalExposure) {
          return {
            enabled: true,
            serverId: ctx.serverId,
            ownerUserId: ctx.ownerUserId,
            mode: 'owner_and_teams',
            authorizedTeamIds: ctx.effectiveTeamIds,
            defaultTeamIds: ctx.defaultTeamIds,
            configuredTeamIds: ctx.configuredTeamIds,
            hasAnyGroup: ctx.hasAnyGroup,
          };
        }
      }
    }

    if (ctx.configuredTeamIds !== null) {
      if (ctx.configuredTeamIds.length > 0) {
        const authorizedTeamIds = ctx.configuredTeamIds.filter((teamId) => ctx.effectiveTeamSet.has(teamId));
        return {
          enabled: true,
          serverId: ctx.serverId,
          ownerUserId: ctx.ownerUserId,
          mode: 'teams',
          authorizedTeamIds,
          defaultTeamIds: ctx.defaultTeamIds,
          configuredTeamIds: ctx.configuredTeamIds,
          hasAnyGroup: ctx.hasAnyGroup,
        };
      }
      if (ctx.hasAnyGroup) {
        return {
          enabled: true,
          serverId: ctx.serverId,
          ownerUserId: ctx.ownerUserId,
          mode: 'teams',
          authorizedTeamIds: [],
          defaultTeamIds: ctx.defaultTeamIds,
          configuredTeamIds: ctx.configuredTeamIds,
          hasAnyGroup: true,
        };
      }
      return {
        enabled: true,
        serverId: ctx.serverId,
        ownerUserId: ctx.ownerUserId,
        mode: 'own_solo',
        authorizedTeamIds: [],
        defaultTeamIds: [],
        configuredTeamIds: ctx.configuredTeamIds,
        hasAnyGroup: false,
      };
    }

    if (ctx.defaultTeamIds.length > 0) {
      return {
        enabled: true,
        serverId: ctx.serverId,
        ownerUserId: ctx.ownerUserId,
        mode: 'teams',
        authorizedTeamIds: ctx.defaultTeamIds,
        defaultTeamIds: ctx.defaultTeamIds,
        configuredTeamIds: null,
        hasAnyGroup: ctx.hasAnyGroup,
      };
    }
    if (ctx.hasAnyGroup) {
      return {
        enabled: true,
        serverId: ctx.serverId,
        ownerUserId: ctx.ownerUserId,
        mode: 'teams',
        authorizedTeamIds: [],
        defaultTeamIds: [],
        configuredTeamIds: null,
        hasAnyGroup: true,
      };
    }
    return {
      enabled: true,
      serverId: ctx.serverId,
      ownerUserId: ctx.ownerUserId,
      mode: 'own_solo',
      authorizedTeamIds: [],
      defaultTeamIds: [],
      configuredTeamIds: null,
      hasAnyGroup: false,
    };
  };

  const cacheKey = expectedDbEpoch !== undefined
    ? `${sourceServerId}\u0000${sourceOwnerUserId}\u0000${expectedDbEpoch ?? 'none'}`
    : `${sourceServerId}\u0000${sourceOwnerUserId}`;
  const { result, coalesced } = await withSubCacheLookup<CachedHostCliPolicy, HostCliControlPolicy>(
    db,
    'hostCliPolicy',
    cacheKey,
    now,
    { serverIds: [sourceServerId], userIds: [sourceOwnerUserId], serverIdsKnown: true, userIdsKnown: true, teamIdsKnown: false },
    loadPolicy,
    {
      bypass: bypassCache,
      ...(expectedDbEpoch !== undefined
        ? { knownDbEpoch: expectedDbEpoch }
        : { dbEpochScopeKeys: scopeKeysForAdmissionCheck({ sourceServerId, userId: sourceOwnerUserId }) }),
      isValidHit: (cached, cachedDbEpoch) => cached.pluginRef === pluginRef
        && (expectedDbEpoch === undefined || (cachedDbEpoch !== null && cachedDbEpoch === expectedDbEpoch)),
      toCache: (policy) => (policy.enabled
        ? {
            value: {
              policy: cloneEnabledHostCliControlPolicy(policy),
              pluginRef,
              ...(expectedDbEpoch !== undefined ? { dbEpoch: expectedDbEpoch } : {}),
            },
            expiresAt: now + HOST_CLI_POLICY_CACHE_TTL_MS,
            tags: {
              serverIds: [sourceServerId],
              userIds: [sourceOwnerUserId],
              userIdsKnown: true,
              teamIds: [...policy.authorizedTeamIds],
              teamIdsKnown: true,
              flushOnTeamChange: policy.mode === 'own_solo' || policy.authorizedTeamIds.length === 0,
            },
          }
        : null),
      fromCache: (cached) => cloneEnabledHostCliControlPolicy(cached.policy),
    },
  );
  return coalesced && result.enabled ? cloneEnabledHostCliControlPolicy(result) : result;
}

/**
 * Lightweight boolean check used by daemon-scoped non-machine routes
 * (daemon-scope, outbound, cloud-docs, server) to exempt non-participant
 * requests on CLI-control-authorized hosts from `shared_host_daemon_authority_required`.
 */
export async function isHostCliControlEnabled(
  db: Database,
  sourceServerId: string | null | undefined,
  sourceOwnerUserId: string | null | undefined,
  authorityKind?: 'absent' | 'owner' | 'participant' | 'invalid',
): Promise<boolean> {
  if (!sourceServerId || !sourceOwnerUserId || authorityKind === 'participant' || authorityKind === 'invalid') {
    return false;
  }
  if (!hasUsableDb(db)) return false;
  const row = await db.queryOne<{
    id?: string;
    user_id?: string;
    node_role?: string | null;
    revoked_at?: number | null;
    cli_control_enabled?: boolean | null;
    owner_status?: string | null;
  }>(
    `SELECT s.id,
            s.user_id,
            s.node_role,
            s.revoked_at,
            COALESCE(s.cli_control_enabled, FALSE) AS cli_control_enabled,
            u.status AS owner_status
       FROM servers s
       JOIN users u ON u.id = s.user_id
      WHERE s.id = $1
      LIMIT 1`,
    [sourceServerId],
  );
  return Boolean(
    row
    && row.id === sourceServerId
    && row.user_id === sourceOwnerUserId
    && row.revoked_at == null
    && row.node_role !== NODE_ROLE.CONTROLLED
    && isUserStatusActive(row.owner_status)
    && row.cli_control_enabled === true,
  );
}

/**
 * Authoritative DB check for whether MCP auto-unlock of controlled computers is
 * explicitly authorized for an active, non-revoked FULL host daemon.
 */
export async function isHostCliControlAutoUnlockEnabled(
  db: Database,
  serverId: string | null | undefined,
): Promise<boolean> {
  const normalizedServerId = serverId?.trim();
  if (!normalizedServerId || !hasUsableDb(db)) {
    return false;
  }
  const row = await db.queryOne<Record<string, unknown>>(
    `SELECT 1 AS authorized
       FROM servers
      WHERE id = $1
        AND revoked_at IS NULL
        AND COALESCE(node_role, 'full') <> 'controlled'
        AND COALESCE(cli_control_enabled, FALSE) = TRUE
        AND COALESCE(cli_control_auto_unlock_enabled, FALSE) = TRUE
      LIMIT 1`,
    [normalizedServerId],
  );
  return row != null;
}

/**
 * Determine whether `targetServerId` is within an active `HostCliControlPolicy`'s
 * strict controlled-node scope (when `targetServerId` is a controlled node).
 */
export async function isControlledTargetWithinHostCliControlPolicy(
  db: Database,
  policy: Extract<HostCliControlPolicy, { enabled: true }>,
  targetServerId: string,
): Promise<boolean> {
  if (!targetServerId || !hasUsableDb(db)) return false;
  if (policy.mode === 'teams' && policy.authorizedTeamIds.length === 0) return false;
  let scopeSql: string;
  let params: unknown[];
  if (policy.mode === 'owner_and_teams') {
    if (policy.authorizedTeamIds.length > 0) {
      scopeSql = `(s.user_id = $3 OR EXISTS (
        SELECT 1
          FROM machine_groups mg
         WHERE mg.server_id = s.id
           AND mg.team_id = ANY($4::text[])
      ))`;
      params = [targetServerId, NODE_ROLE.CONTROLLED, policy.ownerUserId, policy.authorizedTeamIds];
    } else {
      scopeSql = 's.user_id = $3';
      params = [targetServerId, NODE_ROLE.CONTROLLED, policy.ownerUserId];
    }
  } else {
    scopeSql = policy.mode === 'teams'
      ? `EXISTS (
           SELECT 1
             FROM machine_groups mg
            WHERE mg.server_id = s.id
              AND mg.team_id = ANY($3::text[])
         )`
      : 's.user_id = $3';
    params = [
      targetServerId,
      NODE_ROLE.CONTROLLED,
      policy.mode === 'teams' ? policy.authorizedTeamIds : policy.ownerUserId,
    ];
  }
  const row = await db.queryOne<{ allowed?: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM servers s
        WHERE s.id = $1
          AND s.node_role = $2
          AND s.revoked_at IS NULL
          AND ${activeUserExistsSql('s.user_id')}
          AND ${scopeSql}
     ) AS allowed`,
    params,
  );
  return Boolean(row?.allowed);
}
