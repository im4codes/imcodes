import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { signJwt } from '../src/security/crypto.js';
import { serverRoutes, deliverCliControlPolicyPushLocally, syncServerCliControlPolicyLive, syncTeamMachineGroupsCliControlPolicyLive } from '../src/routes/server.js';
import { machinesRoutes } from '../src/routes/machines.js';
import { DaemonPodRebalancer } from '../src/ws/daemon-pod-rebalance.js';
import { createPortForwardRoutes } from '../src/routes/port-forward.js';
import { outboundRoutes } from '../src/routes/outbound.js';
import { createCloudDocsRoutes } from '../src/routes/cloud-docs.js';
import { resolveDaemonCallerAuthority } from '../src/security/daemon-scope.js';
import { admitMachineAction, issueSharedMachineAuthorityForSession } from '../src/share/shared-machine-authority.js';
import { gateMachineAction, resetMachineActionGateForTests } from '../src/security/machine-action-gate.js';
import { resolveHostCliControlPolicy, isControlledTargetWithinHostCliControlPolicy, isHostCliControlAutoUnlockEnabled } from '../src/share/host-cli-control.js';
import { invalidateMachineAdmissionCache } from '../src/share/machine-admission-cache.js';
import { isSharedOrContributedServer } from '../src/security/server-share-boundary.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import { buildEnterpriseHostDeps } from '../src/index.js';
import { WsBridge } from '../src/ws/bridge.js';
import { PortForwardRouter } from '../src/ws/port-forward-router.js';
import { InMemoryPortForwardClusterStore } from '../src/ws/port-forward-cluster.js';
import { MACHINE_ACTION, MACHINE_ACTION_RATE_LIMIT, MACHINE_DENIAL_REASON } from '../../shared/machine-access-policy.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { SHARED_MACHINE_AUTHORITY_HEADER } from '../../shared/shared-machine-authority.js';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import { DAEMON_CREDENTIAL_REFUSAL, requireAuth } from '../src/security/authorization.js';
import { PORT_FORWARD_API_PATH } from '../../shared/port-forward.js';

const JWT_KEY = 'host-cli-control-test-secret';
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

type MockServerRow = {
  id: string;
  user_id: string;
  team_id: string | null;
  name: string;
  token_hash: string;
  last_heartbeat_at: number | null;
  last_online_at: number | null;
  last_offline_at: number | null;
  status: string;
  daemon_version: string | null;
  bound_with_key_id: string | null;
  created_at: number;
  node_role: string;
  node_id: string | null;
  ref_name: string | null;
  display_name: string | null;
  exec_enabled: boolean;
  os: string | null;
  arch: string | null;
  abi_profile: unknown;
  auto_unlock_configured: boolean;
  revoked_at: number | null;
  host_server_id: string | null;
  cli_control_enabled: boolean;
  cli_control_auto_unlock_enabled: boolean;
  cli_control_team_ids: string[] | null;
  cli_control_runtime_status?: string | null;
};

type MockUserRow = { id: string; status: 'active' | 'disabled' };
type MockTeamRow = { id: string; name: string; parent_team_id?: string | null };
type MockTeamMember = { team_id: string; user_id: string; role: 'owner' | 'admin' | 'member' };
type MockMachineGroup = { server_id: string; team_id: string };
type MockServerShare = { server_id: string; target_user_id: string; role: 'participant' | 'viewer'; exec_granted: boolean; revoked_at: number | null; expires_at: number | null };

function createMockDb() {
  const users = new Map<string, MockUserRow>([
    ['owner-1', { id: 'owner-1', status: 'active' }],
    ['teammate-1', { id: 'teammate-1', status: 'active' }],
    ['outsider-1', { id: 'outsider-1', status: 'active' }],
  ]);
  const servers = new Map<string, MockServerRow>();
  const teams = new Map<string, MockTeamRow>();
  const teamMembers: MockTeamMember[] = [];
  const machineGroups: MockMachineGroup[] = [];
  const serverShares: MockServerShare[] = [];
  const sessions = new Map<string, { server_id: string; name: string; project_name: string }>();
  const sessionShares = new Map<string, { server_id: string; target_user_id: string; session_name: string; role: 'participant' | 'viewer' }>();
  const privateDeviceBlocks = new Set<string>(); // `${serverId}\0${userId}`
  const auditLogs: Array<{ action: string; details: unknown }> = [];

  const isUserActive = (id: string) => users.get(id)?.status === 'active';
  const serverGroups = (serverId: string) => machineGroups.filter((g) => g.server_id === serverId).map((g) => g.team_id);

  const db = {
    async query<T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> {
      const normalized = sql.replace(/\s+/g, ' ').trim();

      if (normalized.includes('FROM team_members tm JOIN teams t ON t.id = tm.team_id WHERE tm.user_id = $1')) {
        const userId = String(params[0]);
        return teamMembers
          .filter((m) => m.user_id === userId)
          .map((m) => ({ team_id: m.team_id, role: m.role, name: teams.get(m.team_id)?.name ?? m.team_id })) as T[];
      }
      if (normalized.includes('SELECT team_id FROM machine_groups WHERE server_id = $1')) {
        return serverGroups(String(params[0])).map((team_id) => ({ team_id })) as T[];
      }
      if (normalized.includes('SELECT server_id, team_id FROM machine_groups WHERE server_id = ANY($1::text[])')) {
        const ids = new Set((params[0] as string[]) ?? []);
        return machineGroups.filter((g) => ids.has(g.server_id)) as T[];
      }
      if (normalized.includes('FROM servers WHERE user_id = $1 ORDER BY created_at DESC')) {
        const userId = String(params[0]);
        return [...servers.values()].filter((s) => s.user_id === userId) as T[];
      }
      if (normalized.includes('FROM servers s JOIN machine_groups mg ON mg.server_id = s.id')) {
        if (normalized.includes('JOIN team_members tm')) {
          const userId = String(params[0]);
          const excludeOwner = String(params[1]);
          const userTeamSet = new Set(teamMembers.filter((m) => m.user_id === userId).map((m) => m.team_id));
          return [...servers.values()].filter(
            (s) => s.user_id !== excludeOwner && serverGroups(s.id).some((tid) => userTeamSet.has(tid)),
          ) as T[];
        }
        const teamSet = new Set((params[0] as string[]) ?? []);
        const excludeOwner = String(params[1]);
        return [...servers.values()].filter(
          (s) => s.user_id !== excludeOwner && serverGroups(s.id).some((tid) => teamSet.has(tid)),
        ) as T[];
      }
      if (normalized.includes('FROM server_private_device_blocks WHERE user_id = $1')) {
        const userId = String(params[0]);
        const ids = (params[1] as string[]) ?? [];
        return ids.filter((id) => privateDeviceBlocks.has(`${id}\0${userId}`)).map((server_id) => ({ server_id })) as T[];
      }
      if (normalized.includes('FROM server_private_device_blocks')) {
        return [] as T[];
      }
      if (normalized.includes('WHERE id = $1 OR (node_role = \'controlled\' AND node_id = $1)')) {
        const ref = String(params[0]);
        return [...servers.values()].filter((s) => s.id === ref || (s.node_role === 'controlled' && s.node_id === ref)) as T[];
      }
      if (normalized.includes('SELECT id FROM servers WHERE id = ANY($1::text[]) AND node_role = $2')) {
        const ids = new Set((params[0] as string[]) ?? []);
        const role = String(params[1]);
        return [...servers.values()].filter((s) => ids.has(s.id) && s.node_role === role).map((s) => ({ id: s.id })) as T[];
      }
      if (normalized.includes('FROM servers s WHERE s.user_id = $1') || normalized.includes('SELECT DISTINCT server_id FROM machine_groups WHERE team_id = ANY($1::text[])')) {
        const teamIds = new Set((params[0] as string[]) ?? []);
        const ids = [...new Set(machineGroups.filter((g) => teamIds.has(g.team_id)).map((g) => g.server_id))];
        return ids.map((server_id) => ({ server_id })) as T[];
      }
      // isSharedOrContributedServer & hasActivePersonalShareGrants
      if (normalized.includes('AS shared')) {
        const serverId = String(params[0]);
        const srv = servers.get(serverId);
        if (!srv) return [{ shared: false }] as T[];
        const hasShare = serverShares.some((sh) => sh.server_id === serverId && sh.revoked_at == null);
        if (!normalized.includes('team_members')) {
          return [{ shared: hasShare }] as T[];
        }
        const checkedTeams = normalized.includes('ANY($3::text[])')
          ? new Set((params[2] as string[]) ?? [])
          : new Set(serverGroups(serverId));
        const hasTeamOther = teamMembers.some((tm) => checkedTeams.has(tm.team_id) && tm.user_id !== srv.user_id);
        return [{ shared: hasShare || hasTeamOther }] as T[];
      }
      // isWholeServerShareUser
      if (normalized.includes('FROM server_shares ss JOIN servers s')) {
        const serverId = String(params[0]);
        const userId = String(params[1]);
        const srv = servers.get(serverId);
        const match = serverShares.some((sh) =>
          sh.server_id === serverId && sh.target_user_id === userId && sh.revoked_at == null && srv?.user_id !== userId,
        );
        return [{ shared: match }] as T[];
      }
      // findBlockedPrivateDeviceServerIds
      if (normalized.includes('FROM servers s WHERE s.id = ANY($1::text[]) AND s.user_id = $2 AND s.id <> $3')) {
        const ids = new Set((params[0] as string[]) ?? []);
        const actingUserId = String(params[1]);
        const sourceId = String(params[2]);
        if (!privateDeviceBlocks.has(`${sourceId}\0${actingUserId}`)) return [] as T[];
        const srcTeamSet = new Set(serverGroups(sourceId).filter((tid) => teamMembers.some((tm) => tm.team_id === tid && tm.user_id !== actingUserId)));
        return [...servers.values()]
          .filter((s) => ids.has(s.id) && s.user_id === actingUserId && s.id !== sourceId)
          .filter((s) => !serverGroups(s.id).some((tid) => srcTeamSet.has(tid)))
          .map((s) => ({ id: s.id })) as T[];
      }
      // listHostCliControlledMachines & listAccessibleControlledMachines
      if (normalized.includes('FROM servers s') && normalized.includes('WHERE s.node_role =')) {
        const isCliList = normalized.includes("'owner'::text AS access_role");
        const ownerUserId = String(params[0]);
        if (!isUserActive(ownerUserId)) return [] as T[];
        if (isCliList) {
          const teamScope = Array.isArray(params[3]) ? new Set(params[3] as string[]) : null;
          const allowOwnerAndTeams = normalized.includes('s.user_id = $1 OR EXISTS');
          return [...servers.values()]
            .filter((s) => s.node_role === NODE_ROLE.CONTROLLED && s.revoked_at == null && isUserActive(s.user_id))
            .filter((s) => (
              allowOwnerAndTeams
                ? (s.user_id === ownerUserId || Boolean(teamScope && serverGroups(s.id).some((tid) => teamScope.has(tid))))
                : (teamScope ? serverGroups(s.id).some((tid) => teamScope.has(tid)) : s.user_id === ownerUserId)
            ))
            .map((s) => ({ ...s, team_ids: serverGroups(s.id), team_names: serverGroups(s.id).map((t) => teams.get(t)?.name ?? t) })) as T[];
        }
        const excludeSource = typeof params[5] === 'string' ? params[5] : null;
        return [...servers.values()]
          .filter((s) => s.node_role === NODE_ROLE.CONTROLLED && s.revoked_at == null && isUserActive(s.user_id))
          .filter((s) => {
            if (s.user_id === ownerUserId) {
              if (excludeSource && privateDeviceBlocks.has(`${excludeSource}\0${ownerUserId}`)) {
                return serverGroups(s.id).some((tid) => serverGroups(excludeSource).includes(tid));
              }
              return true;
            }
            const share = serverShares.find((sh) => sh.server_id === s.id && sh.target_user_id === ownerUserId && sh.revoked_at == null);
            const inGroup = serverGroups(s.id).some((tid) => teamMembers.some((tm) => tm.team_id === tid && tm.user_id === ownerUserId));
            return Boolean(share || inGroup);
          })
          .map((s) => {
            const share = serverShares.find((sh) => sh.server_id === s.id && sh.target_user_id === ownerUserId && sh.revoked_at == null);
            const inGroup = serverGroups(s.id).some((tid) => teamMembers.some((tm) => tm.team_id === tid && tm.user_id === ownerUserId));
            return {
              ...s,
              access_role: s.user_id === ownerUserId ? 'owner' : (inGroup ? 'participant' : share?.role ?? 'viewer'),
              access_source: s.user_id === ownerUserId ? 'owner' : (inGroup ? 'group' : 'share'),
              exec_granted: share?.exec_granted ?? false,
              team_ids: serverGroups(s.id),
              team_names: serverGroups(s.id).map((t) => teams.get(t)?.name ?? t),
            };
          }) as T[];
      }
      return [] as T[];
    },

    async queryOne<T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      // authorization.ts daemon auth lookup
      if (normalized.includes('SELECT token_hash, user_id, node_role, revoked_at,')) {
        const srv = servers.get(String(params[0]));
        if (!srv) return null;
        return {
          token_hash: srv.token_hash,
          user_id: srv.user_id,
          node_role: srv.node_role,
          revoked_at: srv.revoked_at,
          owner_status: users.get(srv.user_id)?.status ?? 'active',
        } as T;
      }
      // authorization.ts resolveServerMembershipRole
      if (normalized.includes('SELECT user_id, (SELECT o.status FROM users o')) {
        const srv = servers.get(String(params[0]));
        if (!srv) return null;
        return {
          user_id: srv.user_id,
          owner_status: users.get(srv.user_id)?.status ?? 'active',
          actor_status: users.get(String(params[1]))?.status ?? 'active',
        } as T;
      }
      // resolveHostCliControlContext & isHostCliControlEnabled
      if (normalized.includes('COALESCE(s.cli_control_enabled, FALSE) AS cli_control_enabled') && normalized.includes('JOIN users u')) {
        const srv = servers.get(String(params[0]));
        if (!srv) return null;
        const owner = users.get(srv.user_id);
        if (!owner) return null;
        return {
          ...srv,
          server_status: srv.status,
          cli_control_auto_unlock_enabled: srv.cli_control_auto_unlock_enabled === true,
          cli_control_runtime_status: srv.cli_control_runtime_status ?? (srv.cli_control_enabled ? 'unconfirmed' : 'disabled'),
          owner_status: owner.status,
        } as T;
      }
      // isHostCliControlAutoUnlockEnabled
      if (normalized.includes('COALESCE(cli_control_auto_unlock_enabled, FALSE) = TRUE') && normalized.includes('FROM servers')) {
        const srv = servers.get(String(params[0]));
        if (
          !srv
          || srv.revoked_at != null
          || srv.node_role === NODE_ROLE.CONTROLLED
          || srv.cli_control_enabled !== true
          || srv.cli_control_auto_unlock_enabled !== true
        ) {
          return null;
        }
        return { authorized: 1 } as T;
      }
      // resolveServerRole / getServerById
      if (normalized.includes('SELECT * FROM servers WHERE id = $1')) {
        return (servers.get(String(params[0])) ?? null) as T | null;
      }
      if (normalized.includes('SELECT user_id FROM servers WHERE id = $1')) {
        const srv = servers.get(String(params[0]));
        return (srv ? { user_id: srv.user_id } : null) as T | null;
      }
      if (normalized.includes('SELECT id, user_id, node_role, node_id, revoked_at FROM servers WHERE id = $1')) {
        return (servers.get(String(params[0])) ?? null) as T | null;
      }
      if (normalized.includes('SELECT id, node_role, user_id, revoked_at FROM servers WHERE id = $1')) {
        return (servers.get(String(params[0])) ?? null) as T | null;
      }
      // daemon auth lookup by token_hash + id
      if (normalized.includes('FROM servers s JOIN users u ON u.id = s.user_id WHERE s.id = $1 AND s.token_hash = $2')) {
        const id = String(params[0]);
        const hash = String(params[1]);
        const srv = servers.get(id);
        if (!srv || srv.token_hash !== hash) return null;
        const u = users.get(srv.user_id);
        return { id: srv.id, user_id: srv.user_id, node_role: srv.node_role, revoked_at: srv.revoked_at, user_status: u?.status ?? 'active' } as T;
      }
      // authorization.ts loadUserAccess (status + role + sessions_valid_after)
      if (normalized.includes('FROM users WHERE id = $1')) {
        const u = users.get(String(params[0]));
        return (u ? { id: u.id, status: u.status, role: 'user', sessions_valid_after: 0 } : null) as T | null;
      }
      if (normalized.includes('SELECT user_id, COALESCE(cli_control_enabled, FALSE) AS cli_control_enabled, revoked_at FROM servers WHERE id = $1')) {
        const srv = servers.get(String(params[0]));
        return (srv && srv.node_role !== NODE_ROLE.CONTROLLED
          ? { user_id: srv.user_id, cli_control_enabled: srv.cli_control_enabled, revoked_at: srv.revoked_at }
          : null) as T | null;
      }
      // daemon-auth.ts lookup by id + token_hash
      if (normalized.includes('FROM servers WHERE id = $1 AND token_hash = $2')) {
        const srv = servers.get(String(params[0]));
        if (!srv || srv.token_hash !== String(params[1])) return null;
        return {
          id: srv.id,
          user_id: srv.user_id,
          team_id: srv.team_id,
          node_role: srv.node_role,
          revoked_at: srv.revoked_at,
          owner_status: users.get(srv.user_id)?.status ?? 'active',
        } as T;
      }
      if (normalized.includes('FROM sessions WHERE server_id = $1 AND name = $2')) {
        const row = sessions.get(`${String(params[0])}\0${String(params[1])}`);
        return (row ? { project_name: row.project_name } : null) as T | null;
      }
      if (normalized.includes('FROM session_shares') && normalized.includes('target_user_id = $2')) {
        const match = [...sessionShares.values()].find(
          (sh) => sh.server_id === String(params[0]) && sh.target_user_id === String(params[1]) && sh.session_name === String(params[2]),
        );
        return (match ? { id: 'ss-1', role: match.role, history_cutoff_at: 0 } : null) as T | null;
      }
      // isControlledTargetWithinHostCliControlPolicy
      if (normalized.includes('AS allowed') && normalized.includes('FROM servers s WHERE s.id = $1 AND s.node_role = $2')) {
        const srv = servers.get(String(params[0]));
        if (!srv || srv.node_role !== params[1] || srv.revoked_at != null || !isUserActive(srv.user_id)) {
          return { allowed: false } as T;
        }
        const ok = normalized.includes('s.user_id = $3 OR EXISTS')
          ? (srv.user_id === String(params[2]) || (Array.isArray(params[3]) && serverGroups(srv.id).some((tid) => (params[3] as string[]).includes(tid))))
          : Array.isArray(params[2])
            ? serverGroups(srv.id).some((tid) => (params[2] as string[]).includes(tid))
            : srv.user_id === String(params[2]);
        return { allowed: ok } as T;
      }
      // resolveHostCliControlledMachineOperatorAccess
      if (normalized.includes("'owner'::text AS access_role") && normalized.includes('WHERE s.id = $2')) {
        const ownerUserId = String(params[0]);
        const targetId = String(params[1]);
        const srv = servers.get(targetId);
        if (!srv || srv.node_role !== NODE_ROLE.CONTROLLED || srv.revoked_at != null || !isUserActive(ownerUserId) || !isUserActive(srv.user_id)) {
          return null;
        }
        const ok = normalized.includes('s.user_id = $1 OR EXISTS')
          ? (srv.user_id === ownerUserId || (Array.isArray(params[3]) && serverGroups(srv.id).some((tid) => (params[3] as string[]).includes(tid))))
          : Array.isArray(params[3])
            ? serverGroups(srv.id).some((tid) => (params[3] as string[]).includes(tid))
            : srv.user_id === ownerUserId;
        if (!ok) return null;
        return { ...srv, access_role: 'owner', access_source: 'owner', exec_granted: false, team_ids: serverGroups(srv.id), team_names: [] } as T;
      }
      // resolveControlledMachineAccess
      if (normalized.includes('FROM servers s') && normalized.includes('WHERE s.id = $3')) {
        const actorId = String(params[0]);
        const targetId = String(params[2]);
        const srv = servers.get(targetId);
        if (!srv || srv.node_role !== NODE_ROLE.CONTROLLED || srv.revoked_at != null || !isUserActive(actorId) || !isUserActive(srv.user_id)) {
          return null;
        }
        if (srv.user_id === actorId) {
          return { ...srv, access_role: 'owner', access_source: 'owner', exec_granted: false } as T;
        }
        const inGroup = serverGroups(srv.id).some((tid) => teamMembers.some((tm) => tm.team_id === tid && tm.user_id === actorId));
        if (inGroup) {
          return { ...srv, access_role: 'participant', access_source: 'group', exec_granted: false } as T;
        }
        const share = serverShares.find((sh) => sh.server_id === srv.id && sh.target_user_id === actorId && sh.revoked_at == null);
        if (share) {
          return { ...srv, access_role: share.role, access_source: 'share', exec_granted: share.exec_granted } as T;
        }
        return null;
      }
      if (normalized.includes('FROM server_private_device_blocks WHERE server_id = $1 AND user_id = $2')) {
        return { block_private_devices: privateDeviceBlocks.has(`${String(params[0])}\0${String(params[1])}`) } as T;
      }
      if (normalized.startsWith('UPDATE servers SET cli_control_enabled = $2')) {
        const id = String(params[0]);
        const enabled = Boolean(params[1]);
        const teamIds = params[2] as string[] | null;
        const userId = String(params[3]);
        const runtimeStatus = params[4] !== undefined ? String(params[4]) : (enabled ? 'unconfirmed' : 'disabled');
        const explicitAutoUnlock = params[5] as boolean | null | undefined;
        const explicitTeamIdsProvided = params[6] !== undefined ? Boolean(params[6]) : true;
        const baselineRawConfiguredTeamIds = (params[7] as string[] | null | undefined) ?? null;
        const hasStaleConfiguredTeams = params[8] !== undefined ? Boolean(params[8]) : false;
        const srv = servers.get(id);
        if (!srv || srv.user_id !== userId || srv.node_role === NODE_ROLE.CONTROLLED || srv.revoked_at != null) {
          return null;
        }
        const prevEnabled = srv.cli_control_enabled === true;
        const prevAutoUnlock = srv.cli_control_auto_unlock_enabled === true;
        const rawUnchanged = (
          (srv.cli_control_team_ids === null && baselineRawConfiguredTeamIds === null)
          || (
            Array.isArray(srv.cli_control_team_ids)
            && Array.isArray(baselineRawConfiguredTeamIds)
            && srv.cli_control_team_ids.length === baselineRawConfiguredTeamIds.length
            && srv.cli_control_team_ids.every((tid, idx) => tid === baselineRawConfiguredTeamIds[idx])
          )
        );
        const shouldWriteTeamIds = explicitTeamIdsProvided || (hasStaleConfiguredTeams && rawUnchanged);
        srv.cli_control_enabled = enabled;
        if (shouldWriteTeamIds || srv.cli_control_team_ids === null) {
          srv.cli_control_team_ids = Array.isArray(teamIds) ? [...teamIds] : null;
        }
        srv.cli_control_runtime_status = runtimeStatus;
        if (!enabled) {
          srv.cli_control_auto_unlock_enabled = false;
        } else if (explicitAutoUnlock !== null && explicitAutoUnlock !== undefined) {
          srv.cli_control_auto_unlock_enabled = Boolean(explicitAutoUnlock);
        } else if (prevEnabled) {
          srv.cli_control_auto_unlock_enabled = prevAutoUnlock;
        } else {
          srv.cli_control_auto_unlock_enabled = false;
        }
        return {
          cli_control_enabled: srv.cli_control_enabled,
          cli_control_team_ids: srv.cli_control_team_ids ? [...srv.cli_control_team_ids] : null,
          cli_control_runtime_status: srv.cli_control_runtime_status,
          cli_control_auto_unlock_enabled: srv.cli_control_auto_unlock_enabled,
        } as T;
      }
      return null;
    },

    async execute(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('UPDATE servers SET cli_control_enabled = $2, cli_control_team_ids = $3')) {
        const id = String(params[0]);
        const enabled = Boolean(params[1]);
        const teamIds = params[2] as string[] | null;
        const userId = String(params[3]);
        const runtimeStatus = params[4] !== undefined ? String(params[4]) : (enabled ? 'unconfirmed' : 'disabled');
        const autoUnlockEnabled = params[5] !== undefined ? Boolean(params[5]) : (enabled ? undefined : false);
        const srv = servers.get(id);
        if (!srv || srv.user_id !== userId || srv.node_role === NODE_ROLE.CONTROLLED || srv.revoked_at != null) {
          return { changes: 0 };
        }
        srv.cli_control_enabled = enabled;
        srv.cli_control_team_ids = Array.isArray(teamIds) ? [...teamIds] : null;
        srv.cli_control_runtime_status = runtimeStatus;
        if (autoUnlockEnabled !== undefined) {
          srv.cli_control_auto_unlock_enabled = autoUnlockEnabled;
        }
        return { changes: 1 };
      }
      if (normalized.startsWith('UPDATE servers SET cli_control_runtime_status =')) {
        const id = String(params[0]);
        const status = String(params[1]);
        const srv = servers.get(id);
        if (!srv) return { changes: 0 };
        srv.cli_control_runtime_status = srv.cli_control_enabled ? status : 'disabled';
        return { changes: 1 };
      }
      if (normalized.includes('INSERT INTO audit_log')) {
        auditLogs.push({ action: String(params[3]), details: params[4] });
        return { changes: 1 };
      }
      return { changes: 1 };
    },
  };

  const addServer = (partial: Partial<MockServerRow> & { id: string; user_id: string }) => {
    const row: MockServerRow = {
      team_id: null,
      name: partial.id,
      token_hash: sha256(`tok-${partial.id}`),
      last_heartbeat_at: Date.now(),
      last_online_at: Date.now(),
      last_offline_at: null,
      status: 'online',
      daemon_version: '0.1.2',
      bound_with_key_id: null,
      created_at: 1_700_000_000_000,
      node_role: NODE_ROLE.FULL,
      node_id: null,
      ref_name: null,
      display_name: partial.name ?? partial.id,
      exec_enabled: true,
      os: 'linux',
      arch: 'x64',
      abi_profile: null,
      auto_unlock_configured: false,
      revoked_at: null,
      host_server_id: null,
      cli_control_enabled: false,
      cli_control_auto_unlock_enabled: false,
      cli_control_team_ids: null,
      cli_control_runtime_status: 'disabled',
      ...partial,
    };
    servers.set(row.id, row);
    return row;
  };

  return { db: db as unknown as Database, users, servers, teams, teamMembers, machineGroups, serverShares, sessions, sessionShares, privateDeviceBlocks, auditLogs, addServer };
}

function webHeaders(userId: string) {
  return {
    authorization: `Bearer ${signJwt({ sub: userId, type: 'web' }, JWT_KEY, 3600)}`,
    'content-type': 'application/json',
  };
}

function daemonHeaders(serverId: string, token: string, turnAuthority?: string) {
  return {
    authorization: `Bearer ${token}`,
    'X-Server-Id': serverId,
    'content-type': 'application/json',
    ...(turnAuthority ? { [SHARED_MACHINE_AUTHORITY_HEADER]: turnAuthority } : {}),
  };
}

describe('host CLI control & group authorization', () => {
  beforeEach(() => {
    resetMachineActionGateForTests();
    __setLoadedEnterpriseServerPluginForTests(null);
    WsBridge.disposeAll();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    __setLoadedEnterpriseServerPluginForTests(null);
    WsBridge.disposeAll();
  });

  it('rejects daemon and controlled credentials on GET/PATCH /api/server/:id/cli-control and rejects foreign teamIds', async () => {
    const state = createMockDb();
    state.teams.set('team-a', { id: 'team-a', name: 'Platform' });
    state.teams.set('team-b', { id: 'team-b', name: 'Security' });
    state.teams.set('team-foreign', { id: 'team-foreign', name: 'Other Org' });
    state.teamMembers.push(
      { team_id: 'team-a', user_id: 'owner-1', role: 'owner' },
      { team_id: 'team-b', user_id: 'owner-1', role: 'member' },
      { team_id: 'team-foreign', user_id: 'outsider-1', role: 'owner' },
    );
    state.addServer({ id: 'host-1', user_id: 'owner-1', name: 'Host One' });
    state.addServer({ id: 'ctl-1', user_id: 'owner-1', node_role: NODE_ROLE.CONTROLLED, node_id: '9000000001' });
    state.machineGroups.push({ server_id: 'host-1', team_id: 'team-a' });
    state.serverShares.push({ server_id: 'host-1', target_user_id: 'outsider-1', role: 'participant', exec_granted: true, revoked_at: null, expires_at: null });

    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.env = { DB: state.db, JWT_SIGNING_KEY: JWT_KEY } as Env;
      await next();
    });
    app.route('/api/server', serverRoutes);

    // Daemon credential refused on both GET and PATCH
    for (const method of ['GET', 'PATCH'] as const) {
      const daemonRes = await app.request('/api/server/host-1/cli-control', {
        method,
        headers: daemonHeaders('host-1', 'tok-host-1'),
        ...(method === 'PATCH' ? { body: JSON.stringify({ enabled: true }) } : {}),
      });
      expect(daemonRes.status).toBe(403);
      const body = await daemonRes.json() as { error?: string; reason?: string };
      expect(body.error).toBe('forbidden');
      expect(['daemon_token_route_not_allowed', DAEMON_CREDENTIAL_REFUSAL]).toContain(body.reason ?? body.error);
    }
    // Also verify requireAuth({ refuseDaemonCredential: true }) refuses directly with DAEMON_CREDENTIAL_REFUSAL
    // even on a route path inside DAEMON_TOKEN_ROUTES.
    const refuseGuardApp = new Hono<{ Bindings: Env }>();
    refuseGuardApp.use('*', async (c, next) => {
      c.env = { DB: state.db, JWT_SIGNING_KEY: JWT_KEY } as Env;
      await next();
    });
    refuseGuardApp.get('/api/machines', requireAuth({ refuseDaemonCredential: true }), (c) => c.json({ ok: true }));
    const refusedDirect = await refuseGuardApp.request('/api/machines', { headers: daemonHeaders('host-1', 'tok-host-1') });
    expect(refusedDirect.status).toBe(403);
    await expect(refusedDirect.json()).resolves.toMatchObject({ error: 'forbidden', reason: DAEMON_CREDENTIAL_REFUSAL });

    // Controlled node credential refused
    const ctlRes = await app.request('/api/server/host-1/cli-control', {
      method: 'PATCH',
      headers: daemonHeaders('ctl-1', 'tok-ctl-1'),
      body: JSON.stringify({ enabled: true }),
    });
    expect(ctlRes.status).toBe(403);

    // Non-owner / shared user refused
    const outsiderRes = await app.request('/api/server/host-1/cli-control', {
      method: 'PATCH',
      headers: webHeaders('outsider-1'),
      body: JSON.stringify({ enabled: true }),
    });
    expect(outsiderRes.status).toBe(403);

    // Controlled server cannot have CLI control configured
    const ctlTargetRes = await app.request('/api/server/ctl-1/cli-control', {
      method: 'PATCH',
      headers: webHeaders('owner-1'),
      body: JSON.stringify({ enabled: true }),
    });
    expect(ctlTargetRes.status).toBe(403);

    // Cross-tenant teamId refused
    const crossTeamRes = await app.request('/api/server/host-1/cli-control', {
      method: 'PATCH',
      headers: webHeaders('owner-1'),
      body: JSON.stringify({ enabled: true, teamIds: ['team-foreign'] }),
    });
    expect(crossTeamRes.status).toBe(403);
    expect(state.servers.get('host-1')!.cli_control_enabled).toBe(false);
  });

  it('defaults to host machine_groups with enrichTeamList, audits, pushes WS policy, and serves read-only daemon endpoint', async () => {
    const state = createMockDb();
    state.teams.set('dept-root', { id: 'dept-root', name: 'Engineering' });
    state.teams.set('dept-sub', { id: 'dept-sub', name: 'Mobile QA', parent_team_id: 'dept-root' });
    state.teamMembers.push(
      { team_id: 'dept-sub', user_id: 'owner-1', role: 'owner' },
      { team_id: 'dept-root', user_id: 'owner-1', role: 'member' },
    );
    state.addServer({ id: 'host-1', user_id: 'owner-1', name: 'Lab Host' });
    state.machineGroups.push({ server_id: 'host-1', team_id: 'dept-sub' });

    __setLoadedEnterpriseServerPluginForTests({
      enrichTeamList: async (_db, _uid, list) => list.map((item) => ({
        ...item,
        displayPath: item.id === 'dept-sub' ? 'Engineering / Mobile QA' : item.name,
      })),
    });

    const bridge = WsBridge.get('host-1');
    const sendSpy = vi.fn();
    (bridge as unknown as { isDaemonConnected: () => boolean; sendToDaemon: (m: string) => void }).isDaemonConnected = () => true;
    (bridge as unknown as { sendToDaemon: (m: string) => void }).sendToDaemon = sendSpy;

    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.env = { DB: state.db, JWT_SIGNING_KEY: JWT_KEY } as Env;
      await next();
    });
    app.route('/api/server', serverRoutes);

    // Enable without explicit teamIds -> defaults to host-1's machine_group ['dept-sub']
    const patchRes = await app.request('/api/server/host-1/cli-control', {
      method: 'PATCH',
      headers: webHeaders('owner-1'),
      body: JSON.stringify({ enabled: true }),
    });
    expect(patchRes.status).toBe(200);
    const patchBody = await patchRes.json() as {
      enabled: boolean;
      teamIds: string[] | null;
      defaultTeamIds: string[];
      availableTeams: Array<{ id: string; displayPath?: string }>;
    };
    expect(patchBody.enabled).toBe(true);
    expect(patchBody.teamIds).toEqual(['dept-sub']);
    expect(patchBody.defaultTeamIds).toEqual(['dept-sub']);
    expect(patchBody.availableTeams.find((t) => t.id === 'dept-sub')?.displayPath).toBe('Engineering / Mobile QA');
    expect(state.auditLogs.some((l) => l.action === 'server.cli_control.update')).toBe(true);
    expect(sendSpy).toHaveBeenCalledWith(JSON.stringify({
      type: DAEMON_COMMAND_TYPES.CLI_CONTROL_POLICY,
      enabled: true,
      sharedHost: false,
    }));

    // Read-only daemon endpoint returns authoritative enabled state even on shared host without turn header
    const daemonGet = await app.request('/api/server/host-1/cli-control/daemon', {
      method: 'GET',
      headers: daemonHeaders('host-1', 'tok-host-1'),
    });
    expect(daemonGet.status).toBe(200);
    await expect(daemonGet.json()).resolves.toEqual({
      ok: true,
      serverId: 'host-1',
      enabled: true,
      sharedHost: false,
      personalSharesPresent: false,
    });

    // GET /api/server returns cliControl fields for owner
    const listRes = await app.request('/api/server', { headers: webHeaders('owner-1') });
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as { servers: Array<Record<string, unknown>> };
    expect(listBody.servers[0]).toMatchObject({
      id: 'host-1',
      cliControlEnabled: true,
      cliControlTeamIds: ['dept-sub'],
      defaultCliControlTeamIds: ['dept-sub'],
    });
  });

  it('enforces strict group scoping, excludes ungrouped/unselected private nodes, supports solo fallback, bypasses 429 & blockPrivateDevices, and keeps participants isolated', async () => {
    const state = createMockDb();
    state.teams.set('team-a', { id: 'team-a', name: 'Team A' });
    state.teams.set('team-b', { id: 'team-b', name: 'Team B' });
    state.teamMembers.push(
      { team_id: 'team-a', user_id: 'owner-1', role: 'owner' },
      { team_id: 'team-b', user_id: 'owner-1', role: 'owner' },
      { team_id: 'team-a', user_id: 'teammate-1', role: 'member' },
    );
    state.addServer({ id: 'host-1', user_id: 'owner-1', name: 'Shared Host' });
    state.machineGroups.push({ server_id: 'host-1', team_id: 'team-a' });
    // Target 1: in selected team-a, owned by teammate-1 (host owner gets owner-equivalent rights!)
    state.addServer({ id: 'ctl-a', user_id: 'teammate-1', node_role: NODE_ROLE.CONTROLLED, node_id: '9000000001', exec_enabled: true });
    state.machineGroups.push({ server_id: 'ctl-a', team_id: 'team-a' });
    // Target 2: in unselected team-b
    state.addServer({ id: 'ctl-b', user_id: 'owner-1', node_role: NODE_ROLE.CONTROLLED, node_id: '9000000002', exec_enabled: true });
    state.machineGroups.push({ server_id: 'ctl-b', team_id: 'team-b' });
    // Target 3: owner-1's private ungrouped node
    state.addServer({ id: 'ctl-priv', user_id: 'owner-1', node_role: NODE_ROLE.CONTROLLED, node_id: '9000000003', exec_enabled: true });
    // Target 4: out-of-group direct server_share
    state.addServer({ id: 'ctl-share', user_id: 'outsider-1', node_role: NODE_ROLE.CONTROLLED, node_id: '9000000004', exec_enabled: true });
    state.serverShares.push({ server_id: 'ctl-share', target_user_id: 'owner-1', role: 'participant', exec_granted: true, revoked_at: null, expires_at: null });
    // Target 5: in team-a with exec_enabled=false
    state.addServer({ id: 'ctl-noexec', user_id: 'owner-1', node_role: NODE_ROLE.CONTROLLED, node_id: '9000000005', exec_enabled: false });
    state.machineGroups.push({ server_id: 'ctl-noexec', team_id: 'team-a' });

    // Enable blockPrivateDevices on host-1 for owner-1
    state.privateDeviceBlocks.add('host-1\0owner-1');

    const cluster = new InMemoryPortForwardClusterStore();
    const pfRouter = new PortForwardRouter(cluster, () => ({ ok: false, error: 'offline' }));

    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.env = { DB: state.db, JWT_SIGNING_KEY: JWT_KEY } as Env;
      await next();
    });
    app.route('/api/server', serverRoutes);
    app.route('/api/machines', machinesRoutes);
    app.route(PORT_FORWARD_API_PATH, createPortForwardRoutes(pfRouter));
    app.route('/api/outbound', outboundRoutes);
    app.route('/api', createCloudDocsRoutes({} as never));

    // Before enabling CLI control: absent authority on shared host is rejected (403 shared_host_daemon_authority_required)
    const beforeList = await app.request('/api/machines', { headers: daemonHeaders('host-1', 'tok-host-1') });
    expect(beforeList.status).toBe(403);
    await expect(beforeList.json()).resolves.toMatchObject({ reason: 'shared_host_daemon_authority_required' });

    const beforePf = await app.request(PORT_FORWARD_API_PATH, { headers: daemonHeaders('host-1', 'tok-host-1') });
    expect(beforePf.status).toBe(403);

    // Enable CLI control on host-1 with teamIds=['team-a']
    const host = state.servers.get('host-1')!;
    host.cli_control_enabled = true;
    host.cli_control_team_ids = ['team-a'];

    // GET /api/machines with absent authority now succeeds, returns ONLY ctl-a & ctl-noexec (strictly team-a), NOT ctl-b, ctl-priv, ctl-share!
    const afterList = await app.request('/api/machines', { headers: daemonHeaders('host-1', 'tok-host-1') });
    expect(afterList.status).toBe(200);
    const listed = (await afterList.json() as { machines: Array<{ serverId: string; execEnabled: boolean }> }).machines;
    expect(listed.map((m) => m.serverId).sort()).toEqual(['ctl-a', 'ctl-noexec']);
    expect(listed.find((m) => m.serverId === 'ctl-a')?.execEnabled).toBe(true);
    expect(listed.find((m) => m.serverId === 'ctl-noexec')?.execEnabled).toBe(false);

    // port-forward list & daemon-scope & outbound & cloud-docs no longer fail with shared_host_daemon_authority_required
    const pfList = await app.request(PORT_FORWARD_API_PATH, { headers: daemonHeaders('host-1', 'tok-host-1') });
    expect(pfList.status).toBe(200);
    const cdList = await app.request('/api/cloud-docs', { headers: daemonHeaders('host-1', 'tok-host-1') });
    // Will not fail at shared_host_daemon_authority_required (reaches cloud-docs storage -> non-403 or fails later, not 403 shared_host)
    expect(cdList.status).not.toBe(403);

    // admitMachineAction & gateMachineAction:
    // Allowed for ctl-a, bypasses rate limit past PER_DEVICE (240)
    const now = Date.now();
    for (let i = 0; i < MACHINE_ACTION_RATE_LIMIT.PER_DEVICE + 5; i++) {
      const gate = await gateMachineAction(state.db, {
        token: undefined,
        signingKey: JWT_KEY,
        authenticatedSourceServerId: 'host-1',
        sourceOwnerUserId: 'owner-1',
        targetServerId: 'ctl-a',
        action: MACHINE_ACTION.EXEC,
        now,
        payload: { commandSha256: 'abc', commandLength: 4 },
      });
      expect(gate.ok).toBe(true);
    }

    // Strict exclusions: ctl-b (unselected team), ctl-priv (private ungrouped), ctl-share (outside share) all fail closed
    for (const deniedId of ['ctl-b', 'ctl-priv', 'ctl-share']) {
      const res = await admitMachineAction(state.db, {
        token: undefined,
        signingKey: JWT_KEY,
        authenticatedSourceServerId: 'host-1',
        sourceOwnerUserId: 'owner-1',
        targetServerId: deniedId,
        action: MACHINE_ACTION.EXEC,
        now,
      });
      expect(res.ok).toBe(false);
    }

    // Target exec_enabled = false still fails closed with EXEC_DISABLED
    const noExecRes = await admitMachineAction(state.db, {
      token: undefined,
      signingKey: JWT_KEY,
      authenticatedSourceServerId: 'host-1',
      sourceOwnerUserId: 'owner-1',
      targetServerId: 'ctl-noexec',
      action: MACHINE_ACTION.EXEC,
      now,
    });
    expect(noExecRes).toMatchObject({ ok: false, reason: MACHINE_DENIAL_REASON.EXEC_DISABLED });

    // Explicit empty teamIds=[] while user belongs to teams -> fail-closed empty list and NO_ACCESS
    host.cli_control_team_ids = [];
    invalidateMachineAdmissionCache(state.db, { serverId: 'host-1', reason: 'cli_control' });
    const emptyRes = await app.request('/api/machines', { headers: daemonHeaders('host-1', 'tok-host-1') });
    expect(emptyRes.status).toBe(200);
    await expect(emptyRes.json()).resolves.toEqual({ machines: [] });
    const emptyAdmit = await admitMachineAction(state.db, {
      token: undefined,
      signingKey: JWT_KEY,
      authenticatedSourceServerId: 'host-1',
      sourceOwnerUserId: 'owner-1',
      targetServerId: 'ctl-a',
      action: MACHINE_ACTION.EXEC,
      now,
    });
    expect(emptyAdmit.ok).toBe(false);

    // Real shared participant turn NEVER inherits cli_control_enabled!
    host.cli_control_team_ids = ['team-a'];
    invalidateMachineAdmissionCache(state.db, { serverId: 'host-1', reason: 'cli_control' });
    state.sessions.set('host-1\0deck_s_brain', { server_id: 'host-1', name: 'deck_s_brain', project_name: 'proj' });
    state.sessionShares.set('ss-1', { server_id: 'host-1', target_user_id: 'teammate-1', session_name: 'deck_s_brain', role: 'participant' });
    const partToken = await issueSharedMachineAuthorityForSession(state.db, {
      actorUserId: 'teammate-1',
      sourceServerId: 'host-1',
      sessionName: 'deck_s_brain',
      shareTarget: { kind: 'main', serverId: 'host-1', sessionName: 'deck_s_brain' },
      actionId: 'act-1',
      now,
    });
    expect(partToken).toBeTruthy();
    const partPolicy = await resolveHostCliControlPolicy(state.db, {
      sourceServerId: 'host-1',
      sourceOwnerUserId: 'owner-1',
      authorityKind: 'participant',
      now,
    });
    expect(partPolicy).toEqual({ enabled: false });
    const partAdmit = await admitMachineAction(state.db, {
      token: partToken!,
      signingKey: JWT_KEY,
      authenticatedSourceServerId: 'host-1',
      sourceOwnerUserId: 'owner-1',
      targetServerId: 'ctl-a',
      action: MACHINE_ACTION.EXEC,
      now,
    });
    // Even if teammate-1 operates ctl-a through their own membership, rate-limit bypass MUST NOT be granted!
    expect(partAdmit.ok && partAdmit.cliControlBypassRateLimit).toBeFalsy();

    // Pure solo account & host (no groups anywhere) falls back to owner's own controlled nodes
    state.addServer({ id: 'host-solo', user_id: 'outsider-1', cli_control_enabled: true, cli_control_team_ids: null });
    state.addServer({ id: 'ctl-solo', user_id: 'outsider-1', node_role: NODE_ROLE.CONTROLLED, node_id: '9000000099', exec_enabled: true });
    state.teamMembers.splice(0, state.teamMembers.length); // remove all memberships so outsider-1 is pure solo
    const soloAdmit = await admitMachineAction(state.db, {
      token: undefined,
      signingKey: JWT_KEY,
      authenticatedSourceServerId: 'host-solo',
      sourceOwnerUserId: 'outsider-1',
      targetServerId: 'ctl-solo',
      action: MACHINE_ACTION.EXEC,
      now,
    });
    expect(soloAdmit).toMatchObject({ ok: true, cliControlBypassRateLimit: true });

    // Owner cannot control someone else's ungrouped node in solo mode
    const foreignSoloAdmit = await admitMachineAction(state.db, {
      token: undefined,
      signingKey: JWT_KEY,
      authenticatedSourceServerId: 'host-solo',
      sourceOwnerUserId: 'outsider-1',
      targetServerId: 'ctl-priv',
      action: MACHINE_ACTION.EXEC,
      now,
    });
    expect(foreignSoloAdmit.ok).toBe(false);

    // resolveDaemonCallerAuthority checks absent authority against host-1
    let resolvedScope: Awaited<ReturnType<typeof resolveDaemonCallerAuthority>> | null = null;
    const scopeApp = new Hono<{ Bindings: Env; Variables: { userId: string; authServerId?: string; nodeRole?: string } }>();
    scopeApp.get('/scope', async (c) => {
      c.env = { DB: state.db, JWT_SIGNING_KEY: JWT_KEY } as Env;
      c.set('userId', 'owner-1');
      c.set('authServerId', 'host-1');
      c.set('nodeRole', NODE_ROLE.FULL);
      resolvedScope = await resolveDaemonCallerAuthority(c);
      return c.json({ ok: resolvedScope.ok });
    });
    await scopeApp.request('/scope');
    expect(resolvedScope).toMatchObject({ ok: true, kind: 'owner_daemon', userId: 'owner-1' });
  });

  it('delivers cross-pod CLI control revocation via PG NOTIFY, keeps empty intersection fail-closed on bound hosts, and always allows revocation after losing group membership', async () => {
    const state = createMockDb();
    state.teams.set('team-lost', { id: 'team-lost', name: 'Lost Team' });
    state.teams.set('team-other', { id: 'team-other', name: 'Other Team' });
    // User is member of team-other ONLY, while host is bound in machine_groups to team-lost
    state.teamMembers.push({ team_id: 'team-other', user_id: 'owner-1', role: 'owner' });
    state.addServer({
      id: 'host-bound',
      user_id: 'owner-1',
      cli_control_enabled: true,
      cli_control_team_ids: ['team-lost'],
    });
    state.machineGroups.push({ server_id: 'host-bound', team_id: 'team-lost' });

    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.env = { DB: state.db, JWT_SIGNING_KEY: JWT_KEY } as Env;
      await next();
    });
    app.route('/api/server', serverRoutes);

    const ownerToken = signJwt({ sub: 'owner-1', role: 'user' }, JWT_KEY, 3600);
    const ownerHeaders = { Authorization: `Bearer ${ownerToken}` };

    // P0 #3: host bound to team-lost where intersection with user's effective teams is empty -> defaultTeamIds MUST be [] (not team-other!)
    const listRes = await app.request('/api/server', { headers: ownerHeaders });
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json() as { servers: Array<{ id: string; defaultCliControlTeamIds?: string[] }> };
    expect(listJson.servers.find((s) => s.id === 'host-bound')?.defaultCliControlTeamIds).toEqual([]);

    const getRes = await app.request('/api/server/host-bound/cli-control', { headers: ownerHeaders });
    expect(getRes.status).toBe(200);
    await expect(getRes.json()).resolves.toMatchObject({
      ok: true,
      enabled: true,
      teamIds: ['team-lost'],
      defaultTeamIds: [],
      hostHasBoundGroups: true,
    });

    // P0 #5: Revoking after losing group membership MUST succeed even when request carries stale teamIds,
    // scrubbing stale IDs instead of 403 blocking revocation, while enabling with an unauthorized team STILL rejects 403.
    const unauthorizedEnable = await app.request('/api/server/host-bound/cli-control', {
      method: 'PATCH',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, teamIds: ['team-lost'] }),
    });
    expect(unauthorizedEnable.status).toBe(403);

    // P0 #2: Cross-pod revocation over PG NOTIFY -> Pod A sees DB disable, publishes NOTIFY, Pod B delivers CLI_CONTROL_POLICY enabled:false to bridge
    const podANotifyCalls: Array<{ channel: string; payload: string }> = [];
    const origQuery = state.db.query.bind(state.db);
    vi.spyOn(state.db, 'query').mockImplementation(async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
      if (sql.includes('pg_notify')) {
        podANotifyCalls.push({ channel: String(params[0]), payload: String(params[1]) });
        return [] as T[];
      }
      return origQuery<T>(sql, params);
    });

    const deliveredFrames: string[] = [];
    const podB = new DaemonPodRebalancer({
      podId: () => 'pod-b',
      now: () => Date.now(),
      findBridge: (sid) => (sid === 'host-bound' ? {
        isFullDaemonConnected: () => true,
        rebalanceDaemonConnection: () => false,
        sendToDaemonLiveAsync: async (msg: string) => {
          deliveredFrames.push(msg);
          return true;
        },
      } : undefined),
      deliverCliControlPolicyPush: async (db, notification, findBridge) => {
        await deliverCliControlPolicyPushLocally(db, notification, findBridge);
      },
    });
    (podB as unknown as { fullDb: Database }).fullDb = state.db;

    const disableRes = await app.request('/api/server/host-bound/cli-control', {
      method: 'PATCH',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false, teamIds: ['team-lost'] }),
    });
    expect(disableRes.status).toBe(200);
    await expect(disableRes.json()).resolves.toMatchObject({
      ok: true,
      enabled: false,
      teamIds: [],
      defaultTeamIds: [],
      hostHasBoundGroups: true,
    });

    // Simulate PG NOTIFY from Pod A arriving at Pod B (with Pod A originPodId distinct from pod-b)
    const notifyPayload = JSON.stringify({
      originPodId: 'pod-a',
      ts: Date.now(),
      userId: 'owner-1',
      serverId: 'host-bound',
    });
    const handled = await podB.handleCliControlPolicyPayload(notifyPayload);
    expect(handled).toBe(true);
    expect(deliveredFrames).toHaveLength(1);
    expect(JSON.parse(deliveredFrames[0]!)).toEqual({
      type: DAEMON_COMMAND_TYPES.CLI_CONTROL_POLICY,
      enabled: false,
      sharedHost: false,
    });
  });

  it('never optimistically reports active across pods, disconnected bridges, or unacknowledged pushes until daemon confirms', async () => {
    const state = createMockDb();
    state.teams.set('team-1', { id: 'team-1', name: 'Ops' });
    state.teamMembers.push({ team_id: 'team-1', user_id: 'owner-1', role: 'owner' });
    state.addServer({
      id: 'host-reconfirm',
      user_id: 'owner-1',
      cli_control_enabled: true,
      cli_control_team_ids: ['team-1'],
      cli_control_runtime_status: 'unconfirmed',
    });
    state.machineGroups.push({ server_id: 'host-reconfirm', team_id: 'team-1' });

    // Cross-pod Pod A (no local WsBridge on Pod A) reading DB state hosted by Pod B:
    const origFind = WsBridge.find;
    vi.spyOn(WsBridge, 'find').mockReturnValue(undefined);

    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.env = { DB: state.db, JWT_SIGNING_KEY: JWT_KEY } as Env;
      await next();
    });
    app.route('/api/server', serverRoutes);

    const ownerToken = signJwt({ sub: 'owner-1', role: 'user' }, JWT_KEY, 3600);
    const ownerHeaders = { Authorization: `Bearer ${ownerToken}` };

    // 1. Cross-pod DB status = 'unconfirmed' (or 'disabled' / missing / server offline) MUST stay unconfirmed, NEVER 'active'!
    for (const dbStatus of ['unconfirmed', 'disabled', null] as const) {
      state.servers.get('host-reconfirm')!.cli_control_runtime_status = dbStatus;
      const getRes = await app.request('/api/server/host-reconfirm/cli-control', { headers: ownerHeaders });
      expect(getRes.status).toBe(200);
      await expect(getRes.json()).resolves.toMatchObject({ ok: true, enabled: true, runtimeStatus: 'unconfirmed' });

      const listRes = await app.request('/api/server', { headers: ownerHeaders });
      const listBody = await listRes.json() as { servers: Array<{ id: string; cliControlRuntimeStatus?: string }> };
      expect(listBody.servers.find((s) => s.id === 'host-reconfirm')?.cliControlRuntimeStatus).toBe('unconfirmed');
    }

    // Cross-pod 'stale' reported by Pod B's daemon stays 'stale' (never turned into 'active')
    state.servers.get('host-reconfirm')!.cli_control_runtime_status = 'stale';
    await expect((await app.request('/api/server/host-reconfirm/cli-control', { headers: ownerHeaders })).json())
      .resolves.toMatchObject({ ok: true, enabled: true, runtimeStatus: 'stale' });

    // Offline server cannot hold 'active' even if persisted status was previously 'active'
    state.servers.get('host-reconfirm')!.cli_control_runtime_status = 'active';
    state.servers.get('host-reconfirm')!.status = 'offline';
    await expect((await app.request('/api/server/host-reconfirm/cli-control', { headers: ownerHeaders })).json())
      .resolves.toMatchObject({ ok: true, enabled: true, runtimeStatus: 'unconfirmed' });
    state.servers.get('host-reconfirm')!.status = 'online';

    // 2. Local bridge that sent CLI_CONTROL_POLICY MUST NOT prematurely report 'active' before daemon confirms!
    let bridgeStatus: 'disabled' | 'active' | 'stale' | 'unconfirmed' | null = 'unconfirmed';
    let bridgeConnected = true;
    const sentFrames: string[] = [];
    const mockBridge = {
      isDaemonConnected: () => bridgeConnected,
      isFullDaemonConnected: () => bridgeConnected,
      getLastHeartbeatAt: () => 0,
      getCliControlRuntimeStatus: () => bridgeStatus,
      setCliControlRuntimeStatus: (status: 'disabled' | 'active' | 'stale' | 'unconfirmed' | null) => {
        bridgeStatus = status;
      },
      sendToDaemonLiveAsync: async (msg: string) => {
        sentFrames.push(msg);
        return true;
      },
      sendToDaemon: (msg: string) => {
        sentFrames.push(msg);
        return true;
      },
    };
    vi.spyOn(WsBridge, 'find').mockImplementation((id: string) => (id === 'host-reconfirm' ? mockBridge as never : origFind(id)));

    const patchRes = await app.request('/api/server/host-reconfirm/cli-control', {
      method: 'PATCH',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, teamIds: ['team-1'] }),
    });
    expect(patchRes.status).toBe(200);
    // Daemon has NOT sent DAEMON_MSG.CLI_CONTROL_STATUS 'active' yet -> PATCH MUST stay unconfirmed!
    await expect(patchRes.json()).resolves.toMatchObject({
      ok: true,
      enabled: true,
      runtimeStatus: 'unconfirmed',
    });
    expect(sentFrames.map((f) => JSON.parse(f))).toContainEqual({
      type: DAEMON_COMMAND_TYPES.CLI_CONTROL_POLICY,
      enabled: true,
      sharedHost: false,
    });

    // If bridge has null (missing status) or disconnected -> conservative 'unconfirmed'
    bridgeStatus = null;
    await expect((await app.request('/api/server/host-reconfirm/cli-control', { headers: ownerHeaders })).json())
      .resolves.toMatchObject({ ok: true, enabled: true, runtimeStatus: 'unconfirmed' });
    bridgeStatus = 'active';
    bridgeConnected = false;
    await expect((await app.request('/api/server/host-reconfirm/cli-control', { headers: ownerHeaders })).json())
      .resolves.toMatchObject({ ok: true, enabled: true, runtimeStatus: 'unconfirmed' });

    // Once Pod B's WsBridge persists daemon confirmation ('active') into PG DB, cross-pod Pod A reflects 'active'!
    bridgeConnected = true;
    vi.spyOn(WsBridge, 'find').mockReturnValue(undefined);
    await state.db.execute(
      `UPDATE servers SET cli_control_runtime_status = CASE WHEN COALESCE(cli_control_enabled, FALSE) THEN $2 ELSE 'disabled' END WHERE id = $1`,
      ['host-reconfirm', 'active'],
    );
    await expect((await app.request('/api/server/host-reconfirm/cli-control', { headers: ownerHeaders })).json())
      .resolves.toMatchObject({ ok: true, enabled: true, runtimeStatus: 'active' });
  });

  it('syncs accurate sharedHost across /cli-control/daemon, share changes, and group membership pushes without polluting cli_control_enabled', async () => {
    const state = createMockDb();
    state.teams.set('team-ext', { id: 'team-ext', name: 'Shared Team' });
    state.teamMembers.push(
      { team_id: 'team-ext', user_id: 'owner-1', role: 'owner' },
      { team_id: 'team-ext', user_id: 'teammate-1', role: 'member' },
    );
    state.addServer({ id: 'host-dyn', user_id: 'owner-1', cli_control_enabled: false, cli_control_runtime_status: 'disabled' });

    const pushedFrames: Array<Record<string, unknown>> = [];
    const bridge = WsBridge.get('host-dyn');
    let bridgeStatus: 'disabled' | 'active' | 'stale' | 'unconfirmed' | null = 'disabled';
    (bridge as unknown as {
      isDaemonConnected: () => boolean;
      getCliControlRuntimeStatus: () => 'disabled' | 'active' | 'stale' | 'unconfirmed' | null;
      setCliControlRuntimeStatus: (s: 'disabled' | 'active' | 'stale' | 'unconfirmed' | null) => void;
      sendToDaemon: (m: string) => boolean;
    }).isDaemonConnected = () => true;
    (bridge as unknown as { getCliControlRuntimeStatus: () => 'disabled' | 'active' | 'stale' | 'unconfirmed' | null }).getCliControlRuntimeStatus = () => bridgeStatus;
    (bridge as unknown as { setCliControlRuntimeStatus: (s: 'disabled' | 'active' | 'stale' | 'unconfirmed' | null) => void }).setCliControlRuntimeStatus = (s) => {
      bridgeStatus = s;
    };
    (bridge as unknown as { sendToDaemon: (m: string) => boolean }).sendToDaemon = (msg) => {
      pushedFrames.push(JSON.parse(msg) as Record<string, unknown>);
      return true;
    };

    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.env = { DB: state.db, JWT_SIGNING_KEY: JWT_KEY } as Env;
      await next();
    });
    app.route('/api/server', serverRoutes);

    // 1. Private unshared host: enabled=false, sharedHost=false, UI runtimeStatus remains 'disabled'
    const getPrivateDaemon = await app.request('/api/server/host-dyn/cli-control/daemon', {
      method: 'GET',
      headers: daemonHeaders('host-dyn', 'tok-host-dyn'),
    });
    expect(getPrivateDaemon.status).toBe(200);
    await expect(getPrivateDaemon.json()).resolves.toEqual({
      ok: true,
      serverId: 'host-dyn',
      enabled: false,
      sharedHost: false,
      personalSharesPresent: false,
    });

    // 2. Host is shared directly (server_shares created) -> live sync pushes sharedHost=true while enabled stays false!
    state.serverShares.push({
      server_id: 'host-dyn',
      target_user_id: 'outsider-1',
      role: 'participant',
      exec_granted: false,
      revoked_at: null,
      expires_at: null,
    });
    await syncServerCliControlPolicyLive(state.db, 'host-dyn');
    expect(pushedFrames.at(-1)).toEqual({
      type: DAEMON_COMMAND_TYPES.CLI_CONTROL_POLICY,
      enabled: false,
      sharedHost: true,
    });
    expect(bridgeStatus).toBe('disabled');
    const getSharedDaemon = await app.request('/api/server/host-dyn/cli-control/daemon', {
      method: 'GET',
      headers: daemonHeaders('host-dyn', 'tok-host-dyn'),
    });
    await expect(getSharedDaemon.json()).resolves.toEqual({
      ok: true,
      serverId: 'host-dyn',
      enabled: false,
      sharedHost: true,
      personalSharesPresent: true,
    });

    // 3. Direct share revoked -> live sync pushes sharedHost=false again
    state.serverShares[0]!.revoked_at = Date.now();
    await syncServerCliControlPolicyLive(state.db, 'host-dyn');
    expect(pushedFrames.at(-1)).toEqual({
      type: DAEMON_COMMAND_TYPES.CLI_CONTROL_POLICY,
      enabled: false,
      sharedHost: false,
    });

    // 4. Machine joined team with non-owner member -> syncTeamMachineGroupsCliControlPolicyLive pushes sharedHost=true!
    state.machineGroups.push({ server_id: 'host-dyn', team_id: 'team-ext' });
    await syncTeamMachineGroupsCliControlPolicyLive(state.db, 'team-ext');
    expect(pushedFrames.at(-1)).toEqual({
      type: DAEMON_COMMAND_TYPES.CLI_CONTROL_POLICY,
      enabled: false,
      sharedHost: true,
    });

    const getTeamOnlyDaemon = await app.request('/api/server/host-dyn/cli-control/daemon', {
      method: 'GET',
      headers: daemonHeaders('host-dyn', 'tok-host-dyn'),
    });
    expect(getTeamOnlyDaemon.status).toBe(200);
    await expect(getTeamOnlyDaemon.json()).resolves.toEqual({
      ok: true,
      serverId: 'host-dyn',
      enabled: false,
      sharedHost: true,
      personalSharesPresent: false,
    });

    // Owner UI cli-control toggle state remained unpolluted (enabled:false, runtimeStatus:'disabled')
    const uiRes = await app.request('/api/server/host-dyn/cli-control', {
      headers: webHeaders('owner-1'),
    });
    expect(uiRes.status).toBe(200);
    await expect(uiRes.json()).resolves.toMatchObject({
      ok: true,
      enabled: false,
      runtimeStatus: 'disabled',
    });
  });

  it('supports optional enterprise boundary and unrestricted CLI host hooks without weakening personal share isolation', async () => {
    const state = createMockDb();
    state.teams.set('team-ent-a', { id: 'team-ent-a', name: 'Enterprise Dept A' });
    state.teams.set('team-ent-b', { id: 'team-ent-b', name: 'Enterprise Dept B' });
    state.teams.set('team-personal', { id: 'team-personal', name: 'Personal Team' });
    state.teamMembers.push(
      { team_id: 'team-ent-a', user_id: 'owner-1', role: 'admin' },
      { team_id: 'team-ent-a', user_id: 'teammate-1', role: 'member' },
      { team_id: 'team-ent-b', user_id: 'owner-1', role: 'member' },
      { team_id: 'team-personal', user_id: 'owner-1', role: 'admin' },
      { team_id: 'team-personal', user_id: 'outsider-1', role: 'member' },
    );

    const host = state.addServer({
      id: 'host-ent',
      user_id: 'owner-1',
      cli_control_enabled: true,
      cli_control_team_ids: ['team-ent-a'], // Narrow configured subset must not crop unrestricted enterprise host
    });
    state.addServer({
      id: 'ctl-ent-b',
      user_id: 'teammate-1',
      node_role: NODE_ROLE.CONTROLLED,
      node_id: '9200000001',
      exec_enabled: true,
    });
    state.addServer({
      id: 'ctl-priv',
      user_id: 'owner-1',
      node_role: NODE_ROLE.CONTROLLED,
      node_id: '9200000002',
      exec_enabled: true,
    });
    state.machineGroups.push(
      { server_id: 'host-ent', team_id: 'team-ent-a' },
      { server_id: 'ctl-ent-b', team_id: 'team-ent-b' },
    );

    const hostDeps = buildEnterpriseHostDeps();
    expect(typeof hostDeps.syncServerCliControlPolicyLive).toBe('function');
    expect(typeof hostDeps.syncTeamMachineGroupsCliControlPolicyLive).toBe('function');

    try {
      // Without hooks: enterprise group with non-owner makes host shared and narrow teamIds crops ctl-ent-b and ctl-priv
      expect(await isSharedOrContributedServer(state.db, 'host-ent')).toBe(true);
      const plainPolicy = await resolveHostCliControlPolicy(state.db, {
        sourceServerId: 'host-ent',
        sourceOwnerUserId: 'owner-1',
        authorityKind: 'absent',
      });
      expect(plainPolicy).toMatchObject({
        enabled: true,
        mode: 'teams',
        authorizedTeamIds: ['team-ent-a'],
      });
      if (plainPolicy.enabled) {
        expect(await isControlledTargetWithinHostCliControlPolicy(state.db, plainPolicy, 'ctl-ent-b')).toBe(false);
        expect(await isControlledTargetWithinHostCliControlPolicy(state.db, plainPolicy, 'ctl-priv')).toBe(false);
      }

      // With optional enterprise stub hooks: enterprise groups do not mark host personally shared,
      // and unrestricted enterprise host retains owner private + ALL effective team permissions.
      __setLoadedEnterpriseServerPluginForTests({
        name: 'stub-enterprise-cli',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 100 },
        registerRoutes: () => {},
        filterPersonalShareBoundaryTeamIds: async (_db, _serverId, teamIds) =>
          teamIds.filter((tid) => !tid.startsWith('team-ent-')),
        isEnterpriseUnrestrictedCliHost: async (_db, ctx) => ctx.serverId === 'host-ent',
      });

      expect(await isSharedOrContributedServer(state.db, 'host-ent')).toBe(false);
      const entPolicy = await resolveHostCliControlPolicy(state.db, {
        sourceServerId: 'host-ent',
        sourceOwnerUserId: 'owner-1',
        authorityKind: 'absent',
      });
      expect(entPolicy).toMatchObject({
        enabled: true,
        mode: 'owner_and_teams',
        authorizedTeamIds: ['team-ent-a', 'team-ent-b', 'team-personal'],
      });
      if (entPolicy.enabled) {
        expect(await isControlledTargetWithinHostCliControlPolicy(state.db, entPolicy, 'ctl-ent-b')).toBe(true);
        expect(await isControlledTargetWithinHostCliControlPolicy(state.db, entPolicy, 'ctl-priv')).toBe(true);
      }
      const entAdmit = await admitMachineAction(state.db, {
        token: undefined,
        signingKey: JWT_KEY,
        authenticatedSourceServerId: 'host-ent',
        sourceOwnerUserId: 'owner-1',
        targetServerId: 'ctl-ent-b',
        action: MACHINE_ACTION.EXEC,
        now: Date.now(),
      });
      expect(entAdmit).toMatchObject({ ok: true, cliControlBypassRateLimit: true });

      // Adding a personal non-enterprise group or direct server share immediately restores strict shared isolation!
      state.machineGroups.push({ server_id: 'host-ent', team_id: 'team-personal' });
      invalidateMachineAdmissionCache(state.db, { serverId: 'host-ent', reason: 'machine_group' });
      expect(await isSharedOrContributedServer(state.db, 'host-ent')).toBe(true);
      const mixedPersonalPolicy = await resolveHostCliControlPolicy(state.db, {
        sourceServerId: 'host-ent',
        sourceOwnerUserId: 'owner-1',
        authorityKind: 'absent',
      });
      expect(mixedPersonalPolicy).toMatchObject({
        enabled: true,
        mode: 'teams',
        authorizedTeamIds: ['team-ent-a'],
      });
      state.machineGroups.pop();
      invalidateMachineAdmissionCache(state.db, { serverId: 'host-ent', reason: 'machine_group' });

      state.serverShares.push({
        server_id: 'host-ent',
        target_user_id: 'outsider-1',
        role: 'participant',
        exec_granted: false,
        revoked_at: null,
        expires_at: null,
      });
      invalidateMachineAdmissionCache(state.db, { serverId: 'host-ent', reason: 'share' });
      expect(await isSharedOrContributedServer(state.db, 'host-ent')).toBe(true);
      const directSharedPolicy = await resolveHostCliControlPolicy(state.db, {
        sourceServerId: 'host-ent',
        sourceOwnerUserId: 'owner-1',
        authorityKind: 'absent',
      });
      expect(directSharedPolicy).toMatchObject({
        enabled: true,
        mode: 'teams',
        authorizedTeamIds: ['team-ent-a'],
      });

      // Shared participant turn still never inherits host CLI control even on enterprise host!
      state.serverShares.length = 0;
      const partPolicy = await resolveHostCliControlPolicy(state.db, {
        sourceServerId: 'host-ent',
        sourceOwnerUserId: 'owner-1',
        authorityKind: 'participant',
      });
      expect(partPolicy).toEqual({ enabled: false });
      expect(host.id).toBe('host-ent');
    } finally {
      __setLoadedEnterpriseServerPluginForTests(null);
    }
  });

  it('defaults cli_control_auto_unlock_enabled to false, gates PATCH/GET/audit/reset, and enforces isHostCliControlAutoUnlockEnabled boundaries', async () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const migrationSql = readFileSync(
      resolve(testDir, '../src/db/migrations/154_server_cli_control_auto_unlock.sql'),
      'utf8',
    );
    expect(migrationSql).toContain('ALTER TABLE servers ADD COLUMN IF NOT EXISTS cli_control_auto_unlock_enabled BOOLEAN NOT NULL DEFAULT FALSE;');

    const state = createMockDb();
    state.teams.set('team-a', { id: 'team-a', name: 'Team A' });
    state.teamMembers.push({ team_id: 'team-a', user_id: 'owner-1', role: 'owner' });
    // Existing host already upgraded with cli_control_enabled=true MUST still default autoUnlock to false.
    state.addServer({
      id: 'host-upgraded',
      user_id: 'owner-1',
      cli_control_enabled: true,
      cli_control_auto_unlock_enabled: false,
      cli_control_team_ids: ['team-a'],
      cli_control_runtime_status: 'active',
    });
    state.addServer({
      id: 'ctl-node',
      user_id: 'owner-1',
      node_role: NODE_ROLE.CONTROLLED,
      node_id: '9000000099',
      cli_control_enabled: true,
      cli_control_auto_unlock_enabled: true,
    });

    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.env = { DB: state.db, JWT_SIGNING_KEY: JWT_KEY } as Env;
      await next();
    });
    app.route('/api/server', serverRoutes);

    // 1. Upgraded host reads false across GET /api/server, GET /:id/cli-control, and authoritative helper
    const listBefore = await app.request('/api/server', { headers: webHeaders('owner-1') });
    expect(listBefore.status).toBe(200);
    await expect(listBefore.json()).resolves.toMatchObject({
      servers: [{ id: 'host-upgraded', cliControlEnabled: true, cliControlAutoUnlockEnabled: false }],
    });
    const getBefore = await app.request('/api/server/host-upgraded/cli-control', { headers: webHeaders('owner-1') });
    expect(getBefore.status).toBe(200);
    await expect(getBefore.json()).resolves.toMatchObject({ enabled: true, autoUnlockEnabled: false });
    expect(await isHostCliControlAutoUnlockEnabled(state.db, 'host-upgraded')).toBe(false);

    // 2. Non-owner & daemon token are refused 403 when updating autoUnlockEnabled
    const outsiderPatch = await app.request('/api/server/host-upgraded/cli-control', {
      method: 'PATCH',
      headers: webHeaders('outsider-1'),
      body: JSON.stringify({ enabled: true, autoUnlockEnabled: true }),
    });
    expect(outsiderPatch.status).toBe(403);
    const daemonPatch = await app.request('/api/server/host-upgraded/cli-control', {
      method: 'PATCH',
      headers: daemonHeaders('host-upgraded', 'tok-host-upgraded'),
      body: JSON.stringify({ enabled: true, autoUnlockEnabled: true }),
    });
    expect(daemonPatch.status).toBe(403);

    // 3. Contradictory { enabled: false, autoUnlockEnabled: true } returns 400 invalid_body without mutating state
    const badCombo = await app.request('/api/server/host-upgraded/cli-control', {
      method: 'PATCH',
      headers: webHeaders('owner-1'),
      body: JSON.stringify({ enabled: false, autoUnlockEnabled: true }),
    });
    expect(badCombo.status).toBe(400);
    expect(state.servers.get('host-upgraded')!.cli_control_enabled).toBe(true);

    // 4. Owner enables autoUnlockEnabled -> persists, audits, and returns true across API & helper
    const enableUnlock = await app.request('/api/server/host-upgraded/cli-control', {
      method: 'PATCH',
      headers: webHeaders('owner-1'),
      body: JSON.stringify({ enabled: true, autoUnlockEnabled: true }),
    });
    expect(enableUnlock.status).toBe(200);
    await expect(enableUnlock.json()).resolves.toMatchObject({ enabled: true, autoUnlockEnabled: true, teamIds: ['team-a'] });
    expect(state.auditLogs.at(-1)?.action).toBe('server.cli_control.update');
    expect(JSON.parse(String(state.auditLogs.at(-1)?.details))).toEqual({
      enabled: true,
      teamIds: ['team-a'],
      autoUnlockEnabled: true,
    });
    expect(await isHostCliControlAutoUnlockEnabled(state.db, 'host-upgraded')).toBe(true);

    const listEnabled = await app.request('/api/server', { headers: webHeaders('owner-1') });
    await expect(listEnabled.json()).resolves.toMatchObject({
      servers: [{ id: 'host-upgraded', cliControlEnabled: true, cliControlAutoUnlockEnabled: true }],
    });

    // 5. Updating groups without autoUnlockEnabled (legacy client compat) preserves enabled autoUnlock=true
    const teamEditCompat = await app.request('/api/server/host-upgraded/cli-control', {
      method: 'PATCH',
      headers: webHeaders('owner-1'),
      body: JSON.stringify({ enabled: true, teamIds: ['team-a'] }),
    });
    expect(teamEditCompat.status).toBe(200);
    await expect(teamEditCompat.json()).resolves.toMatchObject({ enabled: true, autoUnlockEnabled: true });

    // 6. Disabling CLI control resets cli_control_auto_unlock_enabled = false; re-enabling without field stays false!
    const disableRes = await app.request('/api/server/host-upgraded/cli-control', {
      method: 'PATCH',
      headers: webHeaders('owner-1'),
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableRes.status).toBe(200);
    await expect(disableRes.json()).resolves.toMatchObject({ enabled: false, autoUnlockEnabled: false });
    expect(state.servers.get('host-upgraded')!.cli_control_auto_unlock_enabled).toBe(false);
    expect(await isHostCliControlAutoUnlockEnabled(state.db, 'host-upgraded')).toBe(false);

    const reEnableRes = await app.request('/api/server/host-upgraded/cli-control', {
      method: 'PATCH',
      headers: webHeaders('owner-1'),
      body: JSON.stringify({ enabled: true }),
    });
    expect(reEnableRes.status).toBe(200);
    await expect(reEnableRes.json()).resolves.toMatchObject({ enabled: true, autoUnlockEnabled: false });

    // 7. Authoritative helper edge bounds: controlled node, revoked host, cli_control_enabled=false, blank id
    expect(await isHostCliControlAutoUnlockEnabled(state.db, 'ctl-node')).toBe(false);
    expect(await isHostCliControlAutoUnlockEnabled(state.db, '')).toBe(false);
    expect(await isHostCliControlAutoUnlockEnabled(state.db, null)).toBe(false);

    const host = state.servers.get('host-upgraded')!;
    host.cli_control_auto_unlock_enabled = true;
    host.cli_control_enabled = false; // even if stale true in DB, disabled host fails closed
    expect(await isHostCliControlAutoUnlockEnabled(state.db, 'host-upgraded')).toBe(false);

    host.cli_control_enabled = true;
    expect(await isHostCliControlAutoUnlockEnabled(state.db, 'host-upgraded')).toBe(true);
    host.revoked_at = Date.now();
    expect(await isHostCliControlAutoUnlockEnabled(state.db, 'host-upgraded')).toBe(false);
  });

  it('prevents concurrent PATCH /:id/cli-control interleaving from resurrecting revoked/disabled auto-unlock or losing new grants', async () => {
    const state = createMockDb();
    state.teams.set('team-a', { id: 'team-a', name: 'Team A' });
    state.teams.set('team-b', { id: 'team-b', name: 'Team B' });
    state.teamMembers.push(
      { team_id: 'team-a', user_id: 'owner-1', role: 'owner' },
      { team_id: 'team-b', user_id: 'owner-1', role: 'owner' },
    );
    state.addServer({
      id: 'host-race',
      user_id: 'owner-1',
      cli_control_enabled: true,
      cli_control_auto_unlock_enabled: true,
      cli_control_team_ids: ['team-a'],
      cli_control_runtime_status: 'active',
    });

    // Wrap db.query so the first team-only PATCH pauses after reading old ctx (enabled=true, autoUnlock=true),
    // letting a concurrent revoke/disable/grant PATCH commit first!
    let holdFirstMachineGroupsRead = false;
    let releaseFirstRead: (() => void) | null = null;
    let firstReadPaused: Promise<void> | null = null;
    let markFirstReadPaused: (() => void) | null = null;
    const origQuery = state.db.query.bind(state.db);
    const wrappedDb = {
      ...state.db,
      queryOne: state.db.queryOne.bind(state.db),
      execute: state.db.execute.bind(state.db),
      async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
        const res = await origQuery<T>(sql, params);
        if (holdFirstMachineGroupsRead && sql.includes('FROM machine_groups WHERE server_id = $1')) {
          holdFirstMachineGroupsRead = false;
          markFirstReadPaused?.();
          await new Promise<void>((r) => { releaseFirstRead = r; });
        }
        return res;
      },
    } as unknown as Database;

    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.env = { DB: wrappedDb, JWT_SIGNING_KEY: JWT_KEY } as Env;
      await next();
    });
    app.route('/api/server', serverRoutes);

    // Case A: Request A (team edit without autoUnlockEnabled) reads old autoUnlock=true;
    // concurrent Request B revokes autoUnlock=false first -> A MUST NOT resurrect true!
    firstReadPaused = new Promise<void>((r) => { markFirstReadPaused = r; });
    holdFirstMachineGroupsRead = true;
    const reqAPromise = app.request('/api/server/host-race/cli-control', {
      method: 'PATCH',
      headers: webHeaders('owner-1'),
      body: JSON.stringify({ enabled: true, teamIds: ['team-a', 'team-b'] }),
    });
    await firstReadPaused;

    const reqBRevoke = await app.request('/api/server/host-race/cli-control', {
      method: 'PATCH',
      headers: webHeaders('owner-1'),
      body: JSON.stringify({ enabled: true, autoUnlockEnabled: false }),
    });
    expect(reqBRevoke.status).toBe(200);
    await expect(reqBRevoke.json()).resolves.toMatchObject({ enabled: true, autoUnlockEnabled: false });

    releaseFirstRead!();
    const resA = await reqAPromise;
    expect(resA.status).toBe(200);
    await expect(resA.json()).resolves.toMatchObject({
      enabled: true,
      autoUnlockEnabled: false,
      teamIds: ['team-a', 'team-b'],
    });
    expect(state.servers.get('host-race')!.cli_control_auto_unlock_enabled).toBe(false);
    expect(await isHostCliControlAutoUnlockEnabled(state.db, 'host-race')).toBe(false);
    expect(JSON.parse(String(state.auditLogs.at(-1)?.details))).toMatchObject({ autoUnlockEnabled: false, teamIds: ['team-a', 'team-b'] });

    // Case B: Host has autoUnlock=true; Request C (team edit without autoUnlockEnabled) pauses on old ctx,
    // concurrent Request D disables CLI control (enabled=false) first -> C re-enabling MUST keep autoUnlock=false!
    state.servers.get('host-race')!.cli_control_enabled = true;
    state.servers.get('host-race')!.cli_control_auto_unlock_enabled = true;
    firstReadPaused = new Promise<void>((r) => { markFirstReadPaused = r; });
    holdFirstMachineGroupsRead = true;
    const reqCPromise = app.request('/api/server/host-race/cli-control', {
      method: 'PATCH',
      headers: webHeaders('owner-1'),
      body: JSON.stringify({ enabled: true, teamIds: ['team-a'] }),
    });
    await firstReadPaused;

    const reqDDisable = await app.request('/api/server/host-race/cli-control', {
      method: 'PATCH',
      headers: webHeaders('owner-1'),
      body: JSON.stringify({ enabled: false }),
    });
    expect(reqDDisable.status).toBe(200);
    await expect(reqDDisable.json()).resolves.toMatchObject({ enabled: false, autoUnlockEnabled: false });

    releaseFirstRead!();
    const resC = await reqCPromise;
    expect(resC.status).toBe(200);
    await expect(resC.json()).resolves.toMatchObject({ enabled: true, autoUnlockEnabled: false, teamIds: ['team-a'] });
    expect(state.servers.get('host-race')!.cli_control_auto_unlock_enabled).toBe(false);
    expect(await isHostCliControlAutoUnlockEnabled(state.db, 'host-race')).toBe(false);

    // Case C (reverse direction): Host starts with autoUnlock=false; Request E (team edit without autoUnlockEnabled)
    // reads false and pauses; Request F explicitly enables autoUnlock=true -> E MUST preserve true instead of wiping it!
    firstReadPaused = new Promise<void>((r) => { markFirstReadPaused = r; });
    holdFirstMachineGroupsRead = true;
    const reqEPromise = app.request('/api/server/host-race/cli-control', {
      method: 'PATCH',
      headers: webHeaders('owner-1'),
      body: JSON.stringify({ enabled: true, teamIds: ['team-b'] }),
    });
    await firstReadPaused;

    const reqFGrant = await app.request('/api/server/host-race/cli-control', {
      method: 'PATCH',
      headers: webHeaders('owner-1'),
      body: JSON.stringify({ enabled: true, autoUnlockEnabled: true }),
    });
    expect(reqFGrant.status).toBe(200);
    await expect(reqFGrant.json()).resolves.toMatchObject({ enabled: true, autoUnlockEnabled: true });

    releaseFirstRead!();
    const resE = await reqEPromise;
    expect(resE.status).toBe(200);
    await expect(resE.json()).resolves.toMatchObject({ enabled: true, autoUnlockEnabled: true, teamIds: ['team-b'] });
    expect(state.servers.get('host-race')!.cli_control_auto_unlock_enabled).toBe(true);
    expect(await isHostCliControlAutoUnlockEnabled(state.db, 'host-race')).toBe(true);
  });

  it('refuses daemon credentials explicitly on GET /api/server and omits cliControl fields for non-owner viewers', async () => {
    const state = createMockDb();
    state.teams.set('team-share', { id: 'team-share', name: 'Shared Team' });
    state.teamMembers.push(
      { team_id: 'team-share', user_id: 'owner-1', role: 'owner' },
      { team_id: 'team-share', user_id: 'teammate-1', role: 'member' },
    );
    state.addServer({
      id: 'host-shared-list',
      user_id: 'owner-1',
      cli_control_enabled: true,
      cli_control_auto_unlock_enabled: true,
      cli_control_team_ids: ['team-share'],
      cli_control_runtime_status: 'active',
    });
    state.machineGroups.push({ server_id: 'host-shared-list', team_id: 'team-share' });

    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.env = { DB: state.db, JWT_SIGNING_KEY: JWT_KEY } as Env;
      await next();
    });
    app.route('/api/server', serverRoutes);

    // Even with an app that bypasses global daemon-route pre-filter, requireAuth({ refuseDaemonCredential: true }) rejects daemon tokens
    const daemonListRes = await app.request('/api/server', {
      method: 'GET',
      headers: daemonHeaders('host-shared-list', 'tok-host-shared-list'),
    });
    expect(daemonListRes.status).toBe(403);
    const daemonListBody = await daemonListRes.json() as { error?: string; reason?: string };
    expect(daemonListBody.error).toBe('forbidden');
    expect(['daemon_token_route_not_allowed', DAEMON_CREDENTIAL_REFUSAL]).toContain(daemonListBody.reason ?? daemonListBody.error);

    // Teammate receives server entry (isOwner: false) WITHOUT any cliControl* fields
    const teammateListRes = await app.request('/api/server', {
      method: 'GET',
      headers: webHeaders('teammate-1'),
    });
    expect(teammateListRes.status).toBe(200);
    const teammateBody = await teammateListRes.json() as { servers: Array<Record<string, unknown>> };
    const sharedSrv = teammateBody.servers.find((s) => s.id === 'host-shared-list');
    expect(sharedSrv).toBeDefined();
    expect(sharedSrv!.isOwner).toBe(false);
    expect(sharedSrv!).not.toHaveProperty('cliControlEnabled');
    expect(sharedSrv!).not.toHaveProperty('cliControlAutoUnlockEnabled');
    expect(sharedSrv!).not.toHaveProperty('cliControlTeamIds');
    expect(sharedSrv!).not.toHaveProperty('cliControlRuntimeStatus');

    // Owner receives full cliControl* fields
    const ownerListRes = await app.request('/api/server', {
      method: 'GET',
      headers: webHeaders('owner-1'),
    });
    expect(ownerListRes.status).toBe(200);
    const ownerBody = await ownerListRes.json() as { servers: Array<Record<string, unknown>> };
    expect(ownerBody.servers.find((s) => s.id === 'host-shared-list')).toMatchObject({
      isOwner: true,
      cliControlEnabled: true,
      cliControlAutoUnlockEnabled: true,
    });
  });

  it('does not clobber a concurrent explicit teamIds update when stale teamIds cleanup races with an autoUnlockEnabled-only PATCH', async () => {
    const state = createMockDb();
    state.teams.set('team-a', { id: 'team-a', name: 'Team A' });
    state.teamMembers.push({ team_id: 'team-a', user_id: 'owner-1', role: 'owner' });
    state.addServer({
      id: 'host-stale-race',
      user_id: 'owner-1',
      cli_control_enabled: true,
      cli_control_auto_unlock_enabled: false,
      cli_control_team_ids: ['team-a', 'team-stale'],
      cli_control_runtime_status: 'active',
    });
    state.machineGroups.push({ server_id: 'host-stale-race', team_id: 'team-a' });

    let pauseFirstUpdate = true;
    let firstUpdateEntered!: () => void;
    const firstUpdateEnteredPromise = new Promise<void>((resolve) => {
      firstUpdateEntered = resolve;
    });
    let releaseFirstUpdate!: () => void;
    const releaseFirstUpdatePromise = new Promise<void>((resolve) => {
      releaseFirstUpdate = resolve;
    });

    const origQueryOne = state.db.queryOne.bind(state.db);
    state.db.queryOne = async <T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null> => {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('UPDATE servers SET cli_control_enabled = $2') && pauseFirstUpdate) {
        pauseFirstUpdate = false;
        firstUpdateEntered();
        await releaseFirstUpdatePromise;
      }
      return origQueryOne<T>(sql, params);
    };

    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.env = { DB: state.db, JWT_SIGNING_KEY: JWT_KEY } as Env;
      await next();
    });
    app.route('/api/server', serverRoutes);

    // Request 1: autoUnlock-only PATCH while DB still has ['team-a', 'team-stale']
    const req1Promise = app.request('/api/server/host-stale-race/cli-control', {
      method: 'PATCH',
      headers: { ...webHeaders('owner-1'), 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true, autoUnlockEnabled: true }),
    });
    await firstUpdateEnteredPromise;

    // Request 2 commits explicit teamIds: [] while Request 1 is paused before UPDATE
    const req2Res = await app.request('/api/server/host-stale-race/cli-control', {
      method: 'PATCH',
      headers: { ...webHeaders('owner-1'), 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true, teamIds: [] }),
    });
    expect(req2Res.status).toBe(200);
    await expect(req2Res.json()).resolves.toMatchObject({ enabled: true, teamIds: [] });

    // Resume Request 1: IS NOT DISTINCT FROM check prevents restoring ['team-a'] over []
    releaseFirstUpdate();
    const req1Res = await req1Promise;
    expect(req1Res.status).toBe(200);
    await expect(req1Res.json()).resolves.toMatchObject({
      enabled: true,
      autoUnlockEnabled: true,
      teamIds: [],
    });
    expect(state.servers.get('host-stale-race')!.cli_control_team_ids).toEqual([]);
    expect(state.servers.get('host-stale-race')!.cli_control_auto_unlock_enabled).toBe(true);
    const req1Audit = state.auditLogs[state.auditLogs.length - 1];
    expect(JSON.parse(String(req1Audit?.details ?? '{}'))).toMatchObject({ autoUnlockEnabled: true, teamIds: [] });
  });

  it('still sanitizes stale teamIds on autoUnlockEnabled-only PATCH when no concurrent teamIds change occurred', async () => {
    const state = createMockDb();
    state.teams.set('team-a', { id: 'team-a', name: 'Team A' });
    state.teamMembers.push({ team_id: 'team-a', user_id: 'owner-1', role: 'owner' });
    state.addServer({
      id: 'host-stale-clean',
      user_id: 'owner-1',
      cli_control_enabled: true,
      cli_control_auto_unlock_enabled: false,
      cli_control_team_ids: ['team-a', 'team-stale'],
      cli_control_runtime_status: 'active',
    });
    state.machineGroups.push({ server_id: 'host-stale-clean', team_id: 'team-a' });

    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.env = { DB: state.db, JWT_SIGNING_KEY: JWT_KEY } as Env;
      await next();
    });
    app.route('/api/server', serverRoutes);

    const res = await app.request('/api/server/host-stale-clean/cli-control', {
      method: 'PATCH',
      headers: { ...webHeaders('owner-1'), 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true, autoUnlockEnabled: true }),
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      enabled: true,
      autoUnlockEnabled: true,
      teamIds: ['team-a'],
    });
    expect(state.servers.get('host-stale-clean')!.cli_control_team_ids).toEqual(['team-a']);
  });
});
