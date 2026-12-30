import type { Database } from '../db/client.js';
import { activeUserExistsSql } from '../security/user-status.js';
import {
  getServerPrivateDeviceBlock,
  resolveNonSoloSourceMachineGroupTeamIds,
  sharesCommonMachineGroupWithSourceSql,
  sharesCommonMachineGroupWithTeamIdsSql,
} from '../security/server-share-boundary.js';
import {
  isEffectiveTeamMembershipPluginActive,
  resolveEffectiveTeamIds,
} from '../security/effective-team-membership.js';
import {
  MACHINE_PRESENCE_STALENESS_MS,
  MACHINE_PRESENCE_STATUS,
  NODE_ROLE,
  type MachineAccessRole,
} from '../../../shared/remote-exec.js';
import type { ControlledNodeCapability } from '../../../shared/controlled-node-capabilities.js';
import type { MachineAccessSource } from '../../../shared/machine-access-policy.js';
import type { HostCliControlPolicy } from './host-cli-control.js';
import {
  MACHINE_ADMISSION_DB_GLOBAL_SCOPE,
  TARGET_RESOLUTION_CACHE_TTL_MS,
  withSubCacheLookup,
} from './machine-admission-cache.js';

export interface ControlledMachineAccessRow {
  id: string;
  node_id: string | null;
  user_id: string;
  ref_name: string | null;
  display_name: string | null;
  remark?: string | null;
  status: string | null;
  last_heartbeat_at: number | null;
  created_at: number;
  last_online_at: number | null;
  last_offline_at: number | null;
  exec_enabled: boolean;
  os: string | null;
  arch: string | null;
  abi_profile: unknown;
  daemon_version: string | null;
  auto_unlock_configured: boolean;
  revoked_at: number | null;
  access_role: MachineAccessRole;
  access_expires_at: number | null;
  /** Where the access comes from; group membership is the product's default execute grant. */
  access_source: MachineAccessSource | null;
  /** The explicit per-device share row's execute grant; false for the owner row, a group member and every pre-grant share. */
  exec_granted: boolean;
  /** Browser label-management hint only; mutations still re-resolve live authority. */
  can_rename?: boolean;
  controlled_capabilities: ControlledNodeCapability[] | null;
  external_mcp_catalog?: unknown;
  external_mcp_catalog_owner?: string | null;
  controlled_upgrade_status: string | null;
  controlled_upgrade_target_version: string | null;
  controlled_upgrade_reason: string | null;
  controlled_worker_refresh_attempt_id: string | null;
  controlled_worker_refresh_phase: string | null;
  controlled_worker_refresh_installed_version: string | null;
  controlled_worker_refresh_target_version: string | null;
  controlled_worker_refresh_artifact_sha256: string | null;
  controlled_worker_refresh_reason: string | null;
  controlled_worker_refresh_recorded_at: number | null;
  /** `controlled` for a controlled node; `full`/NULL for a normal daemon. */
  node_role: string | null;
  /** The daemon this node was enrolled from, when it shares that machine. */
  host_server_id: string | null;
  /** Canonical physical-host identity for remote-desktop presentation/management. */
  remote_desktop_host_id: string | null;
  /** Every group this machine is in, as parallel id/name arrays. */
  team_ids: string[] | null;
  team_names: string[] | null;
}

export type ControlledMachineOperatorAccessRow = ControlledMachineAccessRow & {
  access_role: Extract<MachineAccessRole, 'owner' | 'participant'>;
};

/**
 * Resolve the canonical server id accepted by machine control routes.
 * MCP callers normally resolve a canonical node id before dispatch, but older
 * clients and direct integrations can still send that id to the HTTP relay.
 * Treating it as an opaque server id makes an otherwise authorized target look
 * absent and produces the misleading `target_forbidden`. Only controlled-node
 * node ids are aliases; full-daemon ids retain their existing semantics.
 */
async function loadMachineTargetServerId(
  db: Database,
  value: string,
): Promise<string | null> {
  const rows = await db.query<{
    id: string;
    node_id: string | null;
    node_role: string | null;
    revoked_at: number | null;
  }>(
    `SELECT id, node_id, node_role, revoked_at
       FROM servers
      WHERE id = $1 OR (node_role = 'controlled' AND node_id = $1)
      ORDER BY CASE WHEN id = $1 THEN 0 ELSE 1 END, id`,
    [value],
  );
  const exact = rows.find((row) => row.id === value);
  // A revoked exact id is never allowed to fall through to a different row
  // that happens to reuse the same value as a canonical node id.
  if (exact?.revoked_at != null) return null;
  const canonical = rows.filter((row) => row.node_role === NODE_ROLE.CONTROLLED
    && row.node_id === value && row.revoked_at == null);
  if (exact) {
    // An active exact id and a distinct canonical alias are ambiguous. Never
    // let a stale/colliding identity select the wrong daemon or controlled node.
    if (canonical.some((row) => row.id !== exact.id)) return null;
    return exact.id;
  }
  return canonical.length === 1 ? canonical[0]!.id : null;
}

export async function resolveMachineTargetServerIdFresh(
  db: Database,
  reference: string,
): Promise<string | null> {
  const value = reference.trim();
  if (!value) return null;
  return loadMachineTargetServerId(db, value);
}

export async function resolveMachineTargetServerId(
  db: Database,
  reference: string,
): Promise<string | null> {
  const value = reference.trim();
  if (!value) return null;
  const now = Date.now();
  const { result } = await withSubCacheLookup<string, string | null>(
    db,
    'targetResolution',
    value,
    now,
    // Unknown alias resolution may map numeric nodeId -> canonical serverId; mark serverIdsKnown: false
    // so revoking the internal serverId while this lookup is in flight invalidates and discards it.
    { serverIds: [value], serverIdsKnown: false, userIdsKnown: true, teamIdsKnown: true },
    () => loadMachineTargetServerId(db, value),
    {
      dbEpochScopeKeys: [MACHINE_ADMISSION_DB_GLOBAL_SCOPE, `server:${value}`],
      toCache: (resolved) => (resolved
        ? {
            value: resolved,
            expiresAt: now + TARGET_RESOLUTION_CACHE_TTL_MS,
            tags: {
              serverIds: resolved !== value ? [resolved, value] : [resolved],
              serverIdsKnown: true,
              userIdsKnown: true,
              teamIdsKnown: true,
            },
          }
        : null),
      fromCache: (cached) => cached,
    },
  );
  return result;
}

/**
 * Is this caller a member of any group this machine is in?
 *
 * EXISTS rather than a join: a machine can be in several groups, and joining
 * would return it once per matching membership -- a list that repeats a machine
 * is not a machine list, and the GROUP BY needed to undo that is one more place
 * to get wrong.
 */
export function machineGroupMembershipSql(actor: string, managementOnly = false): string {
  // Compile-time SQL expressions only; callers never interpolate request input.
  return `EXISTS (
           SELECT 1 FROM machine_groups mg
             JOIN team_members tm ON tm.team_id = mg.team_id
            WHERE mg.server_id = s.id
              AND tm.user_id = ${actor}
              ${managementOnly ? "AND tm.role IN ('owner', 'admin')" : ''}
         )`;
}

export const IS_MEMBER_OF_A_MACHINE_GROUP = machineGroupMembershipSql('$1');

const CAN_MANAGE_A_MACHINE_GROUP = machineGroupMembershipSql('$2', true);

/**
 * Both the person asking (`$1`) and the machine's owner must be active accounts (security/user-status.ts). A disabled user operates
 * nothing, and a machine whose owner is disabled is out of service for everyone it was shared with.
 */
const ACTIVE_ACCOUNTS_ACCESS_PREDICATE = `${activeUserExistsSql('$1')} AND ${activeUserExistsSql('s.user_id')}`;

function buildControlledMachineAccessSelect(options?: {
  allTeamIdsParam?: string;
  managementTeamIdsParam?: string;
}): string {
  const memberPredicate = options?.allTeamIdsParam
    ? `EXISTS (
         SELECT 1 FROM machine_groups mg
          WHERE mg.server_id = s.id
            AND mg.team_id = ANY(${options.allTeamIdsParam}::text[])
       )`
    : IS_MEMBER_OF_A_MACHINE_GROUP;
  const managePredicate = options?.managementTeamIdsParam
    ? `EXISTS (
         SELECT 1 FROM machine_groups mg
          WHERE mg.server_id = s.id
            AND mg.team_id = ANY(${options.managementTeamIdsParam}::text[])
       )`
    : machineGroupMembershipSql('$1', true);
  return `
  SELECT s.id, s.user_id, s.node_id, s.ref_name, s.display_name, s.remark, s.status, s.node_role, s.host_server_id,
         s.last_heartbeat_at, s.created_at, s.last_online_at, s.last_offline_at, s.exec_enabled, s.os, s.arch, s.abi_profile, s.daemon_version, s.revoked_at,
         s.auto_unlock_configured, s.controlled_capabilities,
         s.external_mcp_catalog, s.external_mcp_catalog_owner,
         s.controlled_upgrade_status, s.controlled_upgrade_target_version, s.controlled_upgrade_reason,
         s.controlled_worker_refresh_attempt_id, s.controlled_worker_refresh_phase,
         s.controlled_worker_refresh_installed_version, s.controlled_worker_refresh_target_version,
         s.controlled_worker_refresh_artifact_sha256, s.controlled_worker_refresh_reason,
         s.controlled_worker_refresh_recorded_at,
         rdhe.host_id AS remote_desktop_host_id,
         (
           SELECT COALESCE(array_agg(g.team_id ORDER BY gt.name), '{}')
             FROM machine_groups g JOIN teams gt ON gt.id = g.team_id
            WHERE g.server_id = s.id
         ) AS team_ids,
         (
           SELECT COALESCE(array_agg(gt.name ORDER BY gt.name), '{}')
             FROM machine_groups g JOIN teams gt ON gt.id = g.team_id
            WHERE g.server_id = s.id
         ) AS team_names,
         CASE WHEN s.user_id = $1 THEN 'owner' ELSE effective_access.role END AS access_role,
         CASE WHEN s.user_id = $1 THEN 'owner' ELSE effective_access.access_source END AS access_source,
         -- Resolve all live sources first, then choose the highest effective
         -- role. A lower direct row must not mask a participant inherited from
         -- a team; a direct execute grant wins ties for provenance.
         CASE WHEN s.user_id = $1 THEN FALSE ELSE COALESCE(effective_access.exec_granted, FALSE) END AS exec_granted,
         CASE WHEN s.user_id = $1 THEN TRUE
           WHEN (effective_access.role IS NULL OR effective_access.role = 'participant') AND ${managePredicate} THEN TRUE
           ELSE FALSE END AS can_rename,
         effective_access.expires_at AS access_expires_at
    FROM servers s
    LEFT JOIN remote_desktop_host_endpoints rdhe
      ON rdhe.server_id = s.id
    LEFT JOIN LATERAL (
      SELECT candidate.role, candidate.access_source, candidate.exec_granted,
             candidate.expires_at
        FROM (
          SELECT sh.role, 'share'::text AS access_source,
                 COALESCE(sh.exec_granted, FALSE) AS exec_granted,
                 sh.expires_at,
                 CASE sh.role WHEN 'participant' THEN 2 ELSE 1 END AS role_rank,
                 CASE WHEN sh.role = 'participant' AND sh.exec_granted THEN 1 ELSE 0 END AS execute_rank,
                 1 AS source_rank
            FROM server_shares sh
           WHERE s.user_id <> $1
             AND sh.server_id = s.id
             AND sh.target_user_id = $1
             AND sh.revoked_at IS NULL
             AND (sh.expires_at IS NULL OR sh.expires_at > $2)
          UNION ALL
          SELECT 'participant', 'group'::text, FALSE, NULL,
                 2, 1, 0
           WHERE s.user_id <> $1 AND ${memberPredicate}
        ) candidate
       ORDER BY candidate.role_rank DESC, candidate.execute_rank DESC, candidate.source_rank DESC
       LIMIT 1
    ) effective_access ON TRUE
`;
}

const CONTROLLED_MACHINE_ACCESS_SELECT = buildControlledMachineAccessSelect();

/**
 * Resolve current DB-authoritative access to one controlled node.
 *
 * A grant is deliberately read at action admission rather than cached: expiry,
 * revocation, downgrade, target revocation and role replacement all take effect
 * on the next request. The controlled node's own credential is never involved.
 */
export async function resolveControlledMachineAccess(
  db: Database,
  userId: string,
  serverId: string,
  now: number,
): Promise<ControlledMachineAccessRow | null> {
  if (isEffectiveTeamMembershipPluginActive()) {
    const { allTeamIds, managementTeamIds } = await resolveEffectiveTeamIds(db, userId);
    const select = buildControlledMachineAccessSelect({
      allTeamIdsParam: '$5',
      managementTeamIdsParam: '$6',
    });
    return db.queryOne<ControlledMachineAccessRow>(
      `${select}
        WHERE s.id = $3
          AND s.node_role = $4
          AND s.revoked_at IS NULL
          AND ${ACTIVE_ACCOUNTS_ACCESS_PREDICATE}
          AND (s.user_id = $1 OR effective_access.role IS NOT NULL)
        LIMIT 1`,
      [userId, now, serverId, NODE_ROLE.CONTROLLED, allTeamIds, managementTeamIds],
    );
  }
  return db.queryOne<ControlledMachineAccessRow>(
    `${CONTROLLED_MACHINE_ACCESS_SELECT}
      WHERE s.id = $3
        AND s.node_role = $4
        AND s.revoked_at IS NULL
        AND ${ACTIVE_ACCOUNTS_ACCESS_PREDICATE}
        AND (s.user_id = $1 OR effective_access.role IS NOT NULL)
      LIMIT 1`,
    [userId, now, serverId, NODE_ROLE.CONTROLLED],
  );
}

/**
 * The single operational authority boundary for a controlled device.
 *
 * Every device capability must enter through this helper rather than spelling
 * an owner-only predicate in its own route. Group membership and the share row are read on every
 * action, so revocation, expiry, and a Participant -> Viewer downgrade take
 * effect without copying an owner credential into the participant's daemon.
 * Sharing-management routes deliberately do not use this helper: they remain
 * owner-only.
 */
export async function resolveControlledMachineOperatorAccess(
  db: Database,
  userId: string,
  serverId: string,
  now: number,
): Promise<ControlledMachineOperatorAccessRow | null> {
  const access = await resolveControlledMachineAccess(db, userId, serverId, now);
  return access && canOperateControlledMachine(access.access_role)
    ? access as ControlledMachineOperatorAccessRow
    : null;
}

/** Live owner/Participant read coverage, batched once per packet; direct Viewer overrides group, and no read grants execution. */
export async function resolveControlledMachineReadActors(
  db: Database, serverId: string, actors: string[], now: number,
): Promise<Set<string>> {
  if (!actors.length) return new Set();
  const rows = await db.query<{ actor_id: string }>(
    `SELECT DISTINCT actor.id AS actor_id
       FROM servers s
       JOIN users actor ON actor.id = ANY($2::text[])
       LEFT JOIN server_shares sh ON sh.server_id = s.id AND sh.target_user_id = actor.id
        AND sh.revoked_at IS NULL
        AND (sh.expires_at IS NULL OR sh.expires_at > $3)
      WHERE s.id = $1 AND s.node_role = $4 AND s.revoked_at IS NULL
        AND ${activeUserExistsSql('s.user_id')} AND ${activeUserExistsSql('actor.id')}
        AND (s.user_id = actor.id OR sh.role = 'participant'
          OR ${machineGroupMembershipSql('actor.id')})`,
    [serverId, actors, now, NODE_ROLE.CONTROLLED],
  );
  const permitted = new Set(rows.map((row) => row.actor_id));
  if (isEffectiveTeamMembershipPluginActive() && permitted.size < actors.length) {
    const missingActors = [...new Set(actors)].filter((actorId) => actorId && !permitted.has(actorId));
    if (missingActors.length > 0) {
      const serverGroupRows = await db.query<{ team_id: string }>(
        `SELECT mg.team_id
           FROM servers s
           JOIN machine_groups mg ON mg.server_id = s.id
          WHERE s.id = $1
            AND s.node_role = $2
            AND s.revoked_at IS NULL
            AND ${activeUserExistsSql('s.user_id')}`,
        [serverId, NODE_ROLE.CONTROLLED],
      );
      const serverTeamSet = new Set(serverGroupRows.map((row) => row.team_id));
      if (serverTeamSet.size > 0) {
        const activeMissingRows = await db.query<{ actor_id: string }>(
          `SELECT actor.id AS actor_id
             FROM users actor
            WHERE actor.id = ANY($1::text[])
              AND ${activeUserExistsSql('actor.id')}`,
          [missingActors],
        );
        for (const activeRow of activeMissingRows) {
          const { allTeamIds } = await resolveEffectiveTeamIds(db, activeRow.actor_id);
          if (allTeamIds.some((teamId) => serverTeamSet.has(teamId))) {
            permitted.add(activeRow.actor_id);
          }
        }
      }
    }
  }
  return permitted;
}

/**
 * Management authority: who may change the device itself (not use it).
 *
 *   `owner` (default)  the device OWNER only. Everything that changes the device's security or availability -- revoke the node's
 *                      credential, switch SYSTEM exec on or off, force a node upgrade, install the remote-desktop worker, store the
 *                      sign-in (auto-unlock) secret, ask for screen-recording permission, read the exec audit, grant execute -- is
 *                      the owner's alone. A share participant (who may operate, and execute with the owner's grant) and a group member
 *                      or group admin (metadata management only) can NOT: they could otherwise re-enable exec the owner switched off, revoke the
 *                      credential and take the node offline, or push an upgrade.
 *   `rename`           the owner and a group owner/admin, for the display name only (a label, not a capability).
 *
 * There is deliberately no branch for an explicit share participant: "can operate" never meant "can manage".
 */
export type ControlledMachineManagementScope = 'owner' | 'rename';

export async function resolveControlledMachineManagementAccess(
  db: Database,
  userId: string,
  serverId: string,
  now: number,
  scope: ControlledMachineManagementScope = 'owner',
): Promise<ControlledMachineOperatorAccessRow | null> {
  const resolved = await resolveControlledMachineAccess(db, userId, serverId, now);
  const access = resolved && canOperateControlledMachine(resolved.access_role) ? resolved as ControlledMachineOperatorAccessRow : null;
  if (!access) return null;
  if (access.access_role === 'owner' && access.access_source === 'owner') return access;
  if (scope !== 'rename') return null;
  if (isEffectiveTeamMembershipPluginActive()) {
    const { managementTeamIds } = await resolveEffectiveTeamIds(db, userId);
    if (managementTeamIds.length === 0) return null;
    const manager = await db.queryOne<{ present: number }>(
      `SELECT 1 AS present
         FROM servers s
         JOIN machine_groups mg ON mg.server_id = s.id
        WHERE s.id = $1
          AND mg.team_id = ANY($2::text[])
        LIMIT 1`,
      [serverId, managementTeamIds],
    );
    return manager ? access : null;
  }
  const manager = await db.queryOne<{ present: number }>(
    `SELECT 1 AS present FROM servers s
      WHERE s.id = $1
        AND ${CAN_MANAGE_A_MACHINE_GROUP}
      LIMIT 1`,
    [serverId, userId],
  );
  return manager ? access : null;
}

/**
 * Resolve current DB-authoritative access to a remote-desktop host, which may
 * be a controlled node OR a normal (FULL) daemon: on Windows a daemon serves
 * remote control with the same native worker. Node role is returned rather than
 * filtered so admission can apply the checks that belong to each role — the
 * grant read itself (ownership, share, expiry, revocation) is identical.
 */
export async function resolveRemoteDesktopHostAccess(
  db: Database,
  userId: string,
  serverId: string,
  now: number,
): Promise<ControlledMachineAccessRow | null> {
  if (isEffectiveTeamMembershipPluginActive()) {
    const { allTeamIds, managementTeamIds } = await resolveEffectiveTeamIds(db, userId);
    const select = buildControlledMachineAccessSelect({
      allTeamIdsParam: '$4',
      managementTeamIdsParam: '$5',
    });
    return db.queryOne<ControlledMachineAccessRow>(
      `${select}
        WHERE s.id = $3
          AND s.revoked_at IS NULL
          AND ${ACTIVE_ACCOUNTS_ACCESS_PREDICATE}
          AND (s.user_id = $1 OR effective_access.role IS NOT NULL)
        LIMIT 1`,
      [userId, now, serverId, allTeamIds, managementTeamIds],
    );
  }
  return db.queryOne<ControlledMachineAccessRow>(
    `${CONTROLLED_MACHINE_ACCESS_SELECT}
      WHERE s.id = $3
        AND s.revoked_at IS NULL
        AND ${ACTIVE_ACCOUNTS_ACCESS_PREDICATE}
        AND (s.user_id = $1 OR effective_access.role IS NOT NULL)
      LIMIT 1`,
    [userId, now, serverId],
  );
}

/** Owner/active-Participant authority for the remote-control capability. */
export async function resolveRemoteDesktopHostOperatorAccess(
  db: Database,
  userId: string,
  serverId: string,
  now: number,
): Promise<ControlledMachineOperatorAccessRow | null> {
  const access = await resolveRemoteDesktopHostAccess(db, userId, serverId, now);
  return access && canOperateControlledMachine(access.access_role)
    ? access as ControlledMachineOperatorAccessRow
    : null;
}

/**
 * Match `resolveEffectivePresenceState`'s DB online predicate so truncated
 * lists always keep fresh online machines before stale or offline ones.
 * When a `PresenceRouteStore` is active (`includeLeaseCandidates`), rank
 * DB-`online` rows with stale/missing heartbeats in a middle tier so they are
 * not dropped before lease evaluation can promote them ahead of offline rows.
 */
function effectiveOnlineOrderBySql(
  nowParam: string,
  stalenessParam: string,
  includeLeaseCandidates = false,
): string {
  const freshOnline = `s.status = '${MACHINE_PRESENCE_STATUS.ONLINE}' AND s.last_heartbeat_at IS NOT NULL AND (${nowParam}::bigint - s.last_heartbeat_at) < ${stalenessParam}::bigint`;
  if (includeLeaseCandidates) {
    return `CASE WHEN ${freshOnline} THEN 0 WHEN s.status = '${MACHINE_PRESENCE_STATUS.ONLINE}' THEN 1 ELSE 2 END`;
  }
  return `CASE WHEN ${freshOnline} THEN 0 ELSE 1 END`;
}

/** One bounded, deduplicated query for own, direct-share and live-group controlled-node discovery. */
export async function listAccessibleControlledMachines(
  db: Database,
  userId: string,
  now: number,
  limit: number,
  operableOnly = false,
  options?: {
    excludePrivateOnSourceServerId?: string;
    includeLeaseCandidates?: boolean;
    statusOnlineOnly?: boolean;
    afterServerId?: string;
  },
): Promise<ControlledMachineAccessRow[]> {
  const includeLeaseCandidates = options?.includeLeaseCandidates === true;
  const statusOnlineOnly = options?.statusOnlineOnly === true;
  const afterServerId = options?.afterServerId;
  const sourceId = options?.excludePrivateOnSourceServerId?.trim();
  const excludePrivateSourceId = sourceId
    && await getServerPrivateDeviceBlock(db, sourceId, userId)
    ? sourceId
    : null;
  const useEffectiveTeams = isEffectiveTeamMembershipPluginActive();
  const effectiveIds = useEffectiveTeams ? await resolveEffectiveTeamIds(db, userId) : null;
  const nonSoloSourceTeamIds = excludePrivateSourceId
    ? await resolveNonSoloSourceMachineGroupTeamIds(db, excludePrivateSourceId, userId)
    : null;
  if (effectiveIds || nonSoloSourceTeamIds !== null) {
    const params: unknown[] = [userId, now, NODE_ROLE.CONTROLLED, limit, operableOnly, excludePrivateSourceId];
    let allTeamIdsParam: string | undefined;
    let managementTeamIdsParam: string | undefined;
    if (effectiveIds) {
      allTeamIdsParam = `$${params.push(effectiveIds.allTeamIds)}`;
      managementTeamIdsParam = `$${params.push(effectiveIds.managementTeamIds)}`;
    }
    const commonGroupPredicate = nonSoloSourceTeamIds !== null
      ? sharesCommonMachineGroupWithTeamIdsSql('s.id', `$${params.push(nonSoloSourceTeamIds)}`)
      : sharesCommonMachineGroupWithSourceSql('s.id', '$6::text', '$1');
    const statusOnlineClause = statusOnlineOnly
      ? `\n          AND s.status = '${MACHINE_PRESENCE_STATUS.ONLINE}'`
      : '';
    const afterIdClause = afterServerId !== undefined
      ? `\n          AND s.id > $${params.push(afterServerId)}::text`
      : '';
    const orderByClause = statusOnlineOnly
      ? 's.id'
      : `${effectiveOnlineOrderBySql('$2', `$${params.push(MACHINE_PRESENCE_STALENESS_MS)}`, includeLeaseCandidates)}, s.display_name NULLS LAST, s.id`;
    const select = buildControlledMachineAccessSelect({
      allTeamIdsParam,
      managementTeamIdsParam,
    });
    return db.query<ControlledMachineAccessRow>(
      `${select}
        WHERE s.node_role = $3
          AND s.revoked_at IS NULL
          AND ${ACTIVE_ACCOUNTS_ACCESS_PREDICATE}
          AND (s.user_id = $1 OR effective_access.role IS NOT NULL)
          AND (NOT $5::boolean OR s.user_id = $1 OR effective_access.role = 'participant')
          AND (
            $6::text IS NULL
            OR s.user_id <> $1
            OR s.id = $6::text
            OR ${commonGroupPredicate}
          )${statusOnlineClause}${afterIdClause}
        ORDER BY ${orderByClause}
        LIMIT $4`,
      params,
    );
  }
  const params: unknown[] = [userId, now, NODE_ROLE.CONTROLLED, limit, operableOnly, excludePrivateSourceId];
  const statusOnlineClause = statusOnlineOnly
    ? `\n        AND s.status = '${MACHINE_PRESENCE_STATUS.ONLINE}'`
    : '';
  const afterIdClause = afterServerId !== undefined
    ? `\n        AND s.id > $${params.push(afterServerId)}::text`
    : '';
  const orderByClause = statusOnlineOnly
    ? 's.id'
    : `${effectiveOnlineOrderBySql('$2', `$${params.push(MACHINE_PRESENCE_STALENESS_MS)}`, includeLeaseCandidates)}, s.display_name NULLS LAST, s.id`;
  return db.query<ControlledMachineAccessRow>(
    `${CONTROLLED_MACHINE_ACCESS_SELECT}
      WHERE s.node_role = $3
        AND s.revoked_at IS NULL
        AND ${ACTIVE_ACCOUNTS_ACCESS_PREDICATE}
        AND (s.user_id = $1 OR effective_access.role IS NOT NULL)
        AND (NOT $5::boolean OR s.user_id = $1 OR effective_access.role = 'participant')
        AND (
          $6::text IS NULL
          OR s.user_id <> $1
          OR s.id = $6::text
          OR ${sharesCommonMachineGroupWithSourceSql('s.id', '$6::text', '$1')}
        )${statusOnlineClause}${afterIdClause}
      ORDER BY ${orderByClause}
      LIMIT $4`,
    params,
  );
}

/**
 * Live Desk authority for MANAGEMENT of a controlled node, as a SQL predicate.
 *
 * R5 audit P0: Desk membership was enforced only in the admission resolver, so
 * reads were fenced while every owner-management mutation still authorized on
 * `servers.user_id` alone. An owner removed from the Desk could therefore no
 * longer SEE the machine yet could still rename it, revoke it, toggle SYSTEM
 * exec, set the Windows auto-unlock secret, install the remote-desktop worker,
 * and grant/revoke other people's access. Hiding a machine from someone who can
 * still hand out control of it is the worst of both worlds.
 *
 * Returned as a predicate rather than a pre-flight check so it is evaluated
 * inside the same statement as the mutation: a separate SELECT would leave a
 * window where membership is dropped between the check and the write.
 *
 * `table` is the table or alias the predicate is applied to, and `userParam`
 * the placeholder holding the actor. Both are compile-time literals at every
 * call site; neither carries user input.
 *
 * The only exception is the legacy bootstrap: a machine with no Desk
 * (`team_id IS NULL`) is still managed by its owner alone, because otherwise
 * the explicit bind step could never be reached.
 */
export function controlledDeskManagementFence(table: string, userParam: string): string {
  return `(${table}.team_id IS NULL OR EXISTS (
    SELECT 1 FROM team_members tm
     WHERE tm.team_id = ${table}.team_id AND tm.user_id = ${userParam}
  ))`;
}

/**
 * Runtime form of the same rule, for callers that must decide before running a
 * statement (share management). Returns false for an unknown or revoked node.
 */
export async function holdsControlledDeskAuthority(
  db: Database,
  serverId: string,
  userId: string,
): Promise<boolean> {
  const row = await db.queryOne<{ present: number }>(
    `SELECT 1 AS present FROM servers s
      WHERE s.id = $1 AND s.revoked_at IS NULL
        AND ${controlledDeskManagementFence('s', '$2')}`,
    [serverId, userId],
  );
  return Boolean(row);
}

export function canOperateControlledMachine(
  accessRole: MachineAccessRole,
): accessRole is Extract<MachineAccessRole, 'owner' | 'participant'> {
  return accessRole === 'owner' || accessRole === 'participant';
}

function asOwnerEquivalentRow(row: ControlledMachineAccessRow): ControlledMachineOperatorAccessRow {
  return {
    ...row,
    access_role: 'owner',
    access_source: 'owner',
    exec_granted: false,
  };
}

const HOST_CLI_CONTROLLED_MACHINE_SELECT = `
  SELECT s.id, s.user_id, s.node_id, s.ref_name, s.display_name, s.remark, s.status, s.node_role, s.host_server_id,
         s.last_heartbeat_at, s.created_at, s.last_online_at, s.last_offline_at, s.exec_enabled, s.os, s.arch, s.abi_profile, s.daemon_version, s.revoked_at,
         s.auto_unlock_configured, s.controlled_capabilities,
         s.external_mcp_catalog, s.external_mcp_catalog_owner,
         s.controlled_upgrade_status, s.controlled_upgrade_target_version, s.controlled_upgrade_reason,
         s.controlled_worker_refresh_attempt_id, s.controlled_worker_refresh_phase,
         s.controlled_worker_refresh_installed_version, s.controlled_worker_refresh_target_version,
         s.controlled_worker_refresh_artifact_sha256, s.controlled_worker_refresh_reason,
         s.controlled_worker_refresh_recorded_at,
         rdhe.host_id AS remote_desktop_host_id,
         (
           SELECT COALESCE(array_agg(g.team_id ORDER BY gt.name), '{}')
             FROM machine_groups g JOIN teams gt ON gt.id = g.team_id
            WHERE g.server_id = s.id
         ) AS team_ids,
         (
           SELECT COALESCE(array_agg(gt.name ORDER BY gt.name), '{}')
             FROM machine_groups g JOIN teams gt ON gt.id = g.team_id
            WHERE g.server_id = s.id
         ) AS team_names,
         'owner'::text AS access_role,
         'owner'::text AS access_source,
         FALSE AS exec_granted,
         TRUE AS can_rename,
         NULL::bigint AS access_expires_at
    FROM servers s
    LEFT JOIN remote_desktop_host_endpoints rdhe
      ON rdhe.server_id = s.id
`;

export function hostCliScopePredicate(
  policy: Extract<HostCliControlPolicy, { enabled: true }>,
  teamIdsParam: string,
  ownerUserParam = '$1',
): string {
  if (policy.mode === 'owner_and_teams') {
    if (policy.authorizedTeamIds.length === 0) {
      return `s.user_id = ${ownerUserParam}`;
    }
    return `(
      s.user_id = ${ownerUserParam}
      OR EXISTS (
        SELECT 1 FROM machine_groups mg
         WHERE mg.server_id = s.id
           AND mg.team_id = ANY(${teamIdsParam}::text[])
      )
    )`;
  }
  return policy.mode === 'teams'
    ? `EXISTS (
         SELECT 1 FROM machine_groups mg
          WHERE mg.server_id = s.id
            AND mg.team_id = ANY(${teamIdsParam}::text[])
       )`
    : `s.user_id = ${ownerUserParam}`;
}

/**
 * Resolve one controlled machine under an active host CLI control policy.
 * Enforces the policy's strict team scope (or owner-only solo fallback),
 * `revoked_at IS NULL`, active source/target accounts, and leaves `exec_enabled`
 * for `evaluateMachineAction`.
 */
export async function resolveHostCliControlledMachineOperatorAccess(
  db: Database,
  policy: Extract<HostCliControlPolicy, { enabled: true }>,
  targetServerId: string,
): Promise<ControlledMachineOperatorAccessRow | null> {
  if (!targetServerId) return null;
  if (policy.mode === 'teams' && policy.authorizedTeamIds.length === 0) return null;
  const usesTeams = policy.mode === 'teams' || (policy.mode === 'owner_and_teams' && policy.authorizedTeamIds.length > 0);
  const params: unknown[] = usesTeams
    ? [policy.ownerUserId, targetServerId, NODE_ROLE.CONTROLLED, policy.authorizedTeamIds]
    : [policy.ownerUserId, targetServerId, NODE_ROLE.CONTROLLED];
  const row = await db.queryOne<ControlledMachineAccessRow>(
    `${HOST_CLI_CONTROLLED_MACHINE_SELECT}
      WHERE s.id = $2
        AND s.node_role = $3
        AND s.revoked_at IS NULL
        AND ${ACTIVE_ACCOUNTS_ACCESS_PREDICATE}
        AND ${hostCliScopePredicate(policy, '$4')}
      LIMIT 1`,
    params,
  );
  return row ? asOwnerEquivalentRow(row) : null;
}

/**
 * List controlled machines visible/operable under an active host CLI control policy.
 */
export async function listHostCliControlledMachines(
  db: Database,
  policy: Extract<HostCliControlPolicy, { enabled: true }>,
  limit: number,
  now = Date.now(),
  options?: { includeLeaseCandidates?: boolean; statusOnlineOnly?: boolean; afterServerId?: string },
): Promise<ControlledMachineOperatorAccessRow[]> {
  if (policy.mode === 'teams' && policy.authorizedTeamIds.length === 0) return [];
  const includeLeaseCandidates = options?.includeLeaseCandidates === true;
  const statusOnlineOnly = options?.statusOnlineOnly === true;
  const afterServerId = options?.afterServerId;
  const usesTeams = policy.mode === 'teams' || (policy.mode === 'owner_and_teams' && policy.authorizedTeamIds.length > 0);
  const params: unknown[] = usesTeams
    ? [policy.ownerUserId, NODE_ROLE.CONTROLLED, limit, policy.authorizedTeamIds]
    : [policy.ownerUserId, NODE_ROLE.CONTROLLED, limit];
  const statusOnlineClause = statusOnlineOnly
    ? `\n        AND s.status = '${MACHINE_PRESENCE_STATUS.ONLINE}'`
    : '';
  const afterIdClause = afterServerId !== undefined
    ? `\n        AND s.id > $${params.push(afterServerId)}::text`
    : '';
  const orderByClause = statusOnlineOnly
    ? 's.id'
    : `${effectiveOnlineOrderBySql(`$${params.push(now)}`, `$${params.push(MACHINE_PRESENCE_STALENESS_MS)}`, includeLeaseCandidates)}, s.display_name NULLS LAST, s.id`;
  const rows = await db.query<ControlledMachineAccessRow>(
    `${HOST_CLI_CONTROLLED_MACHINE_SELECT}
      WHERE s.node_role = $2
        AND s.revoked_at IS NULL
        AND ${ACTIVE_ACCOUNTS_ACCESS_PREDICATE}
        AND ${hostCliScopePredicate(policy, '$4')}${statusOnlineClause}${afterIdClause}
      ORDER BY ${orderByClause}
      LIMIT $3`,
    params,
  );
  return rows.map(asOwnerEquivalentRow);
}
