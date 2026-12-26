import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MACHINE_ACTION, MACHINE_DENIAL_REASON } from '../../shared/machine-access-policy.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import {
  AUTHORITY_DENIAL_HEADER,
  SHARED_MACHINE_AUTHORITY_HEADER,
  TURN_AUTHORITY_INVALIDATED_REASON,
} from '../../shared/shared-machine-authority.js';
import { USER_STATUS } from '../../shared/user-status.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { createMachineExecRoutes, type ExecIntentStore } from '../src/routes/machine-exec.js';
import { machinesRoutes } from '../src/routes/machines.js';
import { serverRoutes } from '../src/routes/server.js';
import { teamRoutes } from '../src/routes/team.js';
import { sessionMgmtRoutes } from '../src/routes/session-mgmt.js';
import { resolveAuthOutcomeFresh, resolveAuth, resolveAuthCached } from '../src/security/authorization.js';
import { resetMachineActionGateForTests } from '../src/security/machine-action-gate.js';
import { signJwt } from '../src/security/crypto.js';
import * as auditModule from '../src/security/audit.js';
import {
  DAEMON_AUTH_CACHE_TTL_MS,
  HOST_CLI_POLICY_CACHE_TTL_MS,
  MACHINE_ACTION_ADMISSION_CACHE_TTL_MS,
  MACHINE_ADMISSION_CACHE_NOTIFY_CHANNEL,
  MachineAdmissionCacheOverloadedError,
  MachineAdmissionCacheStaleError,
  TARGET_RESOLUTION_CACHE_TTL_MS,
  captureMachineAdmissionEpoch,
  clearMachineAdmissionCacheForTests,
  getAdmissionExpiry,
  getMachineAdmissionCacheStats,
  handleMachineAdmissionCacheNotifyPayload,
  invalidateMachineAdmissionCache,
  invalidateMachineAdmissionCacheAndNotify,
  isMachineAdmissionCacheSyncHealthy,
  isMachineAdmissionSnapshotFresh,
  readDbAdmissionEpoch,
  setMachineAdmissionCacheListenerHealth,
  setMachineAdmissionCacheNotifier,
  setSubCacheMaxInFlightForTests,
  withSubCacheLookup,
} from '../src/share/machine-admission-cache.js';
import * as sharedMachineAuthority from '../src/share/shared-machine-authority.js';
import { updateProjectName } from '../src/db/queries.js';
import { setControlledNodeHost } from '../src/services/controlled-node-host-link.js';
import { resolveMachineTargetServerId } from '../src/share/machine-access.js';
import { resolveHostCliControlPolicy, resolveHostCliControlPolicyCached } from '../src/share/host-cli-control.js';
import {
  admitMachineAction,
  admitMachineActionCached,
  issueOwnerMachineAuthorityForSession,
  issueSharedMachineAuthorityForSession,
  revokeAllTurnAuthorityGrantsForServer,
} from '../src/share/shared-machine-authority.js';
import { handleAccountNotifyPayload, revokeAccountEverywhere } from '../src/ws/account-watch.js';
import { DaemonPodRebalancer, type PgListenerClient } from '../src/ws/daemon-pod-rebalance.js';
import { applyMachineGroupInvalidation } from '../src/ws/machine-group-revalidation.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';

const JWT_KEY = 'test-jwt-signing-key-padding-32bytes';
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

interface MockServer {
  id: string;
  user_id: string;
  node_id: string | null;
  node_role: 'full' | 'controlled';
  token_hash: string;
  revoked_at: number | null;
  exec_enabled: boolean;
  cli_control_enabled: boolean;
  cli_control_auto_unlock_enabled: boolean;
  cli_control_team_ids: string[] | null;
  cli_control_runtime_status: string | null;
  host_server_id: string | null;
  status: string;
  display_name: string | null;
}

interface MockUser {
  id: string;
  username: string;
  display_name: string | null;
  status: string;
  is_admin: boolean;
  sessions_valid_after: number;
}

interface MockShare {
  id: string;
  server_id: string;
  target_user_id: string;
  target_kind: 'server' | 'main' | 'subsession';
  target_ref: string;
  role: 'viewer' | 'participant';
  exec_granted: boolean;
  created_at: number;
  expires_at: number | string | null;
  revoked_at: number | null;
}

interface MockState {
  users: Map<string, MockUser>;
  servers: Map<string, MockServer>;
  machineGroups: Array<{ server_id: string; team_id: string }>;
  teamMembers: Array<{ team_id: string; user_id: string; role: string }>;
  teams: Map<string, { id: string; name: string }>;
  shares: MockShare[];
  privateBlocks: Set<string>;
  sessions: Map<string, { server_id: string; name: string; project_name: string }>;
  subSessions: Map<string, { id: string; server_id: string; parent_session: string; project_name: string; closed_at: number | null }>;
  queryLog: Array<{ sql: string; params: unknown[] }>;
  notifications: Array<{ channel: string; payload: string }>;
  onQuery?: (sql: string, params: unknown[]) => Promise<void> | void;
  db: Database;
}

function createMockState(): MockState {
  const state: MockState = {
    users: new Map(),
    servers: new Map(),
    machineGroups: [],
    teamMembers: [],
    teams: new Map(),
    shares: [],
    privateBlocks: new Set(),
    sessions: new Map(),
    subSessions: new Map(),
    queryLog: [],
    notifications: [],
    db: null as unknown as Database,
  };

  const blockKey = (serverId: string, userId: string) => `${serverId}\0${userId}`;

  const runSelect = async (sql: string, params: unknown[] = []): Promise<unknown[]> => {
    state.queryLog.push({ sql, params });
    if (state.onQuery) await state.onQuery(sql, params);
    const s = sql.replace(/\s+/g, ' ').trim();
    const lower = s.toLowerCase();

    if (lower.startsWith('select pg_notify')) {
      state.notifications.push({ channel: String(params[0] ?? ''), payload: String(params[1] ?? '') });
      return [{ pg_notify: '' }];
    }

    // Daemon auth lookup
    if (lower.includes('select token_hash, user_id, node_role, revoked_at') && lower.includes('from servers where id = $1')) {
      const srv = state.servers.get(String(params[0]));
      if (!srv) return [];
      const owner = state.users.get(srv.user_id);
      return [{
        token_hash: srv.token_hash,
        user_id: srv.user_id,
        node_role: srv.node_role,
        revoked_at: srv.revoked_at,
        owner_status: owner?.status ?? null,
      }];
    }

    // resolveMachineTargetServerId
    if (lower.includes('select id, node_id, node_role, revoked_at from servers where id = $1 or (node_role = \'controlled\' and node_id = $1)')) {
      const ref = String(params[0]);
      return [...state.servers.values()]
        .filter((srv) => srv.id === ref || (srv.node_role === NODE_ROLE.CONTROLLED && srv.node_id === ref))
        .sort((a, b) => (a.id === ref ? -1 : b.id === ref ? 1 : a.id.localeCompare(b.id)))
        .map((srv) => ({
          id: srv.id,
          node_id: srv.node_id,
          node_role: srv.node_role,
          revoked_at: srv.revoked_at,
        }));
    }

    // Host CLI control context server lookup
    if (lower.includes('cli_control_enabled') && lower.includes('from servers s join users u on u.id = s.user_id where s.id = $1')) {
      const srv = state.servers.get(String(params[0]));
      if (!srv) return [];
      const owner = state.users.get(srv.user_id);
      return [{
        id: srv.id,
        user_id: srv.user_id,
        status: srv.status,
        node_role: srv.node_role,
        revoked_at: srv.revoked_at,
        cli_control_enabled: srv.cli_control_enabled,
        cli_control_auto_unlock_enabled: srv.cli_control_auto_unlock_enabled,
        cli_control_team_ids: srv.cli_control_team_ids,
        cli_control_runtime_status: srv.cli_control_runtime_status,
        owner_status: owner?.status ?? null,
      }];
    }

    // Team memberships for effective team resolution
    if (lower.includes('from team_members tm') && lower.includes('where tm.user_id = $1')) {
      const uid = String(params[0]);
      return state.teamMembers
        .filter((m) => m.user_id === uid)
        .map((m) => ({
          team_id: m.team_id,
          role: m.role,
          name: state.teams.get(m.team_id)?.name ?? m.team_id,
          parent_id: null,
          direct: true,
        }));
    }

    if (lower.includes('select team_id from machine_groups where server_id = $1')) {
      const sid = String(params[0]);
      return state.machineGroups
        .filter((g) => g.server_id === sid)
        .sort((a, b) => a.team_id.localeCompare(b.team_id))
        .map((g) => ({ team_id: g.team_id }));
    }

    // isSharedOrContributedServer / hasActivePersonalShareGrants
    if (lower.includes('from server_shares') && lower.includes('select 1') && lower.includes('server_id = $1')) {
      const sid = String(params[0]);
      const now = Number(params[1] ?? Date.now());
      const has = state.shares.some((sh) => sh.server_id === sid && sh.revoked_at == null && (sh.expires_at == null || Number(sh.expires_at) > now));
      if (lower.includes('machine_groups')) {
        const hasGrp = state.machineGroups.some((g) => g.server_id === sid);
        return has || hasGrp ? [{ shared: true, found: 1 }] : [];
      }
      return has ? [{ shared: true, found: 1 }] : [];
    }
    if (lower.includes('select exists') && lower.includes('machine_groups') && lower.includes('server_shares')) {
      const sid = String(params[0]);
      const now = Number(params[1] ?? Date.now());
      const hasShare = state.shares.some((sh) => sh.server_id === sid && sh.revoked_at == null && (sh.expires_at == null || Number(sh.expires_at) > now));
      const hasGrp = state.machineGroups.some((g) => g.server_id === sid);
      return [{ shared: hasShare || hasGrp, exists: hasShare || hasGrp }];
    }
    if (lower.includes('from server_private_device_blocks') && lower.includes('server_id = $1')) {
      const sid = String(params[0]);
      const uid = String(params[1]);
      if (lower.includes('exists')) {
        return [{ blocked: state.privateBlocks.has(blockKey(sid, uid)), exists: state.privateBlocks.has(blockKey(sid, uid)) }];
      }
      return state.privateBlocks.has(blockKey(sid, uid)) ? [{ block_private_devices: true }] : [];
    }
    if (lower.includes('select 1 from machine_groups where server_id = $1')) {
      const sid = String(params[0]);
      return state.machineGroups.some((g) => g.server_id === sid) ? [{ '1': 1 }] : [];
    }

    // resolveControlledMachineAccess (normal operator lookup)
    if (lower.includes('as access_role') && lower.includes('from servers s') && lower.includes('where s.id = $3')) {
      const actorId = String(params[0]);
      const now = Number(params[1]);
      const targetId = String(params[2]);
      const srv = state.servers.get(targetId);
      if (!srv || srv.node_role !== NODE_ROLE.CONTROLLED || srv.revoked_at != null) return [];
      const actor = state.users.get(actorId);
      const owner = state.users.get(srv.user_id);
      if (actor?.status !== USER_STATUS.ACTIVE || owner?.status !== USER_STATUS.ACTIVE) return [];
      const serverTeamIds = state.machineGroups.filter((g) => g.server_id === srv.id).map((g) => g.team_id);
      let accessRole: 'owner' | 'participant' | 'viewer' | null = null;
      let accessSource: 'owner' | 'share' | 'group' | null = null;
      let execGranted = false;
      let accessExpiresAt: number | string | null = null;
      if (srv.user_id === actorId) {
        accessRole = 'owner';
        accessSource = 'owner';
      } else {
        const directShares = state.shares.filter((sh) => sh.server_id === srv.id
          && sh.target_user_id === actorId
          && sh.revoked_at == null
          && (sh.expires_at == null || Number(sh.expires_at) > now));
        const inGroup = serverTeamIds.some((tid) => state.teamMembers.some((m) => m.team_id === tid && m.user_id === actorId));
        const candidates: Array<{ role: 'participant' | 'viewer'; source: 'share' | 'group'; execGranted: boolean; expiresAt: number | string | null; roleRank: number; execRank: number; srcRank: number }> = [];
        for (const sh of directShares) {
          candidates.push({
            role: sh.role,
            source: 'share',
            execGranted: sh.exec_granted,
            expiresAt: sh.expires_at,
            roleRank: sh.role === 'participant' ? 2 : 1,
            execRank: sh.role === 'participant' && sh.exec_granted ? 1 : 0,
            srcRank: 1,
          });
        }
        if (inGroup) {
          candidates.push({ role: 'participant', source: 'group', execGranted: false, expiresAt: null, roleRank: 2, execRank: 1, srcRank: 0 });
        }
        candidates.sort((a, b) => b.roleRank - a.roleRank || b.execRank - a.execRank || b.srcRank - a.srcRank);
        if (candidates.length > 0) {
          accessRole = candidates[0]!.role;
          accessSource = candidates[0]!.source;
          execGranted = candidates[0]!.execGranted;
          accessExpiresAt = candidates[0]!.expiresAt;
        }
      }
      if (!accessRole) return [];
      return [{
        id: srv.id,
        node_id: srv.node_id,
        user_id: srv.user_id,
        ref_name: srv.id,
        display_name: srv.display_name,
        status: srv.status,
        node_role: srv.node_role,
        host_server_id: srv.host_server_id,
        revoked_at: srv.revoked_at,
        exec_enabled: srv.exec_enabled,
        access_role: accessRole,
        access_source: accessSource,
        exec_granted: execGranted,
        access_expires_at: accessExpiresAt,
        team_ids: serverTeamIds,
        team_names: serverTeamIds.map((id) => state.teams.get(id)?.name ?? id),
        controlled_capabilities: [],
      }];
    }

    // resolveHostCliControlledMachineOperatorAccess (matches actual machine-access.ts:698-706 params:
    // $1 = ownerUserId, $2 = targetServerId, $3 = NODE_ROLE.CONTROLLED, $4 = authorizedTeamIds)
    if (lower.includes('from servers s') && lower.includes('access_source') && lower.includes('where s.id = $2')) {
      const ownerUserId = String(params[0]);
      const targetId = String(params[1]);
      const srv = state.servers.get(targetId);
      if (!srv || srv.node_role !== NODE_ROLE.CONTROLLED || srv.revoked_at != null) return [];
      const owner = state.users.get(srv.user_id);
      if (owner?.status !== USER_STATUS.ACTIVE) return [];
      const serverTeamIds = state.machineGroups.filter((g) => g.server_id === srv.id).map((g) => g.team_id);
      const isTeamMode = lower.includes('any($4::text[])');
      const allowsOwner = lower.includes('s.user_id = $1');
      const teamIdsParam = isTeamMode ? ((params[3] as string[]) ?? []) : [];
      const matchesOwner = allowsOwner && srv.user_id === ownerUserId;
      const matchesTeam = isTeamMode && serverTeamIds.some((tid) => teamIdsParam.includes(tid));
      if (!matchesOwner && !matchesTeam) return [];
      return [{
        id: srv.id,
        node_id: srv.node_id,
        user_id: srv.user_id,
        ref_name: srv.id,
        display_name: srv.display_name,
        status: srv.status,
        node_role: srv.node_role,
        host_server_id: srv.host_server_id,
        revoked_at: srv.revoked_at,
        exec_enabled: srv.exec_enabled,
        access_role: matchesOwner ? 'owner' : 'participant',
        access_source: matchesOwner ? 'owner' : 'group',
        exec_granted: true,
        access_expires_at: null,
        team_ids: serverTeamIds,
        team_names: serverTeamIds.map((id) => state.teams.get(id)?.name ?? id),
        controlled_capabilities: [],
      }];
    }

    // Machine management / exec-enabled route checks (MUST precede generic `from servers where id = $1`)
    if (lower.includes('update servers set exec_enabled = false')) {
      const uid = String(params[0]);
      const switched: Array<{ id: string }> = [];
      for (const srv of state.servers.values()) {
        if (srv.user_id === uid && srv.node_role === NODE_ROLE.CONTROLLED && srv.revoked_at == null && srv.exec_enabled) {
          srv.exec_enabled = false;
          switched.push({ id: srv.id });
        }
      }
      return switched;
    }
    if (lower.includes('update servers set exec_enabled = $2')) {
      const sid = String(params[0]);
      const enabled = Boolean(params[1]);
      const srv = state.servers.get(sid);
      if (!srv || srv.node_role !== NODE_ROLE.CONTROLLED || srv.revoked_at != null) return [];
      const was = srv.exec_enabled;
      srv.exec_enabled = enabled;
      return [{ was }];
    }
    if (lower.includes('update servers set revoked_at = $2')) {
      const sid = String(params[0]);
      const now = Number(params[1]);
      const srv = state.servers.get(sid);
      if (!srv || srv.node_role !== NODE_ROLE.CONTROLLED || srv.revoked_at != null) return [];
      srv.revoked_at = now;
      return [{ id: srv.id }];
    }
    // isActorAndServerOwnerActive (exclude resolveServerMembershipRole which also selects owner_status/actor_status)
    if (lower.includes('as actor_status') && lower.includes('as owner_status') && !lower.includes('from servers where id = $1')) {
      const uid = String(params[0]);
      const sid = String(params[1]);
      const u = state.users.get(uid);
      const srv = state.servers.get(sid);
      const owner = srv ? state.users.get(srv.user_id) : undefined;
      return [{ actor_status: u?.status ?? null, owner_status: owner?.status ?? null }];
    }
    // isVerifiedRealServerOwner
    if (lower.includes('select s.user_id, u.status as user_status from servers s left join users u on u.id = $2 where s.id = $1')) {
      const srv = state.servers.get(String(params[0]));
      if (!srv) return [];
      const u = state.users.get(String(params[1]));
      return [{ user_id: srv.user_id, user_status: u?.status ?? null }];
    }
    // coveringShareRows (server_shares / session_shares)
    if (lower.includes('as target_kind') && lower.includes('from session_shares')) {
      const now = Number(params[0]);
      const targetUserId = String(params[1]);
      const serverId = String(params[2]);
      const sessionName = String(params[3]);
      return state.shares
        .filter((sh) => sh.target_kind === 'main'
          && sh.server_id === serverId
          && sh.target_user_id === targetUserId
          && sh.target_ref === sessionName
          && sh.revoked_at == null
          && (sh.expires_at == null || Number(sh.expires_at) > now))
        .map((sh) => ({
          target_kind: 'main',
          id: sh.id,
          server_id: sh.server_id,
          session_name: sh.target_ref,
          sub_session_id: null,
          target_user_id: sh.target_user_id,
          role: sh.role,
          created_by: state.servers.get(sh.server_id)?.user_id ?? 'owner-1',
          created_at: sh.created_at,
          updated_at: sh.created_at,
          expires_at: sh.expires_at,
          revoked_at: sh.revoked_at,
        }));
    }
    if (lower.includes('as target_kind') && lower.includes('from server_shares')) {
      const now = Number(params[0]);
      const targetUserId = String(params[1]);
      const serverId = String(params[2]);
      return state.shares
        .filter((sh) => sh.target_kind === 'server'
          && sh.server_id === serverId
          && sh.target_user_id === targetUserId
          && sh.revoked_at == null
          && (sh.expires_at == null || Number(sh.expires_at) > now))
        .map((sh) => ({
          target_kind: 'server',
          id: sh.id,
          server_id: sh.server_id,
          session_name: null,
          sub_session_id: null,
          target_user_id: sh.target_user_id,
          role: sh.role,
          created_by: state.servers.get(sh.server_id)?.user_id ?? 'owner-1',
          created_at: sh.created_at,
          updated_at: sh.created_at,
          expires_at: sh.expires_at,
          revoked_at: sh.revoked_at,
        }));
    }
    // isVerifiedRealServerOwner / servers lookup for owner check / user-status
    if (lower.includes('from servers where id = $1 and user_id = $2')) {
      const srv = state.servers.get(String(params[0]));
      if (!srv || srv.user_id !== String(params[1]) || srv.revoked_at != null) return [];
      const owner = state.users.get(srv.user_id);
      if (lower.includes('exists') && owner?.status !== USER_STATUS.ACTIVE) return [];
      return [{ id: srv.id, user_id: srv.user_id, ok: 1, exists: true }];
    }
    if (lower.includes('from servers s join users u on u.id = s.user_id where s.id = $1 and s.user_id = $2')) {
      const srv = state.servers.get(String(params[0]));
      if (!srv || srv.user_id !== String(params[1]) || srv.revoked_at != null) return [];
      const owner = state.users.get(srv.user_id);
      if (owner?.status !== USER_STATUS.ACTIVE) return [];
      return [{ id: srv.id, user_id: srv.user_id, role: 'owner', status: owner.status }];
    }
    // resolveServerMembershipRole
    if (lower.includes('as owner_status') && lower.includes('as actor_status') && lower.includes('from servers where id = $1')) {
      const srv = state.servers.get(String(params[0]));
      if (!srv) return [];
      const owner = state.users.get(srv.user_id);
      const actor = state.users.get(String(params[1]));
      return [{ user_id: srv.user_id, owner_status: owner?.status ?? null, actor_status: actor?.status ?? null }];
    }
    if (lower.includes('from servers where id = $1') && !lower.includes('node_id')) {
      const srv = state.servers.get(String(params[0]));
      if (!srv) return [];
      return [{ ...srv }];
    }
    if (lower.includes('from users where id = $1')) {
      const u = state.users.get(String(params[0]));
      return u ? [{ ...u }] : [];
    }
    if (lower.includes('from users u') && lower.includes('where u.id = $1')) {
      const u = state.users.get(String(params[0]));
      return u ? [{ ...u }] : [];
    }
    if (lower.includes('from servers s') && lower.includes('join users owner on owner.id = s.user_id') && lower.includes('where s.id = $1')) {
      const srv = state.servers.get(String(params[0]));
      const actor = state.users.get(String(params[1]));
      const owner = srv ? state.users.get(srv.user_id) : undefined;
      if (!srv || srv.revoked_at != null || actor?.status !== USER_STATUS.ACTIVE || owner?.status !== USER_STATUS.ACTIVE) return [];
      return [{ exists: true, ok: 1 }];
    }
    if (lower.includes('select exists (select 1 from servers where id = $1)')) {
      return [{ exists: state.servers.has(String(params[0])) }];
    }
    if (lower.includes('select exists (select 1 from sessions where server_id = $1 and name = $2)')) {
      return [{ exists: state.sessions.has(`${params[0]}\0${params[1]}`) }];
    }
    if (lower.includes('from sessions where server_id = $1 and name = $2')) {
      const sess = state.sessions.get(`${params[0]}\0${params[1]}`);
      return sess ? [{ ...sess }] : [];
    }
    if (lower.includes('from server_shares') && lower.includes('target_user_id = $1') && lower.includes('server_id = $2')) {
      const targetUserId = String(params[0]);
      const serverId = String(params[1]);
      const now = Number(params[2] ?? Date.now());
      return state.shares
        .filter((sh) => sh.server_id === serverId && sh.target_user_id === targetUserId && sh.revoked_at == null && (sh.expires_at == null || Number(sh.expires_at) > now))
        .map((sh) => ({
          id: sh.id,
          server_id: sh.server_id,
          target_user_id: sh.target_user_id,
          target_kind: sh.target_kind,
          target_ref: sh.target_ref,
          role: sh.role,
          exec_granted: sh.exec_granted,
          created_by: state.servers.get(sh.server_id)?.user_id ?? 'owner-1',
          created_at: sh.created_at,
          updated_at: sh.created_at,
          expires_at: sh.expires_at,
          revoked_at: sh.revoked_at,
        }));
    }
    if (lower.includes('from team_members where team_id = $1 and user_id = $2')) {
      const m = state.teamMembers.find((x) => x.team_id === String(params[0]) && x.user_id === String(params[1]));
      return m ? [{ role: m.role }] : [];
    }
    if (lower.includes('select distinct server_id from machine_groups where team_id = any($1::text[])')) {
      const tids = (params[0] as string[]) ?? [];
      return [...new Set(state.machineGroups.filter((g) => tids.includes(g.team_id)).map((g) => g.server_id))]
        .map((server_id) => ({ server_id }));
    }
    // resolveControlledMachineManagementAccess
    if (lower.includes('from servers s') && lower.includes('where s.id = $1') && lower.includes('s.user_id = $2') && lower.includes('node_role')) {
      const srv = state.servers.get(String(params[0]));
      if (!srv || srv.user_id !== String(params[1]) || srv.revoked_at != null || srv.node_role !== NODE_ROLE.CONTROLLED) return [];
      return [{ ...srv, access_role: 'owner', access_source: 'owner' }];
    }
    if (lower.includes('from servers') && lower.includes('where id = $1') && lower.includes('revoked_at is null')) {
      const srv = state.servers.get(String(params[0]));
      if (!srv || srv.revoked_at != null) return [];
      return [{ ...srv }];
    }
    // User/server active check for share redemption
    if (lower.includes('select 1 as ok') && lower.includes('from users') && lower.includes('servers')) {
      const uid = String(params[0]);
      const sid = String(params[1]);
      const u = state.users.get(uid);
      const srv = state.servers.get(sid);
      const owner = srv ? state.users.get(srv.user_id) : undefined;
      return u?.status === USER_STATUS.ACTIVE && owner?.status === USER_STATUS.ACTIVE ? [{ ok: 1 }] : [];
    }
    // CLI control policy route check
    if (lower.includes('update servers set cli_control_enabled = $2')) {
      const sid = String(params[0]);
      const enabled = Boolean(params[1]);
      const teamIds = (params[2] as string[] | null) ?? null;
      const srv = state.servers.get(sid);
      if (!srv || srv.user_id !== String(params[3]) || srv.revoked_at != null) return [];
      srv.cli_control_enabled = enabled;
      if (params[6] === true) srv.cli_control_team_ids = teamIds;
      srv.cli_control_runtime_status = String(params[4]);
      return [{
        cli_control_enabled: srv.cli_control_enabled,
        cli_control_team_ids: srv.cli_control_team_ids,
        cli_control_runtime_status: srv.cli_control_runtime_status,
        cli_control_auto_unlock_enabled: srv.cli_control_auto_unlock_enabled,
      }];
    }
    if (lower.includes('select 1 as active') || lower.includes('select role from team_members')) {
      return [];
    }
    return [];
  };

  state.db = {
    query: async <T>(sql: string, params: unknown[] = []) => (await runSelect(sql, params)) as T[],
    queryOne: async <T>(sql: string, params: unknown[] = []) => ((await runSelect(sql, params))[0] ?? null) as T | null,
    execute: async (sql: string, params: unknown[] = []) => {
      state.queryLog.push({ sql, params });
      if (state.onQuery) await state.onQuery(sql, params);
      const lower = sql.replace(/\s+/g, ' ').trim().toLowerCase();
      if (lower.includes('insert into machine_groups')) {
        const sid = String(params[0]);
        const tid = String(params[1]);
        if (!state.machineGroups.some((g) => g.server_id === sid && g.team_id === tid)) {
          state.machineGroups.push({ server_id: sid, team_id: tid });
        }
        return { changes: 1 };
      }
      if (lower.includes('delete from machine_groups')) {
        const sid = String(params[0]);
        const tid = String(params[1]);
        state.machineGroups = state.machineGroups.filter((g) => !(g.server_id === sid && g.team_id === tid));
        return { changes: 1 };
      }
      if (lower.includes('delete from servers')) {
        state.servers.delete(String(params[0]));
        return { changes: 1 };
      }
      if (lower.includes('insert into server_private_device_blocks')) {
        state.privateBlocks.add(blockKey(String(params[0]), String(params[1])));
        return { changes: 1 };
      }
      if (lower.includes('delete from server_private_device_blocks')) {
        state.privateBlocks.delete(blockKey(String(params[0]), String(params[1])));
        return { changes: 1 };
      }
      return { changes: 1 };
    },
    transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(state.db),
    exec: async () => {},
    close: async () => {},
  } as unknown as Database;

  return state;
}

function seedBasicOwnerTopology(state: MockState) {
  state.users.set('owner-1', {
    id: 'owner-1',
    username: 'owner',
    display_name: 'Owner',
    status: USER_STATUS.ACTIVE,
    is_admin: false,
    sessions_valid_after: 0,
  });
  state.users.set('actor-2', {
    id: 'actor-2',
    username: 'actor2',
    display_name: 'Actor 2',
    status: USER_STATUS.ACTIVE,
    is_admin: false,
    sessions_valid_after: 0,
  });
  state.teams.set('team-a', { id: 'team-a', name: 'Team A' });
  state.teamMembers.push({ team_id: 'team-a', user_id: 'owner-1', role: 'owner' });
  state.teamMembers.push({ team_id: 'team-a', user_id: 'actor-2', role: 'member' });
  state.servers.set('src-1', {
    id: 'src-1',
    user_id: 'owner-1',
    node_id: null,
    node_role: NODE_ROLE.FULL,
    token_hash: sha256('tok-src-1'),
    revoked_at: null,
    exec_enabled: false,
    cli_control_enabled: false,
    cli_control_auto_unlock_enabled: false,
    cli_control_team_ids: null,
    cli_control_runtime_status: 'disabled',
    host_server_id: null,
    status: 'online',
    display_name: 'Source',
  });
  state.servers.set('tgt-1', {
    id: 'tgt-1',
    user_id: 'owner-1',
    node_id: '9988776655',
    node_role: NODE_ROLE.CONTROLLED,
    token_hash: sha256('tok-tgt-1'),
    revoked_at: null,
    exec_enabled: true,
    cli_control_enabled: false,
    cli_control_auto_unlock_enabled: false,
    cli_control_team_ids: null,
    cli_control_runtime_status: 'disabled',
    host_server_id: null,
    status: 'online',
    display_name: 'Target',
  });
}

function buildExecApp(state: MockState, intentStore: ExecIntentStore, dispatchCount: { n: number }) {
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    c.env = {
      DB: state.db,
      JWT_SIGNING_KEY: JWT_KEY,
      BOT_ENCRYPTION_KEY: 'a'.repeat(32),
      TRUSTED_PROXIES: '',
      SERVER_URL: 'http://localhost',
    } as unknown as Env;
    await next();
  });
  app.route('/api/machine/exec', createMachineExecRoutes(
    async () => {
      dispatchCount.n += 1;
      return {
        online: true,
        result: {
          ok: true,
          exitCode: 0,
          stdout: 'ok',
          stderr: '',
          truncated: false,
          timedOut: false,
          durationMs: 1,
        },
      };
    },
    intentStore,
    {
      list: async () => {
        dispatchCount.n += 1;
        return { online: true, result: { type: 'machine.exec_list_result', correlationId: 'c', ok: true, workloads: [] } };
      },
      stop: async () => {
        dispatchCount.n += 1;
        return { online: true, result: { type: 'machine.exec_stop_result', correlationId: 'c', ok: true, stopped: [], notFound: [] } };
      },
    },
  ));
  app.route('/api/machines', machinesRoutes);
  app.route('/api/server', serverRoutes);
  return app;
}

const daemonHeaders = (serverId: string, token: string) => ({
  'content-type': 'application/json',
  'X-Server-Id': serverId,
  authorization: `Bearer ${token}`,
});

describe('machine-admission-cache', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    setMachineAdmissionCacheNotifier(null);
    __setLoadedEnterpriseServerPluginForTests(null);
    resetMachineActionGateForTests();
    revokeAllTurnAuthorityGrantsForServer('src-1');
  });

  it('steady-state cache-hit exec_remote (and /list, /stop) performs 0 auth/routing PG reads', async () => {
    const state = createMockState();
    seedBasicOwnerTopology(state);
    const intents: string[] = [];
    const settled: string[] = [];
    const intentStore: ExecIntentStore = {
      record: async (_db, intent) => { intents.push(intent.correlationId); },
      settle: async (_db, cid, outcome) => { settled.push(`${cid}:${outcome}`); },
    };
    const dispatchCount = { n: 0 };
    const app = buildExecApp(state, intentStore, dispatchCount);

    // Cold call #1 populates all caches and does NOT run duplicate recheck queries.
    const r1 = await app.request('/api/machine/exec?serverId=9988776655', {
      method: 'POST',
      headers: daemonHeaders('src-1', 'tok-src-1'),
      body: JSON.stringify({ command: 'echo 1' }),
    });
    expect(r1.status).toBe(200);
    expect(dispatchCount.n).toBe(1);
    const coldReadCount = state.queryLog.length;
    expect(coldReadCount).toBeGreaterThan(0);

    // Sequential steady-state calls #2..#10 MUST execute 0 DB queries (auth + target resolution + admission + recheck all 0 reads).
    state.queryLog.length = 0;
    for (let i = 2; i <= 10; i++) {
      const r = await app.request('/api/machine/exec?serverId=9988776655', {
        method: 'POST',
        headers: daemonHeaders('src-1', 'tok-src-1'),
        body: JSON.stringify({ command: `echo ${i}` }),
      });
      expect(r.status).toBe(200);
    }
    expect(dispatchCount.n).toBe(10);
    expect(state.queryLog).toHaveLength(0);

    // /list and /stop also perform 0 auth/routing DB reads in steady state.
    const listRes = await app.request('/api/machine/exec/list?serverId=9988776655', {
      method: 'POST',
      headers: daemonHeaders('src-1', 'tok-src-1'),
      body: '{}',
    });
    const stopRes = await app.request('/api/machine/exec/stop?serverId=9988776655', {
      method: 'POST',
      headers: daemonHeaders('src-1', 'tok-src-1'),
      body: JSON.stringify({ all: true }),
    });
    expect(listRes.status).toBe(200);
    expect(stopRes.status).toBe(200);
    expect(state.queryLog).toHaveLength(0);
    expect(intents).toHaveLength(12);
    expect(settled).toHaveLength(12);

    const stats = getMachineAdmissionCacheStats(state.db);
    expect(stats.daemonAuth.hits).toBeGreaterThanOrEqual(11);
    expect(stats.targetResolution.hits).toBeGreaterThanOrEqual(11);
    expect(stats.admission.hits).toBeGreaterThanOrEqual(11);
  });

  it('singleflight coalesces 20 concurrent cold-cache exec_remote requests without stampede', async () => {
    const state = createMockState();
    seedBasicOwnerTopology(state);
    state.onQuery = async () => {
      await new Promise((r) => setTimeout(r, 15));
    };
    const intentStore: ExecIntentStore = {
      record: async () => {},
      settle: async () => {},
    };
    const dispatchCount = { n: 0 };
    const app = buildExecApp(state, intentStore, dispatchCount);

    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) => app.request('/api/machine/exec?serverId=tgt-1', {
        method: 'POST',
        headers: daemonHeaders('src-1', 'tok-src-1'),
        body: JSON.stringify({ command: `echo c-${i}` }),
      })),
    );
    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(dispatchCount.n).toBe(20);

    const stats = getMachineAdmissionCacheStats(state.db);
    expect(stats.daemonAuth.misses).toBe(1);
    expect(stats.daemonAuth.coalesced).toBe(19);
    expect(stats.targetResolution.misses).toBe(1);
    expect(stats.targetResolution.coalesced).toBe(19);
    expect(stats.admission.misses).toBe(1);
    expect(stats.admission.coalesced).toBe(19);
  });

  it('invalidates immediately across all 8 mutation paths without waiting for TTL', async () => {
    const state = createMockState();
    seedBasicOwnerTopology(state);
    const intentStore: ExecIntentStore = {
      record: async () => {},
      settle: async () => {},
    };
    const dispatchCount = { n: 0 };
    const app = buildExecApp(state, intentStore, dispatchCount);
    const ownerJwt = signJwt({ sub: 'owner-1', role: 'member', iat: Math.floor(Date.now() / 1000) }, JWT_KEY);
    const ownerAuth = { 'content-type': 'application/json', authorization: `Bearer ${ownerJwt}` };

    // Helper: warm cache & verify 200
    const warm = async (serverRef = 'tgt-1') => {
      const r = await app.request(`/api/machine/exec?serverId=${serverRef}`, {
        method: 'POST',
        headers: daemonHeaders('src-1', 'tok-src-1'),
        body: JSON.stringify({ command: 'echo ok' }),
      });
      expect(r.status).toBe(200);
    };

    // Path 1a: POST /api/machines/:serverId/exec-enabled { enabled: false }
    await warm();
    const disableOne = await app.request('/api/machines/tgt-1/exec-enabled', {
      method: 'POST',
      headers: ownerAuth,
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableOne.status).toBe(200);
    const afterDisableOne = await app.request('/api/machine/exec?serverId=tgt-1', {
      method: 'POST',
      headers: daemonHeaders('src-1', 'tok-src-1'),
      body: JSON.stringify({ command: 'echo blocked' }),
    });
    expect(afterDisableOne.status).toBe(403);
    expect(await afterDisableOne.json()).toMatchObject({ reason: 'exec_disabled' });

    // Re-enable & Path 1b: POST /api/machines/exec-enabled { enabled: false }
    state.servers.get('tgt-1')!.exec_enabled = true;
    await warm();
    const disableAll = await app.request('/api/machines/exec-enabled', {
      method: 'POST',
      headers: ownerAuth,
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableAll.status).toBe(200);
    const afterDisableAll = await app.request('/api/machine/exec?serverId=tgt-1', {
      method: 'POST',
      headers: daemonHeaders('src-1', 'tok-src-1'),
      body: JSON.stringify({ command: 'echo blocked' }),
    });
    expect(afterDisableAll.status).toBe(403);

    // Path 2: POST /api/machines/:serverId/revoke
    state.servers.get('tgt-1')!.exec_enabled = true;
    await warm();
    const rev = await app.request('/api/machines/tgt-1/revoke', { method: 'POST', headers: ownerAuth });
    expect(rev.status).toBe(200);
    expect(await resolveMachineTargetServerId(state.db, 'tgt-1')).toBeNull();
    const afterRev = await app.request('/api/machine/exec?serverId=tgt-1', {
      method: 'POST',
      headers: daemonHeaders('src-1', 'tok-src-1'),
      body: JSON.stringify({ command: 'echo blocked' }),
    });
    expect(afterRev.status).toBe(403);

    // Restore target for remaining path checks
    state.servers.get('tgt-1')!.revoked_at = null;
    state.servers.get('tgt-1')!.exec_enabled = true;

    // Path 3: cli-control policy invalidation
    state.servers.get('src-1')!.cli_control_enabled = true;
    state.servers.get('src-1')!.cli_control_team_ids = ['team-a'];
    const p1 = await resolveHostCliControlPolicyCached(state.db, { sourceServerId: 'src-1', sourceOwnerUserId: 'owner-1', authorityKind: 'absent' });
    expect(p1).toMatchObject({ enabled: true, authorizedTeamIds: ['team-a'] });
    state.servers.get('src-1')!.cli_control_enabled = false;
    await invalidateMachineAdmissionCacheAndNotify(state.db, { serverId: 'src-1', userId: 'owner-1', reason: 'cli_control' });
    const p2 = await resolveHostCliControlPolicyCached(state.db, { sourceServerId: 'src-1', sourceOwnerUserId: 'owner-1', authorityKind: 'absent' });
    expect(p2).toEqual({ enabled: false });

    // Path 4: machine_groups invalidation via applyMachineGroupInvalidation
    state.servers.get('src-1')!.cli_control_enabled = true;
    state.servers.get('src-1')!.cli_control_team_ids = null;
    state.machineGroups.push({ server_id: 'tgt-1', team_id: 'team-a' });
    const actorAdm1 = await admitMachineActionCached(state.db, {
      token: undefined,
      signingKey: JWT_KEY,
      authenticatedSourceServerId: 'src-1',
      sourceOwnerUserId: 'actor-2',
      targetServerId: 'tgt-1',
      action: MACHINE_ACTION.VIEW,
      now: Date.now(),
    });
    expect(actorAdm1.ok).toBe(true);
    state.machineGroups = [];
    await applyMachineGroupInvalidation(state.db, { serverId: 'tgt-1', teamId: 'team-a' });
    const actorAdm2 = await admitMachineActionCached(state.db, {
      token: undefined,
      signingKey: JWT_KEY,
      authenticatedSourceServerId: 'src-1',
      sourceOwnerUserId: 'actor-2',
      targetServerId: 'tgt-1',
      action: MACHINE_ACTION.VIEW,
      now: Date.now(),
    });
    expect(actorAdm2.ok).toBe(false);

    // Path 5: team membership change invalidates own_solo policy & team admissions
    state.servers.get('src-1')!.cli_control_enabled = true;
    state.servers.get('src-1')!.cli_control_team_ids = null;
    state.users.set('solo-1', { id: 'solo-1', username: 'solo', display_name: 'Solo', status: USER_STATUS.ACTIVE, is_admin: false, sessions_valid_after: 0 });
    state.servers.set('src-solo', {
      ...state.servers.get('src-1')!,
      id: 'src-solo',
      user_id: 'solo-1',
      cli_control_enabled: true,
      cli_control_team_ids: null,
    });
    const soloBefore = await resolveHostCliControlPolicyCached(state.db, { sourceServerId: 'src-solo', sourceOwnerUserId: 'solo-1', authorityKind: 'absent' });
    expect(soloBefore).toMatchObject({ enabled: true, mode: 'own_solo', authorizedTeamIds: [] });
    state.teamMembers.push({ team_id: 'team-a', user_id: 'solo-1', role: 'member' });
    await invalidateMachineAdmissionCacheAndNotify(state.db, { teamId: 'team-a', reason: 'team_member_joined' });
    const soloAfter = await resolveHostCliControlPolicyCached(state.db, { sourceServerId: 'src-solo', sourceOwnerUserId: 'solo-1', authorityKind: 'absent' });
    expect(soloAfter).toMatchObject({ enabled: true, mode: 'teams', authorizedTeamIds: ['team-a'] });

    // Path 6: share revoked
    state.servers.get('src-1')!.cli_control_enabled = false;
    state.shares.push({
      id: 'sh-1',
      server_id: 'tgt-1',
      target_user_id: 'actor-2',
      target_kind: 'server',
      target_ref: 'tgt-1',
      role: 'participant',
      exec_granted: true,
      created_at: Date.now() - 1000,
      expires_at: null,
      revoked_at: null,
    });
    const shAdm1 = await admitMachineActionCached(state.db, {
      token: undefined,
      signingKey: JWT_KEY,
      authenticatedSourceServerId: 'src-1',
      sourceOwnerUserId: 'actor-2',
      targetServerId: 'tgt-1',
      action: MACHINE_ACTION.EXEC,
      now: Date.now(),
    });
    expect(shAdm1.ok).toBe(true);
    state.shares[0]!.revoked_at = Date.now();
    await invalidateMachineAdmissionCacheAndNotify(state.db, { serverId: 'tgt-1', userId: 'actor-2', reason: 'share' });
    const shAdm2 = await admitMachineActionCached(state.db, {
      token: undefined,
      signingKey: JWT_KEY,
      authenticatedSourceServerId: 'src-1',
      sourceOwnerUserId: 'actor-2',
      targetServerId: 'tgt-1',
      action: MACHINE_ACTION.EXEC,
      now: Date.now(),
    });
    expect(shAdm2.ok).toBe(false);

    // Path 7: private device policy
    state.shares[0]!.revoked_at = null;
    state.shares[0]!.server_id = 'tgt-1';
    state.shares[0]!.target_user_id = 'actor-2';
    state.privateBlocks.add('src-1\0owner-1');
    // Unblocked before toggling:
    const priv1 = await admitMachineActionCached(state.db, {
      token: undefined,
      signingKey: JWT_KEY,
      authenticatedSourceServerId: 'src-1',
      sourceOwnerUserId: 'actor-2',
      targetServerId: 'tgt-1',
      action: MACHINE_ACTION.EXEC,
      now: Date.now(),
    });
    expect(priv1.ok).toBe(true);
    invalidateMachineAdmissionCache(state.db, { serverId: 'src-1', userId: 'owner-1', reason: 'private_device_policy' });
    expect(getMachineAdmissionCacheStats(state.db).admission.size).toBe(0);

    // Path 8: account disabled / token rotated / handleAccountNotifyPayload
    await warm();
    state.users.get('owner-1')!.status = USER_STATUS.DISABLED;
    await revokeAccountEverywhere(state.db, 'owner-1', { kind: 'disable', notifyPg: false });
    const afterOwnerDisabled = await app.request('/api/machine/exec?serverId=tgt-1', {
      method: 'POST',
      headers: daemonHeaders('src-1', 'tok-src-1'),
      body: JSON.stringify({ command: 'echo blocked' }),
    });
    // Daemon auth returns { auth: null, denied: 'account_disabled' }, so machine-exec rejects immediately with 401.
    expect(afterOwnerDisabled.status).toBe(401);

    // Also handleAccountNotifyPayload empty payload flushes all fail-closed
    state.users.get('owner-1')!.status = USER_STATUS.ACTIVE;
    await warm();
    expect(getMachineAdmissionCacheStats(state.db).daemonAuth.size).toBeGreaterThan(0);
    handleAccountNotifyPayload(state.db, undefined);
    expect(getMachineAdmissionCacheStats(state.db).daemonAuth.size).toBe(0);
  });

  it('caps cache expiry at short share expires_at (including PG BIGINT string) and participant source share expiry', async () => {
    vi.useFakeTimers();
    const baseNow = 1_700_000_000_000;
    vi.setSystemTime(baseNow);

    const state = createMockState();
    seedBasicOwnerTopology(state);
    // Target share expires in 200ms (returned as PG BIGINT string)
    state.shares.push({
      id: 'sh-short',
      server_id: 'tgt-1',
      target_user_id: 'actor-2',
      target_kind: 'server',
      target_ref: 'tgt-1',
      role: 'participant',
      exec_granted: true,
      created_at: baseNow - 1000,
      expires_at: String(baseNow + 200),
      revoked_at: null,
    });

    const a1 = await admitMachineActionCached(state.db, {
      token: undefined,
      signingKey: JWT_KEY,
      authenticatedSourceServerId: 'src-1',
      sourceOwnerUserId: 'actor-2',
      targetServerId: 'tgt-1',
      action: MACHINE_ACTION.EXEC,
      now: baseNow,
    });
    expect(a1.ok).toBe(true);

    // Advance 201ms (well below 5s TTL): MUST miss cache and deny because share expired!
    vi.setSystemTime(baseNow + 201);
    const a2 = await admitMachineActionCached(state.db, {
      token: undefined,
      signingKey: JWT_KEY,
      authenticatedSourceServerId: 'src-1',
      sourceOwnerUserId: 'actor-2',
      targetServerId: 'tgt-1',
      action: MACHINE_ACTION.EXEC,
      now: baseNow + 201,
    });
    expect(a2.ok).toBe(false);

    // Participant source share expiring in 150ms caps cached admission expiry too!
    state.shares = [
      {
        id: 'sh-source',
        server_id: 'src-1',
        target_user_id: 'actor-2',
        target_kind: 'main',
        target_ref: 'deck_main_brain',
        role: 'participant',
        exec_granted: false,
        created_at: baseNow,
        expires_at: String(baseNow + 350),
        revoked_at: null,
      },
      {
        id: 'sh-target-long',
        server_id: 'tgt-1',
        target_user_id: 'actor-2',
        target_kind: 'server',
        target_ref: 'tgt-1',
        role: 'participant',
        exec_granted: false,
        created_at: baseNow,
        expires_at: null,
        revoked_at: null,
      },
    ];
    state.sessions.set('src-1\0deck_main_brain', { server_id: 'src-1', name: 'deck_main_brain', project_name: 'proj' });
    const partToken = await issueSharedMachineAuthorityForSession(state.db, {
      actorUserId: 'actor-2',
      sourceServerId: 'src-1',
      sessionName: 'deck_main_brain',
      shareTarget: { kind: 'main', serverId: 'src-1', sessionName: 'deck_main_brain' },
      actionId: 'act-1',
      signingKey: JWT_KEY,
      now: baseNow + 201,
    });
    expect(partToken).toBeTruthy();

    const p1 = await admitMachineActionCached(state.db, {
      token: partToken!,
      signingKey: JWT_KEY,
      authenticatedSourceServerId: 'src-1',
      sourceOwnerUserId: 'owner-1',
      targetServerId: 'tgt-1',
      action: MACHINE_ACTION.VIEW,
      now: baseNow + 201,
    });
    expect(p1.ok).toBe(true);

    vi.setSystemTime(baseNow + 351);
    const p2 = await admitMachineActionCached(state.db, {
      token: partToken!,
      signingKey: JWT_KEY,
      authenticatedSourceServerId: 'src-1',
      sourceOwnerUserId: 'owner-1',
      targetServerId: 'tgt-1',
      action: MACHINE_ACTION.VIEW,
      now: baseNow + 351,
    });
    expect(p2.ok).toBe(false);
  });

  it('wakes recheck and settles not_dispatched (403) on concurrent kill-switch or token revocation during intentStore.record', async () => {
    const state = createMockState();
    seedBasicOwnerTopology(state);
    const settled: string[] = [];
    const dispatchCount = { n: 0 };

    const ownerToken = await issueOwnerMachineAuthorityForSession(state.db, {
      actorUserId: 'owner-1',
      sourceServerId: 'src-1',
      sessionName: 'deck_owner_brain',
      projectName: 'proj',
      actionId: 'act-owner',
      now: Date.now(),
    });
    expect(ownerToken).toBeTruthy();

    let mode: 'exec_off' | 'revoke_grant' | 'unrelated_server' = 'exec_off';
    const intentStore: ExecIntentStore = {
      record: async () => {
        if (mode === 'exec_off') {
          state.servers.get('tgt-1')!.exec_enabled = false;
          invalidateMachineAdmissionCache(state.db, { serverId: 'tgt-1', reason: 'exec_enabled' });
        } else if (mode === 'revoke_grant') {
          revokeAllTurnAuthorityGrantsForServer('src-1');
        } else {
          // Unrelated server churn must NOT force a redundant DB recheck for owner-to-owner exec.
          invalidateMachineAdmissionCache(state.db, { serverId: 'unrelated-srv', reason: 'exec_enabled' });
        }
      },
      settle: async (_db, _cid, outcome) => { settled.push(outcome); },
    };
    const app = buildExecApp(state, intentStore, dispatchCount);

    // 1) Kill switch flips exec off during intentStore.record -> 403 exec_disabled, 0 dispatch, settled not_dispatched
    const r1 = await app.request('/api/machine/exec?serverId=tgt-1', {
      method: 'POST',
      headers: {
        ...daemonHeaders('src-1', 'tok-src-1'),
        [SHARED_MACHINE_AUTHORITY_HEADER]: ownerToken!,
      },
      body: JSON.stringify({ command: 'echo dangerous' }),
    });
    expect(r1.status).toBe(403);
    expect(await r1.json()).toMatchObject({ outcome: 'not_dispatched', reason: 'exec_disabled' });
    expect(dispatchCount.n).toBe(0);
    expect(settled).toEqual(['not_dispatched']);

    // 2) Turn authority grant revoked during intentStore.record -> 403 with AUTHORITY_DENIAL_HEADER
    state.servers.get('tgt-1')!.exec_enabled = true;
    mode = 'revoke_grant';
    const r2 = await app.request('/api/machine/exec?serverId=tgt-1', {
      method: 'POST',
      headers: {
        ...daemonHeaders('src-1', 'tok-src-1'),
        [SHARED_MACHINE_AUTHORITY_HEADER]: ownerToken!,
      },
      body: JSON.stringify({ command: 'echo dangerous' }),
    });
    expect(r2.status).toBe(403);
    expect(r2.headers.get(AUTHORITY_DENIAL_HEADER)).toBe(TURN_AUTHORITY_INVALIDATED_REASON);
    expect(dispatchCount.n).toBe(0);
    expect(settled).toEqual(['not_dispatched', 'not_dispatched']);

    // 3) Unrelated server invalidation during intentStore.record skips DB recheck cleanly
    const ownerToken2 = await issueOwnerMachineAuthorityForSession(state.db, {
      actorUserId: 'owner-1',
      sourceServerId: 'src-1',
      sessionName: 'deck_owner_brain',
      projectName: 'proj',
      actionId: 'act-owner-2',
      now: Date.now(),
    });
    // Warm first
    mode = 'unrelated_server';
    const warmRes = await app.request('/api/machine/exec?serverId=tgt-1', {
      method: 'POST',
      headers: {
        ...daemonHeaders('src-1', 'tok-src-1'),
        [SHARED_MACHINE_AUTHORITY_HEADER]: ownerToken2!,
      },
      body: JSON.stringify({ command: 'echo warm' }),
    });
    expect(warmRes.status).toBe(200);
    state.queryLog.length = 0;
    const r3 = await app.request('/api/machine/exec?serverId=tgt-1', {
      method: 'POST',
      headers: {
        ...daemonHeaders('src-1', 'tok-src-1'),
        [SHARED_MACHINE_AUTHORITY_HEADER]: ownerToken2!,
      },
      body: JSON.stringify({ command: 'echo fast' }),
    });
    expect(r3.status).toBe(200);
    expect(state.queryLog).toHaveLength(0);

    // 4) Delegated actor snapshot is maximally conservative (any invalidation fails freshness)
    const snap = captureMachineAdmissionEpoch(state.db, { sourceServerId: 'src-1', targetServerId: 'tgt-1', userId: 'owner-1' });
    invalidateMachineAdmissionCache(state.db, { serverId: 'other-srv' });
    expect(isMachineAdmissionSnapshotFresh(state.db, snap, {
      sourceServerId: 'src-1',
      targetServerId: 'tgt-1',
      userId: 'owner-1',
      delegatedActorUserId: 'actor-2',
    })).toBe(false);
  });

  it('propagates cross-pod PG NOTIFY invalidations and flushes entire local cache on disconnect/reconnect/malformed payload', async () => {
    const state = createMockState();
    seedBasicOwnerTopology(state);

    class FakePgClient extends EventEmitter implements PgListenerClient {
      listened: string[] = [];
      async connect() {}
      async query(sql: string) {
        this.listened.push(sql);
        return { rows: [] };
      }
      async end() {}
    }

    const clients: FakePgClient[] = [];
    const rebalancer = new DaemonPodRebalancer({
      podId: () => 'pod-a',
      pgClientFactory: () => {
        const c = new FakePgClient();
        clients.push(c);
        return c;
      },
    });
    setMachineAdmissionCacheNotifier((db, scope) => rebalancer.publishMachineAdmissionCacheInvalidation(db, scope));

    await rebalancer.start('postgres://localhost:5432/test', state.db);
    expect(clients[0]!.listened).toContain(`LISTEN ${MACHINE_ADMISSION_CACHE_NOTIFY_CHANNEL}`);

    // Publishing sends compact envelope on the right channel
    await invalidateMachineAdmissionCacheAndNotify(state.db, { serverId: 'tgt-1', reason: 'exec_enabled' });
    expect(state.notifications).toHaveLength(1);
    expect(state.notifications[0]!.channel).toBe(MACHINE_ADMISSION_CACHE_NOTIFY_CHANNEL);
    expect(JSON.parse(state.notifications[0]!.payload)).toMatchObject({
      originPodId: 'pod-a',
      serverId: 'tgt-1',
      reason: 'exec_enabled',
    });

    // Oversized serverIds list falls back to { all: true }
    state.notifications.length = 0;
    await rebalancer.publishMachineAdmissionCacheInvalidation(state.db, {
      serverIds: Array.from({ length: 600 }, (_, i) => `server-id-very-long-${i}`),
      reason: 'exec_disabled_all',
    });
    expect(JSON.parse(state.notifications[0]!.payload)).toMatchObject({
      originPodId: 'pod-a',
      all: true,
      reason: 'exec_disabled_all',
    });

    // Warm cache entries
    await resolveMachineTargetServerId(state.db, 'tgt-1');
    expect(getMachineAdmissionCacheStats(state.db).targetResolution.size).toBe(1);

    // Self-origin notify is ignored
    const skipped = handleMachineAdmissionCacheNotifyPayload(
      state.db,
      JSON.stringify({ originPodId: 'pod-a', serverId: 'tgt-1' }),
      'pod-a',
    );
    expect(skipped).toBe(false);
    expect(getMachineAdmissionCacheStats(state.db).targetResolution.size).toBe(1);

    // Remote-pod notify invalidates local cache immediately
    clients[0]!.emit('notification', {
      channel: MACHINE_ADMISSION_CACHE_NOTIFY_CHANNEL,
      payload: JSON.stringify({ originPodId: 'pod-b', serverId: 'tgt-1', reason: 'machine_revoked' }),
    });
    expect(getMachineAdmissionCacheStats(state.db).targetResolution.size).toBe(0);

    // Malformed / empty payload flushes all fail-closed
    await resolveMachineTargetServerId(state.db, 'tgt-1');
    expect(getMachineAdmissionCacheStats(state.db).targetResolution.size).toBe(1);
    clients[0]!.emit('notification', {
      channel: MACHINE_ADMISSION_CACHE_NOTIFY_CHANNEL,
      payload: '{bad json',
    });
    expect(getMachineAdmissionCacheStats(state.db).targetResolution.size).toBe(0);

    // Disconnect flushes entire local cache fail-closed
    await resolveMachineTargetServerId(state.db, 'tgt-1');
    expect(getMachineAdmissionCacheStats(state.db).targetResolution.size).toBe(1);
    clients[0]!.emit('end');
    expect(getMachineAdmissionCacheStats(state.db).targetResolution.size).toBe(0);

    await rebalancer.stop();
  });

  it('prevents in-flight invalidation stale writeback and lets post-invalidation callers fetch fresh data', async () => {
    const db = {} as Database;
    let callCount = 0;
    let releaseFirst!: (v: string) => void;
    let releaseSecond!: (v: string) => void;

    const first = withSubCacheLookup<string>(
      db,
      'targetResolution',
      'ref-1',
      1_000,
      { serverIds: ['ref-1'], userIdsKnown: false, teamIdsKnown: false },
      () => {
        callCount += 1;
        return new Promise<string>((resolve) => { releaseFirst = resolve; });
      },
      {
        toCache: (v) => ({ value: v, expiresAt: 1_000 + TARGET_RESOLUTION_CACHE_TTL_MS, tags: { serverIds: [v], userIdsKnown: true, teamIdsKnown: true } }),
        fromCache: (v) => v,
      },
    );

    // Invalidate by userId (not yet known on in-flight daemonAuth/admission lookup) while first is still running!
    invalidateMachineAdmissionCache(db, { userId: 'u-disabled', reason: 'account_disabled' });

    // Caller arriving AFTER invalidation MUST start a fresh lookup instead of joining stale `first`.
    const second = withSubCacheLookup<string>(
      db,
      'targetResolution',
      'ref-1',
      1_001,
      { serverIds: ['ref-1'], userIdsKnown: true, teamIdsKnown: true },
      () => {
        callCount += 1;
        return new Promise<string>((resolve) => { releaseSecond = resolve; });
      },
      {
        toCache: (v) => ({ value: v, expiresAt: 1_001 + TARGET_RESOLUTION_CACHE_TTL_MS, tags: { serverIds: [v], userIdsKnown: true, teamIdsKnown: true } }),
        fromCache: (v) => v,
      },
    );

    expect(callCount).toBe(2);

    // Late stale completion is discarded and MUST NOT populate cache or remove `second` from inFlight.
    releaseFirst('stale-id');
    releaseSecond('fresh-id');
    const [firstRes, secondRes] = await Promise.all([first, second]);
    expect(firstRes.result).toBe('fresh-id');
    expect(secondRes.result).toBe('fresh-id');
    expect(getMachineAdmissionCacheStats(db).targetResolution.staleWritebacksDiscarded).toBe(1);
    expect(getMachineAdmissionCacheStats(db).targetResolution.size).toBe(1);
    const cached = await withSubCacheLookup<string>(
      db,
      'targetResolution',
      'ref-1',
      1_002,
      { serverIds: ['ref-1'], userIdsKnown: true, teamIdsKnown: true },
      async () => 'should-not-run',
      { fromCache: (v) => v },
    );
    expect(cached).toEqual({ result: 'fresh-id', hit: true, coalesced: false, cacheExpiresAt: 1_001 + TARGET_RESOLUTION_CACHE_TTL_MS, dbEpoch: null });
  });

  it('isolates caches per Database instance, evicts LRU, bypasses on resolveAuthOutcomeFresh, and never caches negative outcomes', async () => {
    const stateA = createMockState();
    const stateB = createMockState();
    seedBasicOwnerTopology(stateA);
    seedBasicOwnerTopology(stateB);

    await resolveMachineTargetServerId(stateA.db, 'tgt-1');
    expect(getMachineAdmissionCacheStats(stateA.db).targetResolution.size).toBe(1);
    expect(getMachineAdmissionCacheStats(stateB.db).targetResolution.size).toBe(0);

    // Negative outcomes never cached
    expect(await resolveMachineTargetServerId(stateA.db, 'does-not-exist')).toBeNull();
    expect(getMachineAdmissionCacheStats(stateA.db).targetResolution.size).toBe(1);

    // Participant / invalid CLI policy never touches or populates cache
    expect(await resolveHostCliControlPolicy(stateA.db, { sourceServerId: 'src-1', sourceOwnerUserId: 'owner-1', authorityKind: 'participant' })).toEqual({ enabled: false });
    expect(await resolveHostCliControlPolicy(stateA.db, { sourceServerId: 'src-1', sourceOwnerUserId: 'owner-1', authorityKind: 'invalid' })).toEqual({ enabled: false });
    expect(getMachineAdmissionCacheStats(stateA.db).hostCliPolicy.size).toBe(0);

    // resolveAuthOutcomeFresh always hits DB even when daemon auth cache is warm
    const app = new Hono<{ Bindings: Env }>();
    app.post('/api/machine/exec', async (c) => {
      const a1 = await resolveAuth(c);
      stateA.queryLog.length = 0;
      const a2 = await resolveAuthOutcomeFresh(c);
      return c.json({ a1: Boolean(a1), a2: Boolean(a2.auth), queries: stateA.queryLog.length });
    });
    const res = await app.request('/api/machine/exec', {
      method: 'POST',
      headers: daemonHeaders('src-1', 'tok-src-1'),
    }, { DB: stateA.db, JWT_SIGNING_KEY: JWT_KEY } as unknown as Env);
    const body = await res.json() as { a1: boolean; a2: boolean; queries: number };
    expect(body).toEqual({ a1: true, a2: true, queries: 1 });

    // TTL constants match brief expectations
    expect(DAEMON_AUTH_CACHE_TTL_MS).toBe(5_000);
    expect(TARGET_RESOLUTION_CACHE_TTL_MS).toBe(10_000);
    expect(HOST_CLI_POLICY_CACHE_TTL_MS).toBe(5_000);
    expect(MACHINE_ACTION_ADMISSION_CACHE_TTL_MS).toBe(5_000);

    // Plugin ref change invalidates hostCliPolicy hit cleanly
    stateA.servers.get('src-1')!.cli_control_enabled = true;
    const pol1 = await resolveHostCliControlPolicyCached(stateA.db, { sourceServerId: 'src-1', sourceOwnerUserId: 'owner-1', authorityKind: 'absent' });
    expect(pol1.enabled).toBe(true);
    __setLoadedEnterpriseServerPluginForTests({} as never);
    stateA.queryLog.length = 0;
    const pol2 = await resolveHostCliControlPolicyCached(stateA.db, { sourceServerId: 'src-1', sourceOwnerUserId: 'owner-1', authorityKind: 'absent' });
    expect(pol2.enabled).toBe(true);
    expect(stateA.queryLog.length).toBeGreaterThan(0);

    // Check LRU eviction bound (targetResolution max = 4096) and TTL expiry
    const lruDb = {} as Database;
    for (let i = 0; i < 4_105; i++) {
      await withSubCacheLookup<string>(
        lruDb,
        'targetResolution',
        `k-${i}`,
        1_000,
        { serverIds: [`k-${i}`], userIdsKnown: true, teamIdsKnown: true },
        async () => `v-${i}`,
        {
          toCache: (v) => ({ value: v, expiresAt: 1_000 + TARGET_RESOLUTION_CACHE_TTL_MS, tags: { serverIds: [v], userIdsKnown: true, teamIdsKnown: true } }),
          fromCache: (v) => v,
        },
      );
    }
    const lruStats = getMachineAdmissionCacheStats(lruDb).targetResolution;
    expect(lruStats.size).toBe(4_096);
    expect(lruStats.evictions).toBe(9);
    // Past TTL: expired entry misses and reloads
    const expiredLookup = await withSubCacheLookup<string>(
      lruDb,
      'targetResolution',
      'k-4104',
      1_000 + TARGET_RESOLUTION_CACHE_TTL_MS + 1,
      { serverIds: ['k-4104'], userIdsKnown: true, teamIdsKnown: true },
      async () => 'reloaded',
      { fromCache: (v) => v },
    );
    expect(expiredLookup).toEqual({ result: 'reloaded', hit: false, coalesced: false, dbEpoch: null });

    clearMachineAdmissionCacheForTests(stateA.db);
    expect(getMachineAdmissionCacheStats(stateA.db).hostCliPolicy.size).toBe(0);
  });

  // ── Round 2 P0 regression counterexamples ────────────────────────────────

  it('P0-1: blocks in-flight POST, /list, and /stop on source daemon Bearer rotation during intentStore.record or missing spy metadata', async () => {
    const state = createMockState();
    seedBasicOwnerTopology(state);
    const settled: string[] = [];
    const dispatchCount = { n: 0 };

    let rotateDuringRecord = false;
    let recheckBounceOnce = false;
    const intentStore: ExecIntentStore = {
      record: async () => {
        if (rotateDuringRecord) {
          state.servers.get('src-1')!.token_hash = sha256('rotated-token');
          invalidateMachineAdmissionCache(state.db, { serverId: 'src-1', userId: 'owner-1', reason: 'token_rotated' });
        }
        if (recheckBounceOnce) {
          // Force slow recheck path and rotate while recheck is running.
          invalidateMachineAdmissionCache(state.db, { serverId: 'src-1', userId: 'owner-1', reason: 'cli_control' });
          let bounced = false;
          state.onQuery = async () => {
            if (!bounced) {
              bounced = true;
              state.servers.get('src-1')!.token_hash = sha256('rotated-during-recheck');
              invalidateMachineAdmissionCache(state.db, { serverId: 'src-1', userId: 'owner-1', reason: 'token_rotated' });
            }
          };
        }
      },
      settle: async (_db, _cid, outcome) => { settled.push(outcome); },
    };
    const app = buildExecApp(state, intentStore, dispatchCount);

    // Warm cache first
    const warm = await app.request('/api/machine/exec?serverId=tgt-1', {
      method: 'POST',
      headers: daemonHeaders('src-1', 'tok-src-1'),
      body: JSON.stringify({ command: 'echo warm' }),
    });
    expect(warm.status).toBe(200);
    expect(dispatchCount.n).toBe(1);

    // POST / + /list + /stop all reject with 401 and settle not_dispatched when Bearer rotates mid-intent.
    for (const [path, body] of [
      ['/api/machine/exec?serverId=tgt-1', JSON.stringify({ command: 'echo danger' })],
      ['/api/machine/exec/list?serverId=tgt-1', '{}'],
      ['/api/machine/exec/stop?serverId=tgt-1', JSON.stringify({ all: true })],
    ] as const) {
      state.servers.get('src-1')!.token_hash = sha256('tok-src-1');
      invalidateMachineAdmissionCache(state.db, { serverId: 'src-1', userId: 'owner-1', reason: 'token_rotated' });
      const beforeDispatch = dispatchCount.n;
      const beforeSettled = settled.length;
      rotateDuringRecord = true;
      const r = await app.request(path, {
        method: 'POST',
        headers: daemonHeaders('src-1', 'tok-src-1'),
        body,
      });
      rotateDuringRecord = false;
      expect(r.status).toBe(401);
      expect(dispatchCount.n).toBe(beforeDispatch);
      expect(settled.slice(beforeSettled)).toEqual(['not_dispatched']);
    }

    // Revocation occurring DURING slow recheck fails closed 401 + not_dispatched.
    state.servers.get('src-1')!.token_hash = sha256('tok-src-1');
    invalidateMachineAdmissionCache(state.db, { serverId: 'src-1', userId: 'owner-1', reason: 'token_rotated' });
    recheckBounceOnce = true;
    const beforeRecheckBounce = dispatchCount.n;
    const rBounce = await app.request('/api/machine/exec?serverId=tgt-1', {
      method: 'POST',
      headers: daemonHeaders('src-1', 'tok-src-1'),
      body: JSON.stringify({ command: 'echo race' }),
    });
    recheckBounceOnce = false;
    state.onQuery = undefined;
    expect(rBounce.status).toBe(401);
    expect(dispatchCount.n).toBe(beforeRecheckBounce);
    expect(settled.at(-1)).toBe('not_dispatched');

    // Missing admission metadata (spy bypassing helper) forces authoritative fresh recheck.
    state.servers.get('src-1')!.token_hash = sha256('tok-src-1');
    invalidateMachineAdmissionCache(state.db, { serverId: 'src-1', userId: 'owner-1', reason: 'token_rotated' });
    const spy = vi.spyOn(sharedMachineAuthority, 'admitMachineActionCached').mockResolvedValueOnce({
      ok: true,
      target: {
        id: 'tgt-1',
        node_id: '9988776655',
        user_id: 'owner-1',
        node_role: NODE_ROLE.CONTROLLED,
        exec_enabled: true,
        revoked_at: null,
        access_role: 'owner',
        access_source: 'owner',
        exec_granted: true,
        access_expires_at: null,
      } as never,
    });
    state.servers.get('tgt-1')!.exec_enabled = false;
    const rSpy = await app.request('/api/machine/exec?serverId=tgt-1', {
      method: 'POST',
      headers: daemonHeaders('src-1', 'tok-src-1'),
      body: JSON.stringify({ command: 'echo spy-bypass' }),
    });
    spy.mockRestore();
    expect(rSpy.status).toBe(403);
    expect(await rSpy.json()).toMatchObject({ reason: 'exec_disabled' });
    expect(settled.at(-1)).toBe('not_dispatched');
  });

  it('P0-2: bypasses cache while listener disconnected, reconnects with full flush, bumps DB epoch on dropped NOTIFY, and publishes independent of LISTEN', async () => {
    const state = createMockState();
    seedBasicOwnerTopology(state);
    // Track DB epoch table in mock (seed high `__global__` to prove per-key +1 is never masked by MAX!)
    const epochs = new Map<string, number>([['__global__', 50]]);
    const origQueryOne = state.db.queryOne.bind(state.db);
    state.db.queryOne = async <T>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const lower = sql.replace(/\s+/g, ' ').trim().toLowerCase();
      if (lower.includes('from machine_admission_epochs') && lower.includes('coalesce(sum(epoch), 0)')) {
        const keys = [...new Set((params[0] as string[]) ?? ['__global__'])];
        const sum = keys.reduce((acc, k) => acc + (epochs.get(k) ?? 0), 0);
        return { epoch: String(sum) } as T;
      }
      if (lower.includes('insert into machine_admission_epochs') && lower.includes('pg_notify')) {
        const keys = (params[0] as string[]) ?? ['__global__'];
        let max = 0;
        for (const k of keys) {
          const next = (epochs.get(k) ?? 0) + 1;
          epochs.set(k, next);
          if (next > max) max = next;
        }
        state.notifications.push({ channel: String(params[2]), payload: String(params[3]) });
        return { max_epoch: String(max) } as T;
      }
      return origQueryOne<T>(sql, params);
    };

    class FakePgClient extends EventEmitter implements PgListenerClient {
      listened: string[] = [];
      async connect() {}
      async query(sql: string) {
        this.listened.push(sql);
        return { rows: [] };
      }
      async end() {}
    }

    vi.useFakeTimers();
    const clients: FakePgClient[] = [];
    const rebalancer = new DaemonPodRebalancer({
      podId: () => 'pod-a',
      pgClientFactory: () => {
        const c = new FakePgClient();
        clients.push(c);
        return c;
      },
    });
    await rebalancer.start('postgres://localhost:5432/test', state.db);
    expect(isMachineAdmissionCacheSyncHealthy(state.db)).toBe(true);

    // Warm cache while healthy
    expect(await resolveMachineTargetServerId(state.db, 'tgt-1')).toBe('tgt-1');
    expect(getMachineAdmissionCacheStats(state.db).targetResolution.size).toBe(1);

    // Disconnect -> marks unhealthy, clears cache, AND refuses to refill cache while disconnected!
    clients[0]!.emit('end');
    expect(isMachineAdmissionCacheSyncHealthy(state.db)).toBe(false);
    expect(getMachineAdmissionCacheStats(state.db).targetResolution.size).toBe(0);
    await resolveMachineTargetServerId(state.db, 'tgt-1');
    expect(getMachineAdmissionCacheStats(state.db).targetResolution.size).toBe(0);

    // Writer mutation while listener is disconnected STILL bumps DB epoch and emits pg_notify!
    state.notifications.length = 0;
    await invalidateMachineAdmissionCacheAndNotify(state.db, { serverId: 'tgt-1', reason: 'exec_enabled' });
    expect(state.notifications).toHaveLength(1);
    expect(state.notifications[0]!.channel).toBe(MACHINE_ADMISSION_CACHE_NOTIFY_CHANNEL);
    expect(epochs.get('server:tgt-1')).toBe(1);

    // Real reconnect: advance timer so second FakePgClient connects, resubscribes LISTEN, flushes, and re-enables cache!
    await vi.advanceTimersByTimeAsync(1_100);
    expect(clients.length).toBeGreaterThanOrEqual(2);
    expect(clients[1]!.listened).toContain(`LISTEN ${MACHINE_ADMISSION_CACHE_NOTIFY_CHANNEL}`);
    expect(isMachineAdmissionCacheSyncHealthy(state.db)).toBe(true);
    await resolveMachineTargetServerId(state.db, 'tgt-1');
    expect(getMachineAdmissionCacheStats(state.db).targetResolution.size).toBe(1);

    // Dropped NOTIFY simulation: DB epoch bumps behind local cache's back; intentStore.record returns higher epoch -> 403!
    vi.useRealTimers();
    const dispatchCount = { n: 0 };
    const settled: string[] = [];
    const intentStore: ExecIntentStore = {
      record: async (_db, intent) => {
        const admKeys = [...new Set(intent.admissionScopeKeys ?? ['__global__'])];
        const authKeys = [...new Set(intent.authScopeKeys ?? ['__global__'])];
        return {
          admissionEpoch: admKeys.reduce((acc, k) => acc + (epochs.get(k) ?? 0), 0),
          authEpoch: authKeys.reduce((acc, k) => acc + (epochs.get(k) ?? 0), 0),
        };
      },
      settle: async (_db, _cid, outcome) => { settled.push(outcome); },
    };
    const app = buildExecApp(state, intentStore, dispatchCount);
    expect((await app.request('/api/machine/exec?serverId=tgt-1', {
      method: 'POST',
      headers: daemonHeaders('src-1', 'tok-src-1'),
      body: JSON.stringify({ command: 'echo ok' }),
    })).status).toBe(200);
    // Remote pod revokes exec and bumps ONLY `server:tgt-1` by +1 (still far below `__global__=50`!) WITHOUT delivering NOTIFY.
    state.servers.get('tgt-1')!.exec_enabled = false;
    epochs.set('server:tgt-1', (epochs.get('server:tgt-1') ?? 0) + 1);
    const blocked = await app.request('/api/machine/exec?serverId=tgt-1', {
      method: 'POST',
      headers: daemonHeaders('src-1', 'tok-src-1'),
      body: JSON.stringify({ command: 'echo stale-notify' }),
    });
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toMatchObject({ reason: 'exec_disabled' });
    expect(settled.at(-1)).toBe('not_dispatched');

    await rebalancer.stop();
  });

  it('P0-3: invalidates CLI control and share changes synchronously BEFORE slow logAudit or bridge I/O finishes', async () => {
    const state = createMockState();
    seedBasicOwnerTopology(state);
    state.servers.get('src-1')!.cli_control_enabled = true;
    state.servers.get('src-1')!.cli_control_team_ids = ['team-a'];
    state.machineGroups.push({ server_id: 'tgt-1', team_id: 'team-a' });

    let releaseAudit!: () => void;
    const auditStarted = new Promise<void>((resolve) => {
      vi.spyOn(auditModule, 'logAudit').mockImplementation(async () => {
        resolve();
        await new Promise<void>((r) => { releaseAudit = r; });
      });
    });

    const app = buildExecApp(state, { record: async () => {}, settle: async () => {} }, { n: 0 });
    const ownerJwt = signJwt({ sub: 'owner-1', role: 'member', iat: Math.floor(Date.now() / 1000) }, JWT_KEY);

    // Warm CLI control cache
    expect((await resolveHostCliControlPolicyCached(state.db, {
      sourceServerId: 'src-1',
      sourceOwnerUserId: 'owner-1',
      authorityKind: 'absent',
    })).enabled).toBe(true);

    // Start PATCH /api/server/src-1/cli-control with enabled:false; audit hangs!
    const patchPromise = app.request('/api/server/src-1/cli-control', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerJwt}` },
      body: JSON.stringify({ enabled: false }),
    });
    await auditStarted;

    // Even BEFORE logAudit resolves, cache is ALREADY invalidated and reads disabled!
    expect(await resolveHostCliControlPolicyCached(state.db, {
      sourceServerId: 'src-1',
      sourceOwnerUserId: 'owner-1',
      authorityKind: 'absent',
    })).toEqual({ enabled: false });

    releaseAudit();
    expect((await patchPromise).status).toBe(200);
  });

  it('P0-4: invalidates on team creation, controlled-node host-link changes, and session project rename', async () => {
    const state = createMockState();
    seedBasicOwnerTopology(state);
    state.users.set('solo-1', { id: 'solo-1', username: 'solo', display_name: 'Solo', status: USER_STATUS.ACTIVE, is_admin: false, sessions_valid_after: 0 });
    state.servers.set('src-solo', {
      ...state.servers.get('src-1')!,
      id: 'src-solo',
      user_id: 'solo-1',
      cli_control_enabled: true,
      cli_control_team_ids: null,
    });

    // 1) POST /api/team invalidates own_solo -> teams immediately
    expect(await resolveHostCliControlPolicyCached(state.db, {
      sourceServerId: 'src-solo',
      sourceOwnerUserId: 'solo-1',
      authorityKind: 'absent',
    })).toMatchObject({ enabled: true, mode: 'own_solo' });

    const origExecute = state.db.execute.bind(state.db);
    state.db.execute = async (sql: string, params: unknown[] = []) => {
      const lower = sql.toLowerCase();
      if (lower.includes('insert into teams')) {
        state.teams.set(String(params[0]), { id: String(params[0]), name: String(params[1]) });
      }
      if (lower.includes('insert into team_members')) {
        state.teamMembers.push({ team_id: String(params[0]), user_id: String(params[1]), role: String(params[2]) });
      }
      if (lower.includes('update servers set host_server_id = $2')) {
        const srv = state.servers.get(String(params[0]));
        if (srv) srv.host_server_id = params[1] === null ? null : String(params[1]);
      }
      if (lower.includes('update sessions set project_name = $1')) {
        const sess = state.sessions.get(`${params[2]}\0${params[3]}`);
        if (sess) sess.project_name = String(params[0]);
      }
      return origExecute(sql, params);
    };

    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.env = { DB: state.db, JWT_SIGNING_KEY: JWT_KEY } as unknown as Env;
      await next();
    });
    app.route('/api/team', teamRoutes);
    app.route('/api/machines', machinesRoutes);
    app.route('/api/server', sessionMgmtRoutes);
    const soloJwt = signJwt({ sub: 'solo-1', role: 'member', iat: Math.floor(Date.now() / 1000) }, JWT_KEY);
    const createTeamRes = await app.request('/api/team', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${soloJwt}` },
      body: JSON.stringify({ name: 'First Team' }),
    });
    expect(createTeamRes.status).toBe(201);
    const afterTeamCreate = await resolveHostCliControlPolicyCached(state.db, {
      sourceServerId: 'src-solo',
      sourceOwnerUserId: 'solo-1',
      authorityKind: 'absent',
    });
    expect(afterTeamCreate).toMatchObject({ enabled: true, mode: 'teams' });

    // 2) setControlledNodeHost invalidates old host, new host, and linked node
    state.servers.get('tgt-1')!.host_server_id = 'src-1';
    const epochBeforeLink = getMachineAdmissionCacheStats(state.db).epoch;
    await setControlledNodeHost(state.db, { userId: 'owner-1', nodeServerId: 'tgt-1', hostServerId: null });
    expect(getMachineAdmissionCacheStats(state.db).epoch).toBeGreaterThan(epochBeforeLink);
    expect(state.servers.get('tgt-1')!.host_server_id).toBeNull();

    // 3) updateProjectName invalidates hot turn grant binding so project rename is immediately enforced
    state.sessions.set('src-1\0deck_main_brain', { server_id: 'src-1', name: 'deck_main_brain', project_name: 'proj-old' });
    state.shares.push({
      id: 'sh-proj',
      server_id: 'src-1',
      target_user_id: 'actor-2',
      target_kind: 'main',
      target_ref: 'deck_main_brain',
      role: 'participant',
      exec_granted: false,
      created_at: Date.now() - 1000,
      expires_at: null,
      revoked_at: null,
    });
    state.shares.push({
      id: 'sh-tgt-proj',
      server_id: 'tgt-1',
      target_user_id: 'actor-2',
      target_kind: 'server',
      target_ref: 'tgt-1',
      role: 'participant',
      exec_granted: false,
      created_at: Date.now() - 1000,
      expires_at: null,
      revoked_at: null,
    });
    const projToken = await issueSharedMachineAuthorityForSession(state.db, {
      actorUserId: 'actor-2',
      sourceServerId: 'src-1',
      sessionName: 'deck_main_brain',
      shareTarget: { kind: 'main', serverId: 'src-1', sessionName: 'deck_main_brain' },
      actionId: 'act-proj',
      signingKey: JWT_KEY,
      now: Date.now(),
    });
    expect(projToken).toBeTruthy();
    expect((await admitMachineActionCached(state.db, {
      token: projToken!,
      signingKey: JWT_KEY,
      authenticatedSourceServerId: 'src-1',
      sourceOwnerUserId: 'owner-1',
      targetServerId: 'tgt-1',
      action: MACHINE_ACTION.VIEW,
      now: Date.now(),
    })).ok).toBe(true);
    await updateProjectName(state.db, 'src-1', 'deck_main_brain', 'proj-new');
    expect((await admitMachineActionCached(state.db, {
      token: projToken!,
      signingKey: JWT_KEY,
      authenticatedSourceServerId: 'src-1',
      sourceOwnerUserId: 'owner-1',
      targetServerId: 'tgt-1',
      action: MACHINE_ACTION.VIEW,
      now: Date.now(),
    })).ok).toBe(false);
  });

  it('P0-5: discards stale in-flight numeric nodeId lookup when revoked by canonical serverId mid-flight', async () => {
    const state = createMockState();
    seedBasicOwnerTopology(state);

    let pauseOnce = true;
    let releaseLookup!: () => void;
    const lookupPaused = new Promise<void>((resolve) => {
      state.onQuery = async (sql) => {
        if (pauseOnce && sql.toLowerCase().includes("node_role = 'controlled' and node_id = $1")) {
          pauseOnce = false;
          resolve();
          await new Promise<void>((r) => { releaseLookup = r; });
        }
      };
    });

    const pendingAlias = resolveMachineTargetServerId(state.db, '9988776655');
    await lookupPaused;

    // Revoke by internal serverId `tgt-1` while numeric alias lookup is paused!
    state.servers.get('tgt-1')!.revoked_at = Date.now();
    invalidateMachineAdmissionCache(state.db, { serverId: 'tgt-1', reason: 'machine_revoked' });

    releaseLookup();
    expect(await pendingAlias).toBeNull();
    expect(getMachineAdmissionCacheStats(state.db).targetResolution.size).toBe(0);
    expect(await resolveMachineTargetServerId(state.db, '9988776655')).toBeNull();
  });

  it('P0-6: singleflight followers keep admissionExpiry metadata and re-check expiry against their own clock', async () => {
    vi.useFakeTimers();
    const baseNow = 1_700_000_000_000;
    vi.setSystemTime(baseNow);
    const state = createMockState();
    seedBasicOwnerTopology(state);
    state.shares.push({
      id: 'sh-exp',
      server_id: 'tgt-1',
      target_user_id: 'actor-2',
      target_kind: 'server',
      target_ref: 'tgt-1',
      role: 'participant',
      exec_granted: true,
      created_at: baseNow - 1000,
      expires_at: baseNow + 100,
      revoked_at: null,
    });

    let pause = true;
    let release!: () => void;
    const paused = new Promise<void>((resolve) => {
      state.onQuery = async (sql) => {
        if (pause && sql.toLowerCase().includes('as access_role')) {
          pause = false;
          resolve();
          await new Promise<void>((r) => { release = r; });
        }
      };
    });

    const leaderPromise = admitMachineActionCached(state.db, {
      token: undefined,
      signingKey: JWT_KEY,
      authenticatedSourceServerId: 'src-1',
      sourceOwnerUserId: 'actor-2',
      targetServerId: 'tgt-1',
      action: MACHINE_ACTION.EXEC,
      now: baseNow,
    });
    await paused;

    // Follower #1 joins BEFORE expiry -> succeeds AND retains getAdmissionExpiry metadata!
    const followerValidPromise = admitMachineActionCached(state.db, {
      token: undefined,
      signingKey: JWT_KEY,
      authenticatedSourceServerId: 'src-1',
      sourceOwnerUserId: 'actor-2',
      targetServerId: 'tgt-1',
      action: MACHINE_ACTION.EXEC,
      now: baseNow + 50,
    });
    // Follower #2 joins AFTER expiry -> MUST NOT reuse leader's allowed result!
    const followerExpiredPromise = admitMachineActionCached(state.db, {
      token: undefined,
      signingKey: JWT_KEY,
      authenticatedSourceServerId: 'src-1',
      sourceOwnerUserId: 'actor-2',
      targetServerId: 'tgt-1',
      action: MACHINE_ACTION.EXEC,
      now: baseNow + 150,
    });

    release();
    const [leader, followerValid, followerExpired] = await Promise.all([
      leaderPromise,
      followerValidPromise,
      followerExpiredPromise,
    ]);
    expect(leader.ok).toBe(true);
    expect(followerValid.ok).toBe(true);
    expect(getAdmissionExpiry(followerValid)).toBe(baseNow + 100);
    expect(followerExpired.ok).toBe(false);
  });

  it('P0-7: bounds concurrent unique in-flight keys, allows same-key coalescing at cap, and recovers after settlement', async () => {
    const db = {} as Database;
    setSubCacheMaxInFlightForTests(db, 'targetResolution', 2);

    const gates: Array<() => void> = [];
    const started: string[] = [];
    const makeSlow = (key: string) => withSubCacheLookup<string>(
      db,
      'targetResolution',
      key,
      1_000,
      { serverIds: [key], serverIdsKnown: true, userIdsKnown: true, teamIdsKnown: true },
      () => new Promise<string>((resolve) => {
        started.push(key);
        gates.push(() => resolve(`val-${key}`));
      }),
      {
        toCache: (v) => ({ value: v, expiresAt: 10_000, tags: { serverIds: [key], serverIdsKnown: true, userIdsKnown: true, teamIdsKnown: true } }),
        fromCache: (v) => v,
      },
    );

    const p1 = makeSlow('k1');
    const p2 = makeSlow('k2');
    // Same-key coalescing MUST still succeed when inFlight is at cap (2/2).
    const p1Coalesced = makeSlow('k1');
    // 3rd distinct key MUST fail closed without starting a 3rd loader.
    await expect(makeSlow('k3')).rejects.toBeInstanceOf(MachineAdmissionCacheOverloadedError);
    expect(started).toEqual(['k1', 'k2']);

    // Release k1 -> frees capacity -> k3 succeeds!
    gates[0]!();
    expect((await p1).result).toBe('val-k1');
    expect((await p1Coalesced).result).toBe('val-k1');
    const p3 = makeSlow('k3');
    gates[1]!();
    gates[2]!();
    expect((await p2).result).toBe('val-k2');
    expect((await p3).result).toBe('val-k3');
    expect(getMachineAdmissionCacheStats(db).targetResolution.overloaded).toBe(1);
    expect(getMachineAdmissionCacheStats(db).targetResolution.inFlight).toBe(0);
  });

  it('R2 P0-1: cold admission never re-stamps stale CLI policy, and barrier-less default helpers bypass positive cache', async () => {
    const state = createMockState();
    seedBasicOwnerTopology(state);
    state.users.set('other-owner', { id: 'other-owner', username: 'other', display_name: 'Other', status: USER_STATUS.ACTIVE, is_admin: false, sessions_valid_after: 0 });
    state.servers.get('src-1')!.cli_control_enabled = true;
    state.servers.get('src-1')!.cli_control_team_ids = ['team-a'];
    state.servers.get('tgt-1')!.user_id = 'other-owner';
    state.machineGroups.push({ server_id: 'tgt-1', team_id: 'team-a' });
    // Shared source host: once CLI control is disabled, absent-header owner requests MUST be refused (403).
    state.shares.push({
      id: 'sh-src-1',
      server_id: 'src-1',
      target_user_id: 'other-owner',
      target_kind: 'server',
      target_ref: 'src-1',
      role: 'viewer',
      exec_granted: false,
      expires_at: null,
      revoked_at: null,
      created_at: Date.now(),
    });

    const epochs = new Map<string, number>([['__global__', 0]]);
    const origQueryOne = state.db.queryOne.bind(state.db);
    state.db.queryOne = async <T>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const lower = sql.replace(/\s+/g, ' ').trim().toLowerCase();
      if (lower.includes('from machine_admission_epochs') && lower.includes('coalesce(sum(epoch), 0)')) {
        const keys = [...new Set((params[0] as string[]) ?? ['__global__'])];
        return { epoch: String(keys.reduce((acc, k) => acc + (epochs.get(k) ?? 0), 0)) } as T;
      }
      return origQueryOne<T>(sql, params);
    };

    // Warm ONLY hostCliPolicy cache (admission & daemonAuth are still cold).
    expect((await resolveHostCliControlPolicyCached(state.db, {
      sourceServerId: 'src-1',
      sourceOwnerUserId: 'owner-1',
      authorityKind: 'absent',
    })).enabled).toBe(true);
    expect(getMachineAdmissionCacheStats(state.db).hostCliPolicy.size).toBe(1);

    // Disable CLI in DB and bump DB epochs WITHOUT delivering local NOTIFY.
    state.servers.get('src-1')!.cli_control_enabled = false;
    epochs.set('server:src-1', 1);
    epochs.set('user:owner-1', 1);

    // Cold POST /api/machine/exec MUST fetch fresh CLI inside loadAdmission and refuse 403!
    const dispatchCount = { n: 0 };
    const app = buildExecApp(state, {
      record: async (_db, intent) => {
        const admKeys = [...new Set(intent.admissionScopeKeys ?? ['__global__'])];
        const authKeys = [...new Set(intent.authScopeKeys ?? ['__global__'])];
        return {
          admissionEpoch: admKeys.reduce((acc, k) => acc + (epochs.get(k) ?? 0), 0),
          authEpoch: authKeys.reduce((acc, k) => acc + (epochs.get(k) ?? 0), 0),
        };
      },
      settle: async () => {},
    }, dispatchCount);
    const res = await app.request('/api/machine/exec?serverId=tgt-1', {
      method: 'POST',
      headers: daemonHeaders('src-1', 'tok-src-1'),
      body: JSON.stringify({ command: 'echo stale-cli' }),
    });
    expect(res.status).toBe(403);
    expect(dispatchCount.n).toBe(0);

    // Default barrier-less helpers bypass positive caches completely.
    clearMachineAdmissionCacheForTests(state.db);
    state.servers.get('tgt-1')!.user_id = 'owner-1';
    state.servers.get('src-1')!.cli_control_enabled = true;
    await resolveHostCliControlPolicy(state.db, { sourceServerId: 'src-1', sourceOwnerUserId: 'owner-1', authorityKind: 'absent' });
    await admitMachineAction(state.db, {
      signingKey: JWT_KEY,
      authenticatedSourceServerId: 'src-1',
      sourceOwnerUserId: 'owner-1',
      targetServerId: 'tgt-1',
      action: MACHINE_ACTION.EXEC,
      now: Date.now(),
    });
    const stats = getMachineAdmissionCacheStats(state.db);
    expect(stats.hostCliPolicy.size).toBe(0);
    expect(stats.admission.size).toBe(0);

    // Default resolveAuth also bypasses cross-request daemonAuth cache; resolveAuthCached populates it.
    const checkApp = new Hono<{ Bindings: Env }>();
    checkApp.get('/default', async (c) => { await resolveAuth(c); return c.text('ok'); });
    checkApp.get('/cached', async (c) => { await resolveAuthCached(c); return c.text('ok'); });
    const env = { DB: state.db, JWT_SIGNING_KEY: JWT_KEY } as unknown as Env;
    await checkApp.request('/default', { headers: daemonHeaders('src-1', 'tok-src-1') }, env);
    expect(getMachineAdmissionCacheStats(state.db).daemonAuth.size).toBe(0);
    await checkApp.request('/cached', { headers: daemonHeaders('src-1', 'tok-src-1') }, env);
    expect(getMachineAdmissionCacheStats(state.db).daemonAuth.size).toBe(1);
  });

  it('R2 P0-2: 42P01 is never sticky and missing intent epoch forces authoritative fallback', async () => {
    const state = createMockState();
    seedBasicOwnerTopology(state);
    let tableExists = false;
    const origQueryOne = state.db.queryOne.bind(state.db);
    state.db.queryOne = async <T>(sql: string, params: unknown[] = []): Promise<T | null> => {
      if (sql.toLowerCase().includes('from machine_admission_epochs')) {
        if (!tableExists) {
          const err = new Error('relation "machine_admission_epochs" does not exist') as Error & { code?: string };
          err.code = '42P01';
          throw err;
        }
        return { epoch: '7' } as T;
      }
      return origQueryOne<T>(sql, params);
    };
    expect(await readDbAdmissionEpoch(state.db, ['__global__'])).toBeUndefined();
    tableExists = true;
    // Self-heals immediately once table exists!
    expect(await readDbAdmissionEpoch(state.db, ['__global__'])).toBe(7);

    // If intent returns null while cached dbEpoch is a number (e.g. partial failure), fallback MUST block revoked node!
    const dispatchCount = { n: 0 };
    const settled: string[] = [];
    const app = buildExecApp(state, {
      record: async () => {
        state.servers.get('tgt-1')!.exec_enabled = false;
        return { admissionEpoch: null, authEpoch: null };
      },
      settle: async (_db, _cid, outcome) => { settled.push(outcome); },
    }, dispatchCount);
    const res = await app.request('/api/machine/exec?serverId=tgt-1', {
      method: 'POST',
      headers: daemonHeaders('src-1', 'tok-src-1'),
      body: JSON.stringify({ command: 'echo null-intent' }),
    });
    expect(res.status).toBe(403);
    expect(settled).toEqual(['not_dispatched']);
    expect(dispatchCount.n).toBe(0);
  });

  it('R2 P0-4: throws MachineAdmissionCacheStaleError on retry exhaustion and blocks slow recheck crossing share expiry', async () => {
    const db = {} as Database;
    let loadCalls = 0;
    await expect(withSubCacheLookup<string>(
      db,
      'targetResolution',
      'churn-key',
      1_000,
      { serverIds: ['s1'], serverIdsKnown: true, userIdsKnown: true, teamIdsKnown: true },
      async () => {
        loadCalls += 1;
        // Every load is invalidated mid-flight -> retries exhaust -> MUST throw, NEVER return stale 'ok'!
        invalidateMachineAdmissionCache(db, { serverId: 's1', reason: 'churn' });
        return `stale-${loadCalls}`;
      },
      {
        toCache: (v) => ({ value: v, expiresAt: 10_000, tags: { serverIds: ['s1'], serverIdsKnown: true, userIdsKnown: true, teamIdsKnown: true } }),
        fromCache: (v) => v,
      },
    )).rejects.toBeInstanceOf(MachineAdmissionCacheStaleError);
    expect(loadCalls).toBe(3);

    // Slow fallback recheck crossing access_expires_at MUST settle not_dispatched and return 403!
    const state = createMockState();
    seedBasicOwnerTopology(state);
    const exp = Date.now() + 80;
    const origFresh = sharedMachineAuthority.admitMachineActionFresh;
    vi.spyOn(sharedMachineAuthority, 'admitMachineActionFresh').mockImplementationOnce(async (d, input) => {
      const allowed = await origFresh(d, input);
      if (allowed.ok) {
        allowed.target.access_expires_at = exp;
      }
      await new Promise((r) => setTimeout(r, 120));
      return allowed;
    });
    const settled: string[] = [];
    const dispatchCount = { n: 0 };
    const app = buildExecApp(state, {
      record: async () => {
        invalidateMachineAdmissionCache(state.db, { serverId: 'tgt-1', reason: 'force_recheck' });
      },
      settle: async (_db, _cid, outcome) => { settled.push(outcome); },
    }, dispatchCount);
    const res = await app.request('/api/machine/exec?serverId=tgt-1', {
      method: 'POST',
      headers: daemonHeaders('src-1', 'tok-src-1'),
      body: JSON.stringify({ command: 'echo expired-during-recheck' }),
    });
    expect(res.status).toBe(403);
    expect(settled).toEqual(['not_dispatched']);
    expect(dispatchCount.n).toBe(0);
  });

  it('R2 P0-5: invalidating a paused in-flight loader does NOT free its activeInFlight slot early', async () => {
    const db = {} as Database;
    setSubCacheMaxInFlightForTests(db, 'targetResolution', 1);
    let releaseA!: () => void;
    let callsA = 0;
    const started: string[] = [];

    const pA = withSubCacheLookup<string>(
      db,
      'targetResolution',
      'key-a',
      1_000,
      { serverIds: ['srv-a'], serverIdsKnown: true, userIdsKnown: true, teamIdsKnown: true },
      () => {
        callsA += 1;
        if (callsA > 1) return Promise.resolve('val-a');
        return new Promise<string>((resolve) => {
          started.push('key-a');
          releaseA = () => resolve('val-a');
        });
      },
      {
        toCache: (v) => ({ value: v, expiresAt: 10_000, tags: { serverIds: ['srv-a'], serverIdsKnown: true, userIdsKnown: true, teamIdsKnown: true } }),
        fromCache: (v) => v,
      },
    );

    // Invalidate key-a while its loader is still paused -> removes from coalescing Map, NOT from activeInFlightCount!
    invalidateMachineAdmissionCache(db, { serverId: 'srv-a', reason: 'mid_flight_revoke' });
    expect(getMachineAdmissionCacheStats(db).targetResolution.inFlight).toBe(1);

    // Starting key-b MUST still throw MachineAdmissionCacheOverloadedError while key-a is still running!
    await expect(withSubCacheLookup<string>(
      db,
      'targetResolution',
      'key-b',
      1_000,
      { serverIds: ['srv-b'], serverIdsKnown: true, userIdsKnown: true, teamIdsKnown: true },
      async () => { started.push('key-b'); return 'val-b'; },
      {
        toCache: (v) => ({ value: v, expiresAt: 10_000, tags: { serverIds: ['srv-b'], serverIdsKnown: true, userIdsKnown: true, teamIdsKnown: true } }),
        fromCache: (v) => v,
      },
    )).rejects.toBeInstanceOf(MachineAdmissionCacheOverloadedError);
    expect(started).toEqual(['key-a']);

    // Release key-a -> retry runs cleanly (not invalidated a 2nd time), resolves, and frees activeInFlight slot!
    releaseA();
    expect((await pA).result).toBe('val-a');
    expect(getMachineAdmissionCacheStats(db).targetResolution.inFlight).toBe(0);

    const pB = await withSubCacheLookup<string>(
      db,
      'targetResolution',
      'key-b',
      1_000,
      { serverIds: ['srv-b'], serverIdsKnown: true, userIdsKnown: true, teamIdsKnown: true },
      async () => { started.push('key-b'); return 'val-b'; },
      {
        toCache: (v) => ({ value: v, expiresAt: 10_000, tags: { serverIds: ['srv-b'], serverIdsKnown: true, userIdsKnown: true, teamIdsKnown: true } }),
        fromCache: (v) => v,
      },
    );
    expect(pB.result).toBe('val-b');
  });

  it('R2 P0-6: allows valid DB-verified requests and still blocks revocations while LISTEN is disconnected, then resumes caching on reconnect', async () => {
    const state = createMockState();
    seedBasicOwnerTopology(state);
    const dispatchCount = { n: 0 };
    const app = buildExecApp(state, { record: async () => {}, settle: async () => {} }, dispatchCount);

    // Simulate disconnected LISTEN listener.
    setMachineAdmissionCacheListenerHealth(state.db, { required: true, healthy: false });

    // Valid request MUST succeed via authoritative DB check without writing to positive cache!
    const okRes = await app.request('/api/machine/exec?serverId=tgt-1', {
      method: 'POST',
      headers: daemonHeaders('src-1', 'tok-src-1'),
      body: JSON.stringify({ command: 'echo ok-while-degraded' }),
    });
    expect(okRes.status).toBe(200);
    expect(getMachineAdmissionCacheStats(state.db).admission.size).toBe(0);
    expect(getMachineAdmissionCacheStats(state.db).daemonAuth.size).toBe(0);

    // Revocation MUST block immediately while disconnected.
    state.servers.get('tgt-1')!.exec_enabled = false;
    const deniedRes = await app.request('/api/machine/exec?serverId=tgt-1', {
      method: 'POST',
      headers: daemonHeaders('src-1', 'tok-src-1'),
      body: JSON.stringify({ command: 'echo denied-while-degraded' }),
    });
    expect(deniedRes.status).toBe(403);

    // Reconnect & re-enable -> caching resumes cleanly.
    state.servers.get('tgt-1')!.exec_enabled = true;
    setMachineAdmissionCacheListenerHealth(state.db, { required: true, healthy: true });
    expect((await app.request('/api/machine/exec?serverId=tgt-1', {
      method: 'POST',
      headers: daemonHeaders('src-1', 'tok-src-1'),
      body: JSON.stringify({ command: 'echo rewarm' }),
    })).status).toBe(200);
    expect(getMachineAdmissionCacheStats(state.db).admission.size).toBe(1);
    expect(getMachineAdmissionCacheStats(state.db).daemonAuth.size).toBe(1);
  });

  it('R3 P0-1: slow fallback recheck detects DB epoch bump committed mid-recheck even with dropped NOTIFY', async () => {
    const state = createMockState();
    seedBasicOwnerTopology(state);
    const epochs = new Map<string, number>([['__global__', 0]]);
    const origQueryOne = state.db.queryOne.bind(state.db);
    state.db.queryOne = async <T>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const lower = sql.replace(/\s+/g, ' ').trim().toLowerCase();
      if (lower.includes('from machine_admission_epochs') && lower.includes('coalesce(sum(epoch), 0)')) {
        const keys = [...new Set((params[0] as string[]) ?? ['__global__'])];
        return { epoch: String(keys.reduce((acc, k) => acc + (epochs.get(k) ?? 0), 0)) } as T;
      }
      return origQueryOne<T>(sql, params);
    };

    const origFresh = sharedMachineAuthority.admitMachineActionFresh;
    let firstAttempt = true;
    vi.spyOn(sharedMachineAuthority, 'admitMachineActionFresh').mockImplementation(async (d, input) => {
      const res = await origFresh(d, input);
      if (firstAttempt) {
        firstAttempt = false;
        // Remote pod revokes exec and bumps DB epoch WITHOUT delivering local NOTIFY during the slow recheck!
        state.servers.get('tgt-1')!.exec_enabled = false;
        epochs.set('server:tgt-1', 1);
      }
      return res;
    });

    const settled: string[] = [];
    const dispatchCount = { n: 0 };
    const app = buildExecApp(state, {
      record: async () => {
        // Trigger fallback (stale epoch).
        return { admissionEpoch: 99, authEpoch: 0 };
      },
      settle: async (_db, _cid, outcome) => { settled.push(outcome); },
    }, dispatchCount);

    const res = await app.request('/api/machine/exec?serverId=tgt-1', {
      method: 'POST',
      headers: daemonHeaders('src-1', 'tok-src-1'),
      body: JSON.stringify({ command: 'echo revoke-mid-recheck' }),
    });
    expect(res.status).toBe(403);
    expect(settled).toEqual(['not_dispatched']);
    expect(dispatchCount.n).toBe(0);
  });

  it('R3 P0-2: production exec cold loads reuse versioned hostCliPolicy across two targets, reject stale on dropped NOTIFY, and skip epoch reads on bypass', async () => {
    const state = createMockState();
    seedBasicOwnerTopology(state);
    state.users.set('other-owner', { id: 'other-owner', username: 'other', display_name: 'Other', status: USER_STATUS.ACTIVE, is_admin: false, sessions_valid_after: 0 });
    state.servers.get('src-1')!.cli_control_enabled = true;
    state.servers.get('src-1')!.cli_control_team_ids = ['team-a'];
    state.servers.get('tgt-1')!.user_id = 'other-owner';
    state.servers.set('tgt-2', {
      ...state.servers.get('tgt-1')!,
      id: 'tgt-2',
      user_id: 'other-owner',
      node_id: '9988776644',
      display_name: 'Target 2',
    });
    state.machineGroups.push({ server_id: 'tgt-1', team_id: 'team-a' });
    state.machineGroups.push({ server_id: 'tgt-2', team_id: 'team-a' });
    state.shares.push({
      id: 'sh-src-1',
      server_id: 'src-1',
      target_user_id: 'other-owner',
      target_kind: 'server',
      target_ref: 'src-1',
      role: 'viewer',
      exec_granted: false,
      expires_at: null,
      revoked_at: null,
      created_at: Date.now(),
    });

    const epochs = new Map<string, number>([['__global__', 0]]);
    let epochReads = 0;
    const origQueryOne = state.db.queryOne.bind(state.db);
    state.db.queryOne = async <T>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const lower = sql.replace(/\s+/g, ' ').trim().toLowerCase();
      if (lower.includes('from machine_admission_epochs') && lower.includes('coalesce(sum(epoch), 0)')) {
        epochReads += 1;
        const keys = [...new Set((params[0] as string[]) ?? ['__global__'])];
        return { epoch: String(keys.reduce((acc, k) => acc + (epochs.get(k) ?? 0), 0)) } as T;
      }
      return origQueryOne<T>(sql, params);
    };

    const dispatchCount = { n: 0 };
    const app = buildExecApp(state, {
      record: async (_db, intent) => {
        const admKeys = [...new Set(intent.admissionScopeKeys ?? ['__global__'])];
        const authKeys = [...new Set(intent.authScopeKeys ?? ['__global__'])];
        return {
          admissionEpoch: admKeys.reduce((acc, k) => acc + (epochs.get(k) ?? 0), 0),
          authEpoch: authKeys.reduce((acc, k) => acc + (epochs.get(k) ?? 0), 0),
        };
      },
      settle: async () => {},
    }, dispatchCount);

    // Target 1 warms daemonAuth + hostCliPolicy (version 0) + admission(tgt-1).
    expect((await app.request('/api/machine/exec?serverId=tgt-1', {
      method: 'POST', headers: daemonHeaders('src-1', 'tok-src-1'), body: JSON.stringify({ command: 'echo t1' }),
    })).status).toBe(200);
    expect(getMachineAdmissionCacheStats(state.db).hostCliPolicy.size).toBe(1);
    expect(getMachineAdmissionCacheStats(state.db).hostCliPolicy.hits).toBe(0);

    // Target 2 cold admission MUST reuse the versioned hostCliPolicy cache!
    expect((await app.request('/api/machine/exec?serverId=tgt-2', {
      method: 'POST', headers: daemonHeaders('src-1', 'tok-src-1'), body: JSON.stringify({ command: 'echo t2' }),
    })).status).toBe(200);
    expect(getMachineAdmissionCacheStats(state.db).hostCliPolicy.hits).toBe(1);

    // Disable CLI and bump DB epoch WITHOUT local NOTIFY -> Target 3 cold admission sees new epoch, misses, denies 403!
    state.servers.set('tgt-3', { ...state.servers.get('tgt-1')!, id: 'tgt-3', node_id: '9988776633' });
    state.machineGroups.push({ server_id: 'tgt-3', team_id: 'team-a' });
    state.servers.get('src-1')!.cli_control_enabled = false;
    epochs.set('server:src-1', 1);
    const blocked = await app.request('/api/machine/exec?serverId=tgt-3', {
      method: 'POST', headers: daemonHeaders('src-1', 'tok-src-1'), body: JSON.stringify({ command: 'echo t3' }),
    });
    expect(blocked.status).toBe(403);

    // Bypass path performs 0 wasted epoch reads, and participant/invalid never hit cache.
    epochReads = 0;
    await resolveHostCliControlPolicy(state.db, { sourceServerId: 'src-1', sourceOwnerUserId: 'owner-1', authorityKind: 'absent' });
    await resolveHostCliControlPolicy(state.db, { sourceServerId: 'src-1', sourceOwnerUserId: 'owner-1', authorityKind: 'participant' });
    await resolveHostCliControlPolicy(state.db, { sourceServerId: 'src-1', sourceOwnerUserId: 'owner-1', authorityKind: 'invalid' });
    expect(epochReads).toBe(0);
  });

  it('R3 P0-3: never denies permanent owner authorization when slow DB query exceeds 5s cache TTL, while still denying real share expiry', async () => {
    vi.useFakeTimers();
    try {
      const state = createMockState();
      seedBasicOwnerTopology(state);
      const origFresh = sharedMachineAuthority.admitMachineActionFresh;
      const origDefault = sharedMachineAuthority.admitMachineAction;

      // 1) Permanent owner delayed 5001ms inside admitMachineAction (default fresh) -> MUST STILL ALLOW!
      vi.spyOn(sharedMachineAuthority, 'admitMachineActionFresh').mockImplementationOnce(async (d, input) => {
        const res = await origFresh(d, input);
        vi.advanceTimersByTime(5_001);
        return res;
      });
      const settled: string[] = [];
      const dispatchCount = { n: 0 };
      const app = buildExecApp(state, {
        record: async () => {
          invalidateMachineAdmissionCache(state.db, { serverId: 'tgt-1', reason: 'force_recheck' });
        },
        settle: async (_db, _cid, outcome) => { settled.push(outcome); },
      }, dispatchCount);
      const ownerRes = await app.request('/api/machine/exec?serverId=tgt-1', {
        method: 'POST', headers: daemonHeaders('src-1', 'tok-src-1'), body: JSON.stringify({ command: 'echo slow-owner' }),
      });
      expect(ownerRes.status).toBe(200);
      expect(dispatchCount.n).toBe(1);
      expect(settled).toEqual(['completed']);

      // Also verify default fresh `admitMachineAction` delayed 5001ms allows permanent owner!
      vi.setSystemTime(Date.now());
      const startNow = Date.now();
      const slowPermPromise = origDefault(state.db, {
        signingKey: JWT_KEY,
        authenticatedSourceServerId: 'src-1',
        sourceOwnerUserId: 'owner-1',
        targetServerId: 'tgt-1',
        action: MACHINE_ACTION.EXEC,
        now: startNow,
      });
      vi.advanceTimersByTime(5_001);
      expect((await slowPermPromise).ok).toBe(true);

      // 2) Real share expiring at T+1000ms delayed 5001ms -> MUST DENY 403 & settle not_dispatched!
      const realShareExp = Date.now() + 1_000;
      vi.spyOn(sharedMachineAuthority, 'admitMachineActionFresh').mockImplementationOnce(async (d, input) => {
        const res = await origFresh(d, input);
        if (res.ok) res.target.access_expires_at = realShareExp;
        vi.advanceTimersByTime(5_001);
        return res;
      });
      const shareRes = await app.request('/api/machine/exec?serverId=tgt-1', {
        method: 'POST', headers: daemonHeaders('src-1', 'tok-src-1'), body: JSON.stringify({ command: 'echo slow-expired-share' }),
      });
      expect(shareRes.status).toBe(403);
      expect(dispatchCount.n).toBe(1);
      expect(settled).toEqual(['completed', 'not_dispatched']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('R4 P0-1: blocks POST and /list when real share expires during the final post-recheck DB epoch reads, with unexpired and permanent owner controls', async () => {
    vi.useFakeTimers();
    try {
      const baseTime = new Date('2026-12-25T13:00:00Z').getTime();
      vi.setSystemTime(baseTime);

      const runCase = async (opts: {
        path: string;
        body: Record<string, unknown>;
        shareExpiresOffsetMs: number | null;
        advanceOnThirdEpochReadMs: number;
      }) => {
        vi.setSystemTime(baseTime);
        const state = createMockState();
        seedBasicOwnerTopology(state);
        if (opts.shareExpiresOffsetMs !== null) {
          state.servers.get('tgt-1')!.user_id = 'actor-2';
          state.shares.push({
            id: 'sh-exp-final',
            server_id: 'tgt-1',
            target_user_id: 'owner-1',
            target_kind: 'server',
            target_ref: 'tgt-1',
            role: 'participant',
            exec_granted: true,
            expires_at: String(baseTime + opts.shareExpiresOffsetMs),
            revoked_at: null,
            created_at: baseTime - 1_000,
          });
        }

        let recordCalled = false;
        let afterRecordEpochReads = 0;
        const origQueryOne = state.db.queryOne.bind(state.db);
        state.db.queryOne = async <T>(sql: string, params: unknown[] = []): Promise<T | null> => {
          const lower = sql.replace(/\s+/g, ' ').trim().toLowerCase();
          if (lower.includes('from machine_admission_epochs') && lower.includes('coalesce(sum(epoch), 0)')) {
            if (recordCalled) {
              afterRecordEpochReads += 1;
              if (afterRecordEpochReads === 3 && opts.advanceOnThirdEpochReadMs > 0) {
                vi.advanceTimersByTime(opts.advanceOnThirdEpochReadMs);
              }
            }
            return { epoch: '1' } as T;
          }
          return origQueryOne<T>(sql, params);
        };

        const settled: string[] = [];
        const dispatchCount = { n: 0 };
        let recordedAccessSource: string | null = null;
        const app = buildExecApp(state, {
          record: async (_db, intent) => {
            recordedAccessSource = intent.accessSource ?? null;
            recordCalled = true;
            invalidateMachineAdmissionCache(state.db, { serverId: 'tgt-1', reason: 'force_fallback' });
            return { admissionEpoch: 1, authEpoch: 1 };
          },
          settle: async (_db, _cid, outcome) => { settled.push(outcome); },
        }, dispatchCount);

        const res = await app.request(opts.path, {
          method: 'POST',
          headers: daemonHeaders('src-1', 'tok-src-1'),
          body: JSON.stringify(opts.body),
        });
        return { status: res.status, dispatch: dispatchCount.n, settled, recordedAccessSource, afterRecordEpochReads };
      };

      // 1) POST / share expiring at T+200, final epoch read advances clock by 201ms -> MUST block 403, 0 dispatch, not_dispatched!
      const expiredPost = await runCase({
        path: '/api/machine/exec?serverId=tgt-1',
        body: { command: 'echo must-not-run' },
        shareExpiresOffsetMs: 200,
        advanceOnThirdEpochReadMs: 201,
      });
      expect(expiredPost.recordedAccessSource).toBe('share');
      expect(expiredPost.afterRecordEpochReads).toBe(4);
      expect(expiredPost.status).toBe(403);
      expect(expiredPost.dispatch).toBe(0);
      expect(expiredPost.settled).toEqual(['not_dispatched']);

      // 2) Shared control route (/list) expiring during final epoch read -> MUST also block 403, 0 dispatch, not_dispatched!
      const expiredList = await runCase({
        path: '/api/machine/exec/list?serverId=tgt-1',
        body: {},
        shareExpiresOffsetMs: 200,
        advanceOnThirdEpochReadMs: 201,
      });
      expect(expiredList.recordedAccessSource).toBe('share');
      expect(expiredList.afterRecordEpochReads).toBe(4);
      expect(expiredList.status).toBe(403);
      expect(expiredList.dispatch).toBe(0);
      expect(expiredList.settled).toEqual(['not_dispatched']);

      // 3) Unexpired share control (clock advances only 100ms < 200ms) -> 200, dispatch 1!
      const unexpiredShare = await runCase({
        path: '/api/machine/exec?serverId=tgt-1',
        body: { command: 'echo still-valid' },
        shareExpiresOffsetMs: 200,
        advanceOnThirdEpochReadMs: 100,
      });
      expect(unexpiredShare.status).toBe(200);
      expect(unexpiredShare.dispatch).toBe(1);
      expect(unexpiredShare.settled).toEqual(['completed']);

      // 4) Permanent owner control delayed 5001ms inside final epoch read -> 200, dispatch 1!
      const slowOwner = await runCase({
        path: '/api/machine/exec?serverId=tgt-1',
        body: { command: 'echo permanent-owner' },
        shareExpiresOffsetMs: null,
        advanceOnThirdEpochReadMs: 5_001,
      });
      expect(slowOwner.status).toBe(200);
      expect(slowOwner.dispatch).toBe(1);
      expect(slowOwner.settled).toEqual(['completed']);
    } finally {
      vi.useRealTimers();
    }
  });
});
