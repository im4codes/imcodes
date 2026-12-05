import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import type {
  EffectiveTeamMembership,
  EnterpriseServerPlugin,
  TeamHierarchyScope,
} from '../src/enterprise-contract.js';
import type { EnterpriseUserSummary } from '../../shared/enterprise-contract.js';
import {
  __setLoadedEnterpriseServerPluginForTests,
  loadEnterpriseServerPlugin,
} from '../src/enterprise-host.js';
import {
  collectMachineGroupScopeTeamIds,
  expandTeamWithAncestors,
  expandTeamWithDescendants,
  resolveEffectiveTeamIds,
  resolveEffectiveTeamMemberships,
} from '../src/security/effective-team-membership.js';
import { resolveServerMembershipRole } from '../src/security/authorization.js';
import { getServersByUserId } from '../src/db/queries.js';
import {
  listAccessibleControlledMachines,
  resolveControlledMachineAccess,
  resolveControlledMachineManagementAccess,
  resolveControlledMachineReadActors,
  resolveRemoteDesktopHostAccess,
} from '../src/share/machine-access.js';
import {
  canManageOwnPrivateDevicePolicy,
  findBlockedPrivateDeviceServerIds,
  isSharedOrContributedServer,
  isWholeServerShareUser,
  pauseRevokedSharedCronJobs,
} from '../src/security/server-share-boundary.js';
import { verifySharedCronCreatorStillAuthorized } from '../src/cron/shared-cron-auth.js';
import type { DbCronJob } from '../src/db/queries.js';
import {
  listUserTeamsForCloudDocs,
  resolveCloudDocAccess,
} from '../src/db/cloud-docs.js';
import {
  isUserInServerTeam,
  listDocumentsSharedWithUser,
  resolveEffectiveDocumentAccess,
} from '../src/db/document-sharing.js';
import { getAccessiblePushServerIds } from '../src/routes/push.js';
import { listVerificationMachines } from '../src/db/verification-machine-queries.js';
import { lockSharedAuthorizationRowsForClaim } from '../src/cron/job-dispatch.js';
import {
  applyMachineGroupInvalidation,
  failClosedMachineGroupConnections,
  getMachineGroupInvalidationPodEpoch,
  mutateAndRevalidateMachineGroupAccess,
} from '../src/ws/machine-group-revalidation.js';
import {
  MachineGroupInvalidationRuntime,
  machineGroupInvalidationReady,
} from '../src/services/machine-group-invalidation.js';
import { MACHINE_GROUP_INVALIDATION } from '../../shared/machine-group-invalidation.js';
import { WsBridge } from '../src/ws/bridge.js';
import { globalTaskHub } from '../src/services/global-task-hub.js';
import { teamRoutes } from '../src/routes/team.js';
import { signJwt } from '../src/security/crypto.js';
import { ACCOUNT_SESSION_JWT_TYPE } from '../../shared/auth-token-types.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';

interface SimUser {
  id: string;
  status: 'active' | 'disabled';
  username: string;
  display_name: string;
}

interface SimTeam {
  id: string;
  name: string;
  owner_id: string;
  parent_team_id: string | null;
}

interface SimTeamMember {
  team_id: string;
  user_id: string;
  role: 'owner' | 'admin' | 'member';
}

interface SimServer {
  id: string;
  user_id: string;
  name: string;
  display_name: string | null;
  ref_name: string | null;
  node_id: string | null;
  node_role: string | null;
  host_server_id: string | null;
  status: string;
  last_heartbeat_at: number | null;
  exec_enabled: boolean;
  revoked_at: number | null;
  created_at: number;
}

interface SimMachineGroup {
  server_id: string;
  team_id: string;
}

interface SimCloudDoc {
  id: string;
  user_id: string;
  folder_id: string | null;
  title: string;
}

interface SimCloudDocShare {
  id: string;
  target_kind: 'doc' | 'folder';
  target_id: string;
  share_mode: 'team' | 'user';
  target_team_id: string | null;
  target_user_id: string | null;
  role: 'viewer' | 'editor';
  allow_download: boolean;
  revoked_at: number | null;
}

interface SimDocumentShare {
  id: string;
  server_id: string;
  target_kind: 'file' | 'folder';
  target_path: string;
  share_mode: 'user' | 'team' | 'external_link' | 'magic_invite';
  target_user_id: string;
  redeemed_by_user_id: string | null;
  target_team_name: string | null;
  role: 'viewer' | 'editor';
  allow_download: boolean;
  require_pin: boolean;
  pin_hash: string | null;
  expires_at: number | null;
  revoked_at: number | null;
  created_at: number;
  updated_at: number;
}

interface SimCronJob extends DbCronJob {
  status: 'active' | 'idle' | 'paused';
  updated_at: number;
}

interface SimServerShare {
  id: string;
  server_id: string;
  target_user_id: string;
  role: 'viewer' | 'participant';
  exec_granted: boolean;
  created_by: string;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
  revoked_at: number | null;
}

interface SimSessionShare {
  id: string;
  server_id: string;
  session_name: string;
  target_user_id: string;
  role: 'viewer' | 'participant';
  created_by: string;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
  revoked_at: number | null;
}

interface SimSessionRow {
  server_id: string;
  name: string;
  project_name: string;
}

interface SimCronProvenance {
  job_id: string;
  server_id: string;
  creator_user_id: string;
  shared: boolean;
}

interface SimPrivateBlock {
  server_id: string;
  user_id: string;
  block_private_devices: boolean;
}

interface SimVerificationMachine {
  id: string;
  user_id: string;
  scope: 'user' | 'project';
  scope_key: string;
  alias: string;
  kind: 'controlled_node' | 'ssh';
  target: string;
  enabled: boolean;
  revision: number;
  created_at: number;
  updated_at: number;
  last_verified_at: number | null;
  last_verification_status: 'unverified' | 'verified';
  source: 'web' | 'mcp';
}

function createRelationalTestState() {
  const users = new Map<string, SimUser>([
    ['owner_rd', { id: 'owner_rd', status: 'active', username: 'owner_rd', display_name: 'Owner RD' }],
    ['owner_fe', { id: 'owner_fe', status: 'active', username: 'owner_fe', display_name: 'Owner FE' }],
    ['alice', { id: 'alice', status: 'active', username: 'alice', display_name: 'Alice FE Admin' }],
    ['bob', { id: 'bob', status: 'active', username: 'bob', display_name: 'Bob RD Member' }],
    ['carol', { id: 'carol', status: 'active', username: 'carol', display_name: 'Carol BE Admin' }],
  ]);

  const teams = new Map<string, SimTeam>([
    ['dept_root', { id: 'dept_root', name: 'Engineering', owner_id: 'owner_rd', parent_team_id: null }],
    ['dept_rd', { id: 'dept_rd', name: 'R&D', owner_id: 'owner_rd', parent_team_id: 'dept_root' }],
    ['dept_fe', { id: 'dept_fe', name: 'Frontend', owner_id: 'owner_fe', parent_team_id: 'dept_rd' }],
    ['dept_fe_solo', { id: 'dept_fe_solo', name: 'Frontend Solo', owner_id: 'owner_fe', parent_team_id: 'dept_fe' }],
    ['dept_be', { id: 'dept_be', name: 'Backend', owner_id: 'carol', parent_team_id: 'dept_rd' }],
  ]);

  const teamMembers: SimTeamMember[] = [
    { team_id: 'dept_rd', user_id: 'owner_rd', role: 'owner' },
    { team_id: 'dept_rd', user_id: 'bob', role: 'member' },
    { team_id: 'dept_fe', user_id: 'owner_fe', role: 'owner' },
    { team_id: 'dept_fe', user_id: 'alice', role: 'admin' },
    { team_id: 'dept_fe_solo', user_id: 'owner_fe', role: 'owner' },
    { team_id: 'dept_be', user_id: 'carol', role: 'admin' },
  ];

  const servers = new Map<string, SimServer>([
    ['srv_rd_full', {
      id: 'srv_rd_full', user_id: 'owner_rd', name: 'rd-full', display_name: 'RD Full',
      ref_name: 'rd-full', node_id: null, node_role: 'full', host_server_id: null,
      status: 'online', last_heartbeat_at: 1000, exec_enabled: true, revoked_at: null, created_at: 100,
    }],
    ['srv_rd_ctrl', {
      id: 'srv_rd_ctrl', user_id: 'owner_rd', name: 'rd-ctrl', display_name: 'RD Ctrl',
      ref_name: 'rd-ctrl', node_id: '1000000001', node_role: NODE_ROLE.CONTROLLED, host_server_id: null,
      status: 'online', last_heartbeat_at: 1000, exec_enabled: true, revoked_at: null, created_at: 200,
    }],
    ['srv_rd_2', {
      id: 'srv_rd_2', user_id: 'owner_rd', name: 'rd-2', display_name: 'RD Two',
      ref_name: 'rd-2', node_id: '1000000002', node_role: NODE_ROLE.CONTROLLED, host_server_id: null,
      status: 'online', last_heartbeat_at: 1000, exec_enabled: true, revoked_at: null, created_at: 300,
    }],
    ['srv_private', {
      id: 'srv_private', user_id: 'owner_rd', name: 'priv-ctrl', display_name: 'Private Ctrl',
      ref_name: 'priv-ctrl', node_id: '1000000003', node_role: NODE_ROLE.CONTROLLED, host_server_id: null,
      status: 'online', last_heartbeat_at: 1000, exec_enabled: true, revoked_at: null, created_at: 400,
    }],
    ['srv_fe_ctrl', {
      id: 'srv_fe_ctrl', user_id: 'owner_fe', name: 'fe-ctrl', display_name: 'FE Ctrl',
      ref_name: 'fe-ctrl', node_id: '1000000004', node_role: NODE_ROLE.CONTROLLED, host_server_id: null,
      status: 'online', last_heartbeat_at: 1000, exec_enabled: true, revoked_at: null, created_at: 500,
    }],
    ['srv_be_ctrl', {
      id: 'srv_be_ctrl', user_id: 'carol', name: 'be-ctrl', display_name: 'BE Ctrl',
      ref_name: 'be-ctrl', node_id: '1000000005', node_role: NODE_ROLE.CONTROLLED, host_server_id: null,
      status: 'online', last_heartbeat_at: 1000, exec_enabled: true, revoked_at: null, created_at: 600,
    }],
    ['srv_fe_solo', {
      id: 'srv_fe_solo', user_id: 'owner_fe', name: 'fe-solo', display_name: 'FE Solo',
      ref_name: 'fe-solo', node_id: '1000000006', node_role: NODE_ROLE.CONTROLLED, host_server_id: null,
      status: 'online', last_heartbeat_at: 1000, exec_enabled: true, revoked_at: null, created_at: 700,
    }],
  ]);

  const machineGroups: SimMachineGroup[] = [
    { server_id: 'srv_rd_full', team_id: 'dept_rd' },
    { server_id: 'srv_rd_ctrl', team_id: 'dept_rd' },
    { server_id: 'srv_rd_2', team_id: 'dept_rd' },
    { server_id: 'srv_fe_ctrl', team_id: 'dept_fe' },
    { server_id: 'srv_be_ctrl', team_id: 'dept_be' },
    { server_id: 'srv_fe_solo', team_id: 'dept_fe_solo' },
  ];

  const cloudDocs = new Map<string, SimCloudDoc>([
    ['cdoc_rd', { id: 'cdoc_rd', user_id: 'owner_rd', folder_id: null, title: 'RD Spec' }],
    ['cdoc_fe', { id: 'cdoc_fe', user_id: 'alice', folder_id: null, title: 'FE Notes' }],
  ]);

  const cloudDocShares: SimCloudDocShare[] = [
    {
      id: 'cds_1', target_kind: 'doc', target_id: 'cdoc_rd', share_mode: 'team',
      target_team_id: 'dept_rd', target_user_id: null, role: 'viewer', allow_download: true, revoked_at: null,
    },
    {
      id: 'cds_2', target_kind: 'doc', target_id: 'cdoc_fe', share_mode: 'team',
      target_team_id: 'dept_fe', target_user_id: null, role: 'viewer', allow_download: true, revoked_at: null,
    },
  ];

  const documentShares: SimDocumentShare[] = [
    {
      id: 'ds_rd_team', server_id: 'srv_rd_full', target_kind: 'file', target_path: '/docs/rd.md',
      share_mode: 'team', target_user_id: 'team:dept_rd', redeemed_by_user_id: null,
      target_team_name: 'R&D', role: 'editor', allow_download: true, require_pin: false,
      pin_hash: null, expires_at: null, revoked_at: null, created_at: 10, updated_at: 10,
    },
    {
      id: 'ds_fe_team', server_id: 'srv_fe_ctrl', target_kind: 'file', target_path: '/docs/fe.md',
      share_mode: 'team', target_user_id: 'team:dept_fe', redeemed_by_user_id: null,
      target_team_name: 'Frontend', role: 'viewer', allow_download: false, require_pin: false,
      pin_hash: null, expires_at: null, revoked_at: null, created_at: 10, updated_at: 10,
    },
    {
      id: 'ds_rd_wild', server_id: 'srv_rd_full', target_kind: 'file', target_path: '/docs/wild.md',
      share_mode: 'team', target_user_id: '*', redeemed_by_user_id: null,
      target_team_name: null, role: 'viewer', allow_download: false, require_pin: false,
      pin_hash: null, expires_at: null, revoked_at: null, created_at: 10, updated_at: 10,
    },
  ];

  const cronJobs = new Map<string, SimCronJob>([
    ['cron_rd', {
      id: 'cron_rd', user_id: 'owner_rd', server_id: 'srv_rd_full', name: 'RD cron',
      cron_expr: '0 * * * *', action: JSON.stringify({ type: 'send', target: 'deck_proj_a_brain', message: 'hi' }),
      status: 'active', last_run_at: null, next_run_at: null, created_at: 1, updated_at: 1,
      project_name: 'proj_a', target_role: 'brain', target_session_name: 'deck_proj_a_brain',
      expires_at: null, timezone: null,
    }],
    ['cron_rd_proj_b', {
      id: 'cron_rd_proj_b', user_id: 'owner_rd', server_id: 'srv_rd_full', name: 'RD proj B cron',
      cron_expr: '0 * * * *', action: JSON.stringify({ type: 'send', target: 'deck_proj_b_brain', message: 'hi' }),
      status: 'active', last_run_at: null, next_run_at: null, created_at: 1, updated_at: 1,
      project_name: 'proj_b', target_role: 'brain', target_session_name: 'deck_proj_b_brain',
      expires_at: null, timezone: null,
    }],
    ['cron_fe', {
      id: 'cron_fe', user_id: 'owner_fe', server_id: 'srv_fe_ctrl', name: 'FE cron',
      cron_expr: '0 * * * *', action: JSON.stringify({ type: 'send', target: 'deck_fe_brain', message: 'hi' }),
      status: 'active', last_run_at: null, next_run_at: null, created_at: 1, updated_at: 1,
      project_name: 'fe', target_role: 'brain', target_session_name: 'deck_fe_brain',
      expires_at: null, timezone: null,
    }],
  ]);

  const cronProvenance: SimCronProvenance[] = [
    { job_id: 'cron_rd', server_id: 'srv_rd_full', creator_user_id: 'alice', shared: true },
    { job_id: 'cron_rd_proj_b', server_id: 'srv_rd_full', creator_user_id: 'alice', shared: true },
    { job_id: 'cron_fe', server_id: 'srv_fe_ctrl', creator_user_id: 'alice', shared: true },
  ];

  const serverShares: SimServerShare[] = [];
  const sessionShares: SimSessionShare[] = [];
  const sessions: SimSessionRow[] = [
    { server_id: 'srv_rd_full', name: 'deck_proj_a_brain', project_name: 'proj_a' },
    { server_id: 'srv_rd_full', name: 'deck_proj_b_brain', project_name: 'proj_b' },
    { server_id: 'srv_fe_ctrl', name: 'deck_fe_brain', project_name: 'fe' },
  ];

  const privateBlocks: SimPrivateBlock[] = [
    { server_id: 'srv_rd_full', user_id: 'owner_rd', block_private_devices: true },
  ];

  const verificationMachines: SimVerificationMachine[] = [
    {
      id: 'vm_rd_2', user_id: 'owner_rd', scope: 'user', scope_key: 'user', alias: 'rd-2',
      kind: 'controlled_node', target: 'srv_rd_2', enabled: true, revision: 1,
      created_at: 1, updated_at: 1, last_verified_at: null, last_verification_status: 'unverified', source: 'web',
    },
    {
      id: 'vm_priv', user_id: 'owner_rd', scope: 'user', scope_key: 'user', alias: 'priv',
      kind: 'controlled_node', target: 'srv_private', enabled: true, revision: 1,
      created_at: 2, updated_at: 2, last_verified_at: null, last_verification_status: 'unverified', source: 'web',
    },
  ];

  const recordedQueries: Array<{ sql: string; params: unknown[] }> = [];
  let onQueryHook: ((sql: string, params: unknown[]) => void) | null = null;

  const getAncestors = (teamId: string): string[] => {
    const out: string[] = [];
    let cur = teams.get(teamId)?.parent_team_id ?? null;
    const seen = new Set<string>([teamId]);
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      out.push(cur);
      cur = teams.get(cur)?.parent_team_id ?? null;
    }
    return out;
  };

  const getDescendants = (teamId: string): string[] => {
    const out: string[] = [];
    const queue = [teamId];
    const seen = new Set<string>([teamId]);
    while (queue.length > 0) {
      const next = queue.shift()!;
      for (const t of teams.values()) {
        if (t.parent_team_id === next && !seen.has(t.id)) {
          seen.add(t.id);
          out.push(t.id);
          queue.push(t.id);
        }
      }
    }
    return out;
  };

  const serverTeamFilter = (sql: string, serverId: string, params: unknown[], directUserId?: string): boolean => {
    const anyMatch = sql.match(/mg\.team_id\s*=\s*ANY\(\$(\d+)::text\[\]\)/);
    if (anyMatch) {
      const idx = Number(anyMatch[1]) - 1;
      const teamIds = (params[idx] as string[]) ?? [];
      return machineGroups.some((mg) => mg.server_id === serverId && teamIds.includes(mg.team_id));
    }
    if (!directUserId) return false;
    const mgOnly = sql.includes("role IN ('owner', 'admin')");
    return machineGroups.some((mg) =>
      mg.server_id === serverId && teamMembers.some((tm) =>
        tm.team_id === mg.team_id && tm.user_id === directUserId
        && (!mgOnly || tm.role === 'owner' || tm.role === 'admin'),
      ),
    );
  };

  const buildAccessRow = (s: SimServer, actorId: string, sql: string, params: unknown[]) => {
    const anyMatches = [...sql.matchAll(/mg\.team_id\s*=\s*ANY\(\$(\d+)::text\[\]\)/g)];
    let isMember = false;
    let canManage = false;
    if (anyMatches.length >= 2) {
      const memberTeamIds = (params[Number(anyMatches[1][1]) - 1] as string[]) ?? [];
      const manageTeamIds = (params[Number(anyMatches[0][1]) - 1] as string[]) ?? [];
      isMember = machineGroups.some((mg) => mg.server_id === s.id && memberTeamIds.includes(mg.team_id));
      canManage = machineGroups.some((mg) => mg.server_id === s.id && manageTeamIds.includes(mg.team_id));
    } else if (anyMatches.length === 1) {
      const memberTeamIds = (params[Number(anyMatches[0][1]) - 1] as string[]) ?? [];
      isMember = machineGroups.some((mg) => mg.server_id === s.id && memberTeamIds.includes(mg.team_id));
      canManage = false;
    } else {
      isMember = machineGroups.some((mg) =>
        mg.server_id === s.id && teamMembers.some((tm) => tm.team_id === mg.team_id && tm.user_id === actorId),
      );
      canManage = machineGroups.some((mg) =>
        mg.server_id === s.id && teamMembers.some((tm) =>
          tm.team_id === mg.team_id && tm.user_id === actorId && (tm.role === 'owner' || tm.role === 'admin'),
        ),
      );
    }
    const isOwner = s.user_id === actorId;
    if (!isOwner && !isMember) return null;
    const accessRole = isOwner ? 'owner' : 'participant';
    const accessSource = isOwner ? 'owner' : 'group';
    const canRename = isOwner ? true : canManage;
    const teamIds = machineGroups.filter((mg) => mg.server_id === s.id).map((mg) => mg.team_id);
    const teamNames = teamIds.map((tid) => teams.get(tid)?.name ?? tid);
    return {
      ...s,
      remote_desktop_host_id: null,
      team_ids: teamIds,
      team_names: teamNames,
      access_role: accessRole,
      access_source: accessSource,
      exec_granted: false,
      can_rename: canRename,
      access_expires_at: null,
    };
  };

  const queryImpl = async <T = Record<string, unknown>>(rawSql: string, params: unknown[] = []): Promise<T[]> => {
    const sql = rawSql.replace(/\s+/g, ' ').trim();
    recordedQueries.push({ sql, params });
    if (onQueryHook) onQueryHook(sql, params);

    if (sql.includes('FROM team_members tm') && sql.includes('JOIN teams t') && sql.includes('WHERE tm.user_id = $1')) {
      const userId = params[0] as string;
      return teamMembers
        .filter((tm) => tm.user_id === userId)
        .map((tm) => {
          const team = teams.get(tm.team_id);
          return {
            id: tm.team_id,
            team_id: tm.team_id,
            role: tm.role,
            name: team?.name ?? tm.team_id,
          };
        }) as unknown as T[];
    }

    if (sql.includes('FROM teams t') && sql.includes('JOIN team_members tm ON tm.team_id = t.id') && sql.includes('WHERE tm.user_id = $1')) {
      const userId = params[0] as string;
      return teamMembers
        .filter((tm) => tm.user_id === userId)
        .map((tm) => ({
          id: tm.team_id,
          name: teams.get(tm.team_id)?.name ?? tm.team_id,
          role: tm.role,
        })) as unknown as T[];
    }

    if (sql.includes('SELECT id, name FROM teams WHERE id = ANY($1::text[])')) {
      const ids = (params[0] as string[]) ?? [];
      return ids
        .map((id) => teams.get(id))
        .filter((t): t is SimTeam => Boolean(t))
        .map((t) => ({ id: t.id, name: t.name })) as unknown as T[];
    }

    if (sql.includes('SELECT team_id FROM team_members WHERE user_id = $1')) {
      const userId = params[0] as string;
      return teamMembers.filter((tm) => tm.user_id === userId).map((tm) => ({ team_id: tm.team_id })) as unknown as T[];
    }

    if (sql.includes('SELECT team_id FROM machine_groups WHERE server_id = $1 FOR SHARE')
      || sql.trim() === 'SELECT team_id FROM machine_groups WHERE server_id = $1') {
      const serverId = params[0] as string;
      return machineGroups.filter((mg) => mg.server_id === serverId).map((mg) => ({ team_id: mg.team_id })) as unknown as T[];
    }

    if (sql.includes('SELECT DISTINCT server_id FROM machine_groups WHERE team_id = ANY($1::text[]) AND server_id = ANY($2::text[])')) {
      const teamIds = (params[0] as string[]) ?? [];
      const serverIds = (params[1] as string[]) ?? [];
      const found = [...new Set(
        machineGroups
          .filter((mg) => teamIds.includes(mg.team_id) && serverIds.includes(mg.server_id))
          .map((mg) => mg.server_id),
      )];
      return found.map((server_id) => ({ server_id })) as unknown as T[];
    }

    if (sql.includes('SELECT server_id FROM machine_groups WHERE team_id = $1 AND server_id = ANY($2::text[])')) {
      const teamId = params[0] as string;
      const serverIds = (params[1] as string[]) ?? [];
      return machineGroups
        .filter((mg) => mg.team_id === teamId && serverIds.includes(mg.server_id))
        .map((mg) => ({ server_id: mg.server_id })) as unknown as T[];
    }

    if (sql.includes('FROM team_members tm') && sql.includes('FOR SHARE')) {
      const teamIds = (params[0] as string[]) ?? [];
      const userIds = (params[1] as string[]) ?? [];
      return teamMembers
        .filter((tm) => teamIds.includes(tm.team_id) && userIds.includes(tm.user_id))
        .map((tm) => ({ team_id: tm.team_id, user_id: tm.user_id })) as unknown as T[];
    }

    if (sql.includes('SELECT user_id, (SELECT o.status FROM users o WHERE o.id = servers.user_id)')) {
      const serverId = params[0] as string;
      const actorId = params[1] as string;
      const s = servers.get(serverId);
      if (!s) return [];
      return [{
        user_id: s.user_id,
        owner_status: users.get(s.user_id)?.status ?? null,
        actor_status: users.get(actorId)?.status ?? null,
      }] as unknown as T[];
    }

    if (sql.includes('SELECT tm.role FROM machine_groups mg') && sql.includes('WHERE mg.server_id = $1 AND tm.user_id = $2')) {
      const serverId = params[0] as string;
      const userId = params[1] as string;
      const rank: Record<string, number> = { owner: 0, admin: 1, member: 2 };
      const roles = machineGroups
        .filter((mg) => mg.server_id === serverId)
        .flatMap((mg) => teamMembers.filter((tm) => tm.team_id === mg.team_id && tm.user_id === userId))
        .sort((a, b) => (rank[a.role] ?? 2) - (rank[b.role] ?? 2));
      return (roles.length > 0 ? [{ role: roles[0]!.role }] : []) as unknown as T[];
    }

    if (sql.includes('SELECT * FROM servers WHERE user_id = $1 ORDER BY created_at DESC')) {
      const userId = params[0] as string;
      return [...servers.values()].filter((s) => s.user_id === userId) as unknown as T[];
    }

    if (sql.includes('SELECT DISTINCT ON (s.id, s.created_at) s.* FROM servers s')) {
      if (sql.includes('mg.team_id = ANY($1::text[])')) {
        const teamIds = (params[0] as string[]) ?? [];
        const userId = params[1] as string;
        return [...servers.values()].filter(
          (s) => s.user_id !== userId && machineGroups.some((mg) => mg.server_id === s.id && teamIds.includes(mg.team_id)),
        ) as unknown as T[];
      }
      const userId = params[0] as string;
      return [...servers.values()].filter(
        (s) => s.user_id !== userId && machineGroups.some(
          (mg) => mg.server_id === s.id && teamMembers.some((tm) => tm.team_id === mg.team_id && tm.user_id === userId),
        ),
      ) as unknown as T[];
    }

    if (sql.includes('FROM servers s') && sql.includes('LEFT JOIN LATERAL')) {
      if (sql.includes('WHERE s.id = $3') && sql.includes('s.node_role = $4')) {
        const actorId = params[0] as string;
        const serverId = params[2] as string;
        const s = servers.get(serverId);
        if (!s || s.node_role !== NODE_ROLE.CONTROLLED || s.revoked_at !== null) return [];
        const row = buildAccessRow(s, actorId, sql, params);
        return (row ? [row] : []) as unknown as T[];
      }
      if (sql.includes('WHERE s.id = $3') && !sql.includes('s.node_role = $4')) {
        const actorId = params[0] as string;
        const serverId = params[2] as string;
        const s = servers.get(serverId);
        if (!s || s.revoked_at !== null) return [];
        const row = buildAccessRow(s, actorId, sql, params);
        return (row ? [row] : []) as unknown as T[];
      }
      if (sql.includes('WHERE s.node_role = $3')) {
        const actorId = params[0] as string;
        const role = params[2] as string;
        const excludeSource = (params[5] as string | null) ?? null;
        return [...servers.values()]
          .filter((s) => s.node_role === role && s.revoked_at === null)
          .map((s) => buildAccessRow(s, actorId, sql, params))
          .filter((r): r is NonNullable<typeof r> => r !== null)
          .filter((r) => {
            if (!excludeSource || r.user_id !== actorId || r.id === excludeSource) return true;
            const nonSoloMatch = sql.match(/mg_tgt\.team_id\s*=\s*ANY\(\$(\d+)::text\[\]\)/);
            if (nonSoloMatch) {
              const allowed = (params[Number(nonSoloMatch[1]) - 1] as string[]) ?? [];
              return machineGroups.some((mg) => mg.server_id === r.id && allowed.includes(mg.team_id));
            }
            return machineGroups.some((mgTgt) =>
              mgTgt.server_id === r.id
              && machineGroups.some((mgSrc) => mgSrc.server_id === excludeSource && mgSrc.team_id === mgTgt.team_id)
              && teamMembers.some((tm) => tm.team_id === mgTgt.team_id && tm.user_id !== actorId),
            );
          }) as unknown as T[];
      }
    }

    if (sql.includes('SELECT 1 AS present FROM servers s') && sql.includes('WHERE s.id = $1')) {
      const serverId = params[0] as string;
      if (sql.includes('mg.team_id = ANY($2::text[])')) {
        const mgIds = (params[1] as string[]) ?? [];
        const ok = machineGroups.some((mg) => mg.server_id === serverId && mgIds.includes(mg.team_id));
        return (ok ? [{ present: 1 }] : []) as unknown as T[];
      }
      const actorId = params[1] as string;
      const ok = serverTeamFilter(sql, serverId, params, actorId);
      return (ok ? [{ present: 1 }] : []) as unknown as T[];
    }

    if (sql.includes('SELECT node_role, user_id,') && sql.includes('FROM servers WHERE id = $1 AND revoked_at IS NULL')) {
      const serverId = params[0] as string;
      const actorId = params[1] as string;
      const s = servers.get(serverId);
      if (!s || s.revoked_at !== null) return [];
      return [{
        node_role: s.node_role,
        user_id: s.user_id,
        owner_status: users.get(s.user_id)?.status ?? null,
        actor_status: users.get(actorId)?.status ?? null,
      }] as unknown as T[];
    }

    if (sql.includes('FROM server_shares ss JOIN servers s ON s.id = ss.server_id') && sql.includes('AS shared')) {
      const serverId = params[0] as string;
      const userId = params[1] as string;
      const now = params[2] as number;
      const s = servers.get(serverId);
      const found = Boolean(s && s.user_id !== userId && serverShares.some(
        (sh) => sh.server_id === serverId && sh.target_user_id === userId
          && sh.revoked_at === null && (sh.expires_at === null || sh.expires_at > now),
      ));
      return [{ shared: found }] as unknown as T[];
    }

    if (sql.includes('SELECT (SELECT u.status FROM users u WHERE u.id = $1) AS actor_status')) {
      const userId = params[0] as string;
      const serverId = params[1] as string;
      const s = servers.get(serverId);
      return [{
        actor_status: users.get(userId)?.status ?? null,
        owner_status: s ? (users.get(s.user_id)?.status ?? null) : null,
      }] as unknown as T[];
    }

    if (sql.includes('SELECT EXISTS (SELECT 1 FROM servers WHERE id = $1) AS exists')) {
      return [{ exists: servers.has(params[0] as string) }] as unknown as T[];
    }

    if (sql.includes('SELECT EXISTS (SELECT 1 FROM sessions WHERE server_id = $1 AND name = $2) AS exists')) {
      const serverId = params[0] as string;
      const name = params[1] as string;
      return [{ exists: sessions.some((s) => s.server_id === serverId && s.name === name) }] as unknown as T[];
    }

    if (sql.includes('SELECT project_name FROM sessions WHERE server_id = $1 AND name = $2 LIMIT 1')) {
      const serverId = params[0] as string;
      const name = params[1] as string;
      const sess = sessions.find((s) => s.server_id === serverId && s.name === name);
      return (sess ? [{ project_name: sess.project_name }] : []) as unknown as T[];
    }

    if (sql.includes("SELECT 'server' AS target_kind") && sql.includes('FROM server_shares') && !sql.includes('UNION ALL')) {
      const now = params[0] as number;
      const userId = params[1] as string;
      const serverId = params[2] as string;
      return serverShares
        .filter((sh) => sh.server_id === serverId && sh.target_user_id === userId && sh.revoked_at === null && (sh.expires_at === null || sh.expires_at > now))
        .map((sh) => ({ target_kind: 'server', ...sh, session_name: null, sub_session_id: null })) as unknown as T[];
    }

    if (sql.includes("SELECT 'main' AS target_kind") && sql.includes('FROM session_shares') && !sql.includes('UNION ALL')) {
      const now = params[0] as number;
      const userId = params[1] as string;
      const serverId = params[2] as string;
      const sessionName = params[3] as string;
      return sessionShares
        .filter((sh) => sh.server_id === serverId && sh.target_user_id === userId && sh.session_name === sessionName && sh.revoked_at === null && (sh.expires_at === null || sh.expires_at > now))
        .map((sh) => ({ target_kind: 'main', ...sh, sub_session_id: null })) as unknown as T[];
    }

    if (sql.includes("SELECT 'subsession' AS target_kind") && sql.includes('FROM sub_session_shares') && !sql.includes('UNION ALL')) {
      return [] as unknown as T[];
    }

    if (sql.includes(') shares WHERE target_user_id = $2')) {
      const now = params[0] as number;
      const userId = params[1] as string;
      const srv = serverShares
        .filter((sh) => sh.target_user_id === userId && sh.revoked_at === null && (sh.expires_at === null || sh.expires_at > now))
        .map((sh) => ({ target_kind: 'server', ...sh, session_name: null, sub_session_id: null }));
      const sess = sessionShares
        .filter((sh) => sh.target_user_id === userId && sh.revoked_at === null && (sh.expires_at === null || sh.expires_at > now))
        .map((sh) => ({ target_kind: 'main', ...sh, sub_session_id: null }));
      return [...srv, ...sess] as unknown as T[];
    }

    if (sql.includes('SELECT DISTINCT j.id FROM cron_jobs j')) {
      if (sql.includes('AND p.server_id = $1')) {
        const serverId = params[0] as string;
        const userId = params[1] as string;
        const ids = [...new Set(
          cronProvenance
            .filter((p) => p.server_id === serverId && p.creator_user_id === userId && p.shared)
            .filter((p) => {
              const job = cronJobs.get(p.job_id);
              return Boolean(job && (job.status === 'active' || job.status === 'idle'));
            })
            .map((p) => p.job_id),
        )];
        return ids.map((id) => ({ id })) as unknown as T[];
      }
      const teamIds = (params[0] as string[]) ?? [];
      const userId = params[1] as string;
      const ids = [...new Set(
        cronProvenance
          .filter((p) => p.shared && p.creator_user_id === userId)
          .filter((p) => machineGroups.some((mg) => mg.server_id === p.server_id && teamIds.includes(mg.team_id)))
          .filter((p) => {
            const job = cronJobs.get(p.job_id);
            return Boolean(job && (job.status === 'active' || job.status === 'idle'));
          })
          .map((p) => p.job_id),
      )];
      return ids.map((id) => ({ id })) as unknown as T[];
    }

    if (sql === 'SELECT * FROM cron_jobs WHERE id = $1 FOR UPDATE') {
      const job = cronJobs.get(params[0] as string);
      return (job ? [{ ...job }] : []) as unknown as T[];
    }

    if (sql === 'SELECT creator_user_id, shared FROM cron_job_provenance WHERE job_id = $1 FOR UPDATE') {
      const prov = cronProvenance.find((p) => p.job_id === (params[0] as string));
      return (prov ? [{ creator_user_id: prov.creator_user_id, shared: prov.shared }] : []) as unknown as T[];
    }

    if (sql.includes('SELECT DISTINCT j.*, p.creator_user_id AS prov_creator_user_id, p.shared AS prov_shared FROM cron_jobs j')) {
      if (sql.includes('AND p.server_id = $1')) {
        const serverId = params[0] as string;
        const userId = params[1] as string;
        return cronProvenance
          .filter((p) => p.server_id === serverId && p.creator_user_id === userId && p.shared)
          .map((p) => {
            const job = cronJobs.get(p.job_id);
            return job && (job.status === 'active' || job.status === 'idle')
              ? { ...job, prov_creator_user_id: p.creator_user_id, prov_shared: p.shared }
              : null;
          })
          .filter((row): row is NonNullable<typeof row> => row !== null) as unknown as T[];
      }
      const teamIds = (params[0] as string[]) ?? [];
      const userId = params[1] as string;
      const seenJobIds = new Set<string>();
      const out: Array<SimCronJob & { prov_creator_user_id: string; prov_shared: boolean }> = [];
      for (const p of cronProvenance) {
        if (!p.shared || p.creator_user_id !== userId) continue;
        if (!machineGroups.some((mg) => mg.server_id === p.server_id && teamIds.includes(mg.team_id))) continue;
        const job = cronJobs.get(p.job_id);
        if (!job || (job.status !== 'active' && job.status !== 'idle') || seenJobIds.has(job.id)) continue;
        seenJobIds.add(job.id);
        out.push({ ...job, prov_creator_user_id: p.creator_user_id, prov_shared: p.shared });
      }
      return out as unknown as T[];
    }

    if (sql.includes('SELECT DISTINCT actor.id AS actor_id') && sql.includes('FROM servers s')) {
      const serverId = params[0] as string;
      const actors = (params[1] as string[]) ?? [];
      const s = servers.get(serverId);
      if (!s || s.revoked_at !== null || s.node_role !== NODE_ROLE.CONTROLLED) return [];
      return actors
        .filter((actorId) => {
          if (users.get(actorId)?.status !== 'active') return false;
          if (s.user_id === actorId) return true;
          return machineGroups.some((mg) =>
            mg.server_id === serverId && teamMembers.some((tm) => tm.team_id === mg.team_id && tm.user_id === actorId),
          );
        })
        .map((actor_id) => ({ actor_id })) as unknown as T[];
    }

    if (sql.includes('SELECT mg.team_id') && sql.includes('FROM servers s') && sql.includes('JOIN machine_groups mg')) {
      const serverId = params[0] as string;
      const s = servers.get(serverId);
      if (!s || s.revoked_at !== null) return [];
      return machineGroups.filter((mg) => mg.server_id === serverId).map((mg) => ({ team_id: mg.team_id })) as unknown as T[];
    }

    if (sql.includes('SELECT actor.id AS actor_id') && sql.includes('FROM users actor')) {
      const actorIds = (params[0] as string[]) ?? [];
      return actorIds
        .filter((id) => users.get(id)?.status === 'active')
        .map((actor_id) => ({ actor_id })) as unknown as T[];
    }

    if (sql.includes('SELECT id FROM (') && sql.includes('AS accessible_full')) {
      const userId = params[0] as string;
      const teamIds = params[2] as string[] | undefined;
      const fullIds = [...servers.values()]
        .filter((s) => {
          if (s.node_role === NODE_ROLE.CONTROLLED) return false;
          if (s.user_id === userId) return true;
          if (teamIds) {
            return machineGroups.some((mg) => mg.server_id === s.id && teamIds.includes(mg.team_id));
          }
          return machineGroups.some((mg) =>
            mg.server_id === s.id && teamMembers.some((tm) => tm.team_id === mg.team_id && tm.user_id === userId),
          );
        })
        .map((s) => ({ id: s.id }));
      return fullIds.slice(0, 2) as unknown as T[];
    }

    if (sql.includes('AS shared') && sql.includes('FROM server_shares')) {
      const serverId = params[0] as string;
      const s = servers.get(serverId);
      if (!s) return [{ shared: false }] as unknown as T[];
      if (sql.includes('tm.team_id = ANY($3::text[])')) {
        const searchTeamIds = (params[2] as string[]) ?? [];
        const hasMember = teamMembers.some((tm) => searchTeamIds.includes(tm.team_id) && tm.user_id !== s.user_id);
        return [{ shared: hasMember }] as unknown as T[];
      }
      const hasDirect = machineGroups.some((mg) =>
        mg.server_id === serverId && teamMembers.some((tm) => tm.team_id === mg.team_id && tm.user_id !== s.user_id),
      );
      return [{ shared: hasDirect }] as unknown as T[];
    }

    if (sql.includes('AS allowed') && sql.includes('FROM servers s')) {
      const serverId = params[0] as string;
      const userId = params[1] as string;
      const s = servers.get(serverId);
      if (!s || s.revoked_at !== null) return [{ allowed: false }] as unknown as T[];
      if (s.user_id === userId) return [{ allowed: true }] as unknown as T[];
      if (sql.includes('mg.team_id = ANY($4::text[])')) {
        const teamIds = (params[3] as string[]) ?? [];
        const ok = machineGroups.some((mg) => mg.server_id === serverId && teamIds.includes(mg.team_id));
        return [{ allowed: ok }] as unknown as T[];
      }
      const ok = machineGroups.some((mg) =>
        mg.server_id === serverId && teamMembers.some((tm) => tm.team_id === mg.team_id && tm.user_id === userId),
      );
      return [{ allowed: ok }] as unknown as T[];
    }

    if (sql.includes('FROM server_private_device_blocks')) {
      const serverId = params[0] as string;
      const userId = params[1] as string;
      const block = privateBlocks.find((b) => b.server_id === serverId && b.user_id === userId);
      return (block ? [{ block_private_devices: block.block_private_devices }] : []) as unknown as T[];
    }

    if (sql.includes('SELECT DISTINCT mg_src.team_id')) {
      const sourceServerId = params[0] as string;
      const teamIds = [...new Set(
        machineGroups
          .filter((mg) => {
            if (mg.server_id === sourceServerId) return true;
            const link = servers.get(mg.server_id);
            return Boolean(link && link.host_server_id === sourceServerId && link.revoked_at === null);
          })
          .map((mg) => mg.team_id),
      )];
      return teamIds.map((team_id) => ({ team_id })) as unknown as T[];
    }

    if (sql.includes('SELECT 1 AS present') && sql.includes('FROM team_members tm')) {
      const searchTeamIds = (params[0] as string[]) ?? [];
      const actingUserId = params[1] as string;
      const hasOther = teamMembers.some((tm) => searchTeamIds.includes(tm.team_id) && tm.user_id !== actingUserId);
      return (hasOther ? [{ present: 1 }] : []) as unknown as T[];
    }

    if (sql.includes('FROM servers s') && sql.includes('WHERE s.id = ANY($1::text[])')) {
      const targetIds = (params[0] as string[]) ?? [];
      const actingUserId = params[1] as string;
      const sourceServerId = params[2] as string;
      const nonSoloTeamIds = params[3] as string[] | undefined;
      return [...servers.values()]
        .filter((s) => {
          if (!targetIds.includes(s.id) || s.user_id !== actingUserId || s.id === sourceServerId) return false;
          if (nonSoloTeamIds) {
            return !machineGroups.some((mg) => mg.server_id === s.id && nonSoloTeamIds.includes(mg.team_id));
          }
          return !machineGroups.some((mgTgt) =>
            mgTgt.server_id === s.id
            && machineGroups.some((mgSrc) => mgSrc.server_id === sourceServerId && mgSrc.team_id === mgTgt.team_id)
            && teamMembers.some((tm) => tm.team_id === mgTgt.team_id && tm.user_id !== actingUserId),
          );
        })
        .map((s) => ({ id: s.id })) as unknown as T[];
    }

    if (sql.includes('FROM verification_machine_profiles')) {
      const userId = params[0] as string;
      const sourceServerId = (params[3] as string | null) ?? null;
      const nonSoloTeamIds = params[4] as string[] | undefined;
      return verificationMachines
        .filter((vm) => vm.user_id === userId)
        .filter((vm) => {
          if (!sourceServerId || vm.kind !== 'controlled_node') return true;
          const targetServer = servers.get(vm.target);
          if (!targetServer || targetServer.user_id !== userId || targetServer.id === sourceServerId) return true;
          if (nonSoloTeamIds) {
            return machineGroups.some((mg) => mg.server_id === targetServer.id && nonSoloTeamIds.includes(mg.team_id));
          }
          return false;
        }) as unknown as T[];
    }

    if (sql.includes('FROM cloud_docs') && sql.includes('WHERE id = $1')) {
      const doc = cloudDocs.get(params[0] as string);
      return (doc ? [doc] : []) as unknown as T[];
    }

    if (sql.includes('SELECT id, status, username, display_name FROM users WHERE id = $1')) {
      const u = users.get(params[0] as string);
      return (u ? [u] : []) as unknown as T[];
    }

    if (sql.includes('SELECT status, sessions_valid_after, password_must_change FROM users WHERE id = $1')) {
      const u = users.get(params[0] as string);
      return (u ? [{ status: u.status, sessions_valid_after: 0, password_must_change: false }] : []) as unknown as T[];
    }

    if (sql.includes('FROM cloud_doc_shares') && sql.includes('WHERE target_kind = $1 AND target_id = $2')) {
      const targetKind = params[0] as string;
      const targetId = params[1] as string;
      return cloudDocShares.filter(
        (s) => s.target_kind === targetKind && s.target_id === targetId && s.revoked_at === null,
      ) as unknown as T[];
    }

    if (sql.includes('SELECT status FROM users WHERE id = $1')) {
      const u = users.get(params[0] as string);
      return (u ? [{ status: u.status }] : []) as unknown as T[];
    }

    if (sql.includes('SELECT id, user_id, (SELECT u.status FROM users u WHERE u.id = servers.user_id) AS owner_status FROM servers WHERE id = $1')) {
      const s = servers.get(params[0] as string);
      if (!s) return [];
      return [{ id: s.id, user_id: s.user_id, owner_status: users.get(s.user_id)?.status ?? null }] as unknown as T[];
    }

    if (sql.includes('FROM document_shares ds')) {
      return documentShares
        .filter((ds) => ds.revoked_at === null)
        .map((ds) => ({
          ...ds,
          server_name: servers.get(ds.server_id)?.name ?? null,
        })) as unknown as T[];
    }

    if (sql.includes('SELECT * FROM document_shares') && sql.includes('WHERE server_id = $1')) {
      const serverId = params[0] as string;
      return documentShares.filter((ds) => ds.revoked_at === null && ds.server_id === serverId) as unknown as T[];
    }

    return [];
  };

  const db = {
    query: queryImpl,
    async queryOne<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
      const rows = await queryImpl<T>(sql, params);
      return rows[0] ?? null;
    },
    async execute(sql: string, params: unknown[] = []): Promise<{ changes: number; lastInsertRowid: number }> {
      recordedQueries.push({ sql, params });
      if (sql.includes('UPDATE cron_jobs') && sql.includes("SET status = 'paused'")) {
        if (sql.includes('WHERE id = $1 AND status IN') || sql.replace(/\s+/g, ' ').includes("WHERE id = $1 AND status IN ('active', 'idle')")) {
          const jobId = params[0] as string;
          const now = params[1] as number;
          const job = cronJobs.get(jobId);
          if (job && (job.status === 'active' || job.status === 'idle')) {
            job.status = 'paused';
            job.updated_at = now;
            return { changes: 1, lastInsertRowid: 0 };
          }
          return { changes: 0, lastInsertRowid: 0 };
        }
        if (sql.includes('AND id = ANY($1::text[])')) {
          const ids = (params[0] as string[]) ?? [];
          const now = params[1] as number;
          let changes = 0;
          for (const id of ids) {
            const job = cronJobs.get(id);
            if (job && (job.status === 'active' || job.status === 'idle')) {
              job.status = 'paused';
              job.updated_at = now;
              changes++;
            }
          }
          return { changes, lastInsertRowid: 0 };
        }
        const expandedRevoked = (params[0] as string[]) ?? [];
        const userId = params[1] as string;
        const now = params[2] as number;
        const remainingTeamIds = params[3] as string[] | undefined;
        let changes = 0;
        for (const p of cronProvenance) {
          if (!p.shared || p.creator_user_id !== userId) continue;
          const matchesRevoked = machineGroups.some(
            (mg) => mg.server_id === p.server_id && expandedRevoked.includes(mg.team_id),
          );
          if (!matchesRevoked) continue;
          const stillCovered = remainingTeamIds
            ? machineGroups.some((mg) => mg.server_id === p.server_id && remainingTeamIds.includes(mg.team_id))
            : false;
          if (stillCovered) continue;
          const job = cronJobs.get(p.job_id);
          if (job && (job.status === 'active' || job.status === 'idle')) {
            job.status = 'paused';
            job.updated_at = now;
            changes++;
          }
        }
        return { changes, lastInsertRowid: 0 };
      }
      return { changes: 0, lastInsertRowid: 0 };
    },
    async transaction<T>(fn: (txDb: Database) => Promise<T>): Promise<T> {
      return fn(db);
    },
  } as unknown as Database;

  const createPlugin = (opts?: { omitTeamNames?: boolean; tryEscalateInheritedRole?: boolean }): EnterpriseServerPlugin => ({
    name: 'test-enterprise-subdept',
    schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 1 },
    registerRoutes: () => {},
    async resolveEffectiveTeamMemberships(_db, userId): Promise<EffectiveTeamMembership[]> {
      const out: EffectiveTeamMembership[] = [];
      for (const tm of teamMembers) {
        if (tm.user_id !== userId) continue;
        out.push({
          teamId: tm.team_id,
          role: tm.role,
          direct: true,
          ...(opts?.omitTeamNames ? {} : { teamName: teams.get(tm.team_id)?.name }),
        });
        for (const anc of getAncestors(tm.team_id)) {
          out.push({
            teamId: anc,
            // Deliberately emit 'admin' when testing defensive clamping!
            role: opts?.tryEscalateInheritedRole ? 'admin' : 'member',
            direct: false,
            ...(opts?.omitTeamNames ? {} : { teamName: teams.get(anc)?.name }),
          });
        }
      }
      return out;
    },
    async resolveTeamHierarchyScope(_db, teamId): Promise<TeamHierarchyScope> {
      return {
        ancestorTeamIds: getAncestors(teamId),
        descendantTeamIds: getDescendants(teamId),
      };
    },
    async enrichTeamList(_db, _userId, list) {
      return list.map((item) => {
        const meta = teams.get(item.id);
        return {
          ...item,
          parentTeamId: meta?.parent_team_id ?? null,
          displayPath: meta?.parent_team_id ? `${teams.get(meta.parent_team_id)?.name ?? meta.parent_team_id} / ${item.name}` : item.name,
        };
      });
    },
  });

  return {
    db,
    teams,
    teamMembers,
    cronJobs,
    cronProvenance,
    serverShares,
    sessionShares,
    recordedQueries,
    setOnQueryHook: (hook: ((sql: string, params: unknown[]) => void) | null) => {
      onQueryHook = hook;
    },
    createPlugin,
  };
}

describe('Enterprise sub-department inheritance hooks', () => {
  afterEach(() => {
    vi.useRealTimers();
    __setLoadedEnterpriseServerPluginForTests(null);
    WsBridge.disposeAll();
    vi.restoreAllMocks();
  });

  it('clamps inherited roles to member, deduplicates, and resists cycles/duplicates', async () => {
    const { db, createPlugin } = createRelationalTestState();
    const cyclicPlugin: EnterpriseServerPlugin = {
      ...createPlugin({ tryEscalateInheritedRole: true }),
      async resolveEffectiveTeamMemberships() {
        return [
          { teamId: 'dept_rd', role: 'owner', direct: false, teamName: 'R&D' },
          { teamId: 'dept_rd', role: 'admin', direct: false },
          { teamId: 'dept_fe', role: 'member', direct: false, teamName: 'Frontend' },
          { teamId: 'dept_fe', role: 'admin', direct: true },
        ];
      },
      async resolveTeamHierarchyScope(_db, teamId) {
        if (teamId === 'a') return { ancestorTeamIds: ['b', 'b', 'a', '  '], descendantTeamIds: ['c', 'c', 'a'] };
        return { ancestorTeamIds: ['a'], descendantTeamIds: ['a'] };
      },
    };
    __setLoadedEnterpriseServerPluginForTests(cyclicPlugin);

    const memberships = await resolveEffectiveTeamMemberships(db, 'alice');
    expect(memberships).toEqual([
      { teamId: 'dept_rd', role: 'member', direct: false, teamName: 'R&D' },
      { teamId: 'dept_fe', role: 'admin', direct: true, teamName: 'Frontend' },
    ]);

    const { allTeamIds, managementTeamIds } = await resolveEffectiveTeamIds(db, 'alice');
    expect(allTeamIds).toEqual(['dept_rd', 'dept_fe']);
    expect(managementTeamIds).toEqual(['dept_fe']);

    expect(await expandTeamWithAncestors(db, ['a', 'a', ''])).toEqual(['a', 'b']);
    expect(await expandTeamWithDescendants(db, ['a', 'a'])).toEqual(['a', 'c']);
    expect(collectMachineGroupScopeTeamIds({ teamId: 'a', teamIds: ['b', 'a', ''] })).toEqual(['a', 'b']);
  });

  it('grants Route A downward access with member-only cap and preserves upward/sibling isolation', async () => {
    const state = createRelationalTestState();
    // Test defensive clamping even if plugin emits inherited admin!
    __setLoadedEnterpriseServerPluginForTests(state.createPlugin({ tryEscalateInheritedRole: true }));

    // Sub-department admin alice inherits parent dept_rd machines as 'member' only
    expect(await resolveServerMembershipRole(state.db, 'srv_rd_full', 'alice')).toBe('member');
    expect(await resolveServerMembershipRole(state.db, 'srv_rd_ctrl', 'alice')).toBe('member');
    // Direct admin on own sub-department remains admin
    expect(await resolveServerMembershipRole(state.db, 'srv_fe_ctrl', 'alice')).toBe('admin');
    // Upward & sibling isolation: parent member bob cannot see fe; alice cannot see be
    expect(await resolveServerMembershipRole(state.db, 'srv_fe_ctrl', 'bob')).toBe('none');
    expect(await resolveServerMembershipRole(state.db, 'srv_be_ctrl', 'alice')).toBe('none');

    const aliceServers = await getServersByUserId(state.db, 'alice');
    expect(aliceServers.map((s) => s.id).sort()).toEqual(['srv_fe_ctrl', 'srv_rd_2', 'srv_rd_ctrl', 'srv_rd_full']);

    const bobServers = await getServersByUserId(state.db, 'bob');
    expect(bobServers.map((s) => s.id).sort()).toEqual(['srv_rd_2', 'srv_rd_ctrl', 'srv_rd_full']);

    // Controlled machine access & remote desktop host access: can_rename MUST be false on inherited parent machines!
    const rdAccess = await resolveControlledMachineAccess(state.db, 'alice', 'srv_rd_ctrl', 1000);
    expect(rdAccess?.access_role).toBe('participant');
    expect(rdAccess?.can_rename).toBe(false);
    expect(await resolveControlledMachineManagementAccess(state.db, 'alice', 'srv_rd_ctrl', 1000, 'rename')).toBeNull();

    // Own child-dept controlled machine permits rename
    const feAccess = await resolveControlledMachineAccess(state.db, 'alice', 'srv_fe_ctrl', 1000);
    expect(feAccess?.can_rename).toBe(true);
    expect(await resolveControlledMachineManagementAccess(state.db, 'alice', 'srv_fe_ctrl', 1000, 'rename')).not.toBeNull();

    // Upward isolation on controlled machines, remote desktop hosts, and read actors
    expect(await resolveControlledMachineAccess(state.db, 'bob', 'srv_fe_ctrl', 1000)).toBeNull();
    expect(await resolveRemoteDesktopHostAccess(state.db, 'bob', 'srv_fe_ctrl', 1000)).toBeNull();
    expect(await resolveRemoteDesktopHostAccess(state.db, 'alice', 'srv_rd_ctrl', 1000)).not.toBeNull();

    const listAlice = await listAccessibleControlledMachines(state.db, 'alice', 1000, 50);
    expect(listAlice.map((m) => m.id).sort()).toEqual(['srv_fe_ctrl', 'srv_rd_2', 'srv_rd_ctrl']);

    const readActorsRd = await resolveControlledMachineReadActors(state.db, 'srv_rd_ctrl', ['alice', 'carol', 'owner_rd'], 1000);
    expect([...readActorsRd].sort()).toEqual(['alice', 'carol', 'owner_rd']);
    const readActorsFe = await resolveControlledMachineReadActors(state.db, 'srv_fe_ctrl', ['alice', 'bob', 'carol'], 1000);
    expect([...readActorsFe]).toEqual(['alice']);

    const pushAlice = await getAccessiblePushServerIds(state.db, 'alice');
    expect(pushAlice).toContain('srv_rd_full');
    expect(pushAlice).toContain('srv_rd_2');
  });

  it('propagates cloud docs and document shares downward without allowing upward leakage', async () => {
    const state = createRelationalTestState();
    __setLoadedEnterpriseServerPluginForTests(state.createPlugin({ omitTeamNames: true }));

    // Cloud docs: alice reads doc shared to parent dept_rd (even when plugin omitted teamName)
    const aliceDoc = await resolveCloudDocAccess(state.db, 'cdoc_rd', 'alice');
    expect(aliceDoc.allowed).toBe(true);
    if (aliceDoc.allowed) {
      expect(aliceDoc.sharedTeamName).toBe('R&D');
    }
    // Upward / sibling isolation on child doc
    const bobDoc = await resolveCloudDocAccess(state.db, 'cdoc_fe', 'bob');
    expect(bobDoc.allowed).toBe(false);
    const carolDoc = await resolveCloudDocAccess(state.db, 'cdoc_fe', 'carol');
    expect(carolDoc.allowed).toBe(false);
    // Cloud doc picker stays restricted to direct teams so sub-dept cannot share upward
    const pickerTeams = await listUserTeamsForCloudDocs(state.db, 'alice');
    expect(pickerTeams.map((t) => t.id)).toEqual(['dept_fe']);

    // Document shares: direct team:dept_fe plus inherited team:dept_rd and wildcard * work downward for alice
    const sharedDocsAlice = await listDocumentsSharedWithUser(state.db, 'alice', 1000);
    expect(sharedDocsAlice.map((d) => d.id).sort()).toEqual(['ds_fe_team', 'ds_rd_team', 'ds_rd_wild']);
    const rdTeamGrant = sharedDocsAlice.find((d) => d.id === 'ds_rd_team');
    expect(rdTeamGrant?.targetTeamName).toBe('R&D');

    const aliceDocAuth = await resolveEffectiveDocumentAccess(state.db, {
      serverId: 'srv_rd_full', userId: 'alice', filePath: '/docs/rd.md', now: 1000,
    });
    expect(aliceDocAuth.allowed).toBe(true);
    expect(await isUserInServerTeam(state.db, 'srv_rd_full', 'alice')).toBe(true);

    // Upward / sibling isolation on child doc share
    const bobFeAuth = await resolveEffectiveDocumentAccess(state.db, {
      serverId: 'srv_fe_ctrl', userId: 'bob', filePath: '/docs/fe.md', now: 1000,
    });
    expect(bobFeAuth.allowed).toBe(false);
  });

  it('enforces server-share boundaries, ancestor WS invalidation, sibling-safe cron pause, and desc lock', async () => {
    const state = createRelationalTestState();
    __setLoadedEnterpriseServerPluginForTests(state.createPlugin());

    // Parent server bound to dept_rd where only non-owner bob/alice are in rd/fe -> shared
    expect(await isSharedOrContributedServer(state.db, 'srv_rd_full')).toBe(true);
    // Remove bob so ONLY descendant alice (in dept_fe) can reach dept_rd: must STILL be shared!
    state.teamMembers.splice(state.teamMembers.findIndex((tm) => tm.user_id === 'bob'), 1);
    expect(await isSharedOrContributedServer(state.db, 'srv_rd_full')).toBe(true);
    // Solo child server owned by alice in dept_fe_solo with no other members in dept_fe_solo -> NOT shared even though dept_rd/dept_fe have members!
    expect(await isSharedOrContributedServer(state.db, 'srv_fe_solo')).toBe(false);

    expect(await canManageOwnPrivateDevicePolicy(state.db, 'srv_rd_full', 'alice')).toBe(true);
    expect(await canManageOwnPrivateDevicePolicy(state.db, 'srv_fe_solo', 'owner_rd')).toBe(false);

    // Private-device blocking: srv_rd_2 shares dept_rd (which has descendant alice), srv_private is unshared -> blocked
    const blocked = await findBlockedPrivateDeviceServerIds(state.db, {
      sourceServerId: 'srv_rd_full', actingUserId: 'owner_rd', targetServerIds: ['srv_rd_2', 'srv_private'],
    });
    expect([...blocked]).toEqual(['srv_private']);

    const vmList = await listVerificationMachines(state.db, 'owner_rd', undefined, {
      excludePrivateControlledOnSourceServerId: 'srv_rd_full',
    });
    expect(vmList.map((m) => m.id)).toEqual(['vm_rd_2']);

    // Job dispatch locks team_members across descendants of parent machine group
    state.recordedQueries.length = 0;
    await lockSharedAuthorizationRowsForClaim(state.db, 'srv_rd_full', ['alice']);
    const lockQuery = state.recordedQueries.find((q) => q.sql.includes('FROM team_members tm') || (q.sql.includes('FROM team_members') && q.sql.includes('FOR SHARE')));
    expect(lockQuery?.params[0]).toEqual(['dept_rd', 'dept_fe', 'dept_be', 'dept_fe_solo']);

    // Sibling sub-department cron pause test: alice is in BOTH dept_fe and dept_be under dept_rd.
    // Remove alice from dept_fe while she stays in dept_be -> cron_fe paused, cron_rd preserved!
    state.teamMembers.push({ team_id: 'dept_be', user_id: 'alice', role: 'member' });
    state.teamMembers.splice(state.teamMembers.findIndex((tm) => tm.team_id === 'dept_fe' && tm.user_id === 'alice'), 1);
    await pauseRevokedSharedCronJobs(state.db, { teamId: 'dept_fe', userId: 'alice', now: 2000 });
    expect(state.cronJobs.get('cron_fe')?.status).toBe('paused');
    expect(state.cronJobs.get('cron_rd')?.status).toBe('active');
    expect(state.cronJobs.get('cron_rd_proj_b')?.status).toBe('active');

    // Now remove alice from dept_be as well -> last path to dept_rd is gone, cron_rd & cron_rd_proj_b paused!
    state.teamMembers.splice(state.teamMembers.findIndex((tm) => tm.team_id === 'dept_be' && tm.user_id === 'alice'), 1);
    await pauseRevokedSharedCronJobs(state.db, { teamId: 'dept_be', userId: 'alice', now: 3000 });
    expect(state.cronJobs.get('cron_rd')?.status).toBe('paused');
    expect(state.cronJobs.get('cron_rd_proj_b')?.status).toBe('paused');
  });

  it('keeps isWholeServerShareUser strictly bound to active server_shares for inherited cron dispatch (P0 #1)', async () => {
    const state = createRelationalTestState();
    __setLoadedEnterpriseServerPluginForTests(state.createPlugin());

    state.serverShares.push({
      id: 'ss_carol', server_id: 'srv_rd_full', target_user_id: 'carol',
      role: 'participant', exec_granted: false, created_by: 'owner_rd',
      created_at: 100, updated_at: 100, expires_at: null, revoked_at: null,
    });

    // Real owner and inherited sub-department member must NOT be misclassified as whole-server share users
    expect(await isWholeServerShareUser(state.db, 'srv_rd_full', 'owner_rd', 1000)).toBe(false);
    expect(await isWholeServerShareUser(state.db, 'srv_rd_full', 'alice', 1000)).toBe(false);
    // Actual whole-server share participant IS detected
    expect(await isWholeServerShareUser(state.db, 'srv_rd_full', 'carol', 1000)).toBe(true);
    // Downstream effect: inherited member alice dispatches shared cron normally via group path without share_shares lookup
    const cronRd = state.cronJobs.get('cron_rd')!;
    const auth = await verifySharedCronCreatorStillAuthorized(
      state.db,
      cronRd,
      1000,
      { creator_user_id: 'alice', shared: true },
      { isWholeServerShareUser },
    );
    expect(auth).toEqual({ authorized: true });
  });

  it('revalidates and closes standard FULL WsBridge connections on inherited group revocation and hierarchy moves (P0 #2)', async () => {
    const state = createRelationalTestState();
    __setLoadedEnterpriseServerPluginForTests(state.createPlugin());

    const makeWs = () => ({
      readyState: 1,
      send: vi.fn(),
      close: vi.fn(),
      on: vi.fn(),
    });

    const bridge = WsBridge.get('srv_rd_full');
    const hubSpy = vi.spyOn(globalTaskHub, 'handleMachineGroupInvalidation').mockResolvedValue();

    // alice has two paths to dept_rd: dept_fe and dept_be.
    state.teamMembers.push({ team_id: 'dept_be', user_id: 'alice', role: 'member' });

    const wsAlice = makeWs();
    const wsOwner = makeWs();
    const wsCarol = makeWs();
    bridge.handleBrowserConnection(wsAlice as never, 'alice', state.db);
    bridge.handleBrowserConnection(wsOwner as never, 'owner_rd', state.db);
    bridge.handleBrowserConnection(wsCarol as never, 'carol', state.db);
    expect(bridge.browserCount).toBe(3);

    // 1. Remove dept_fe only -> sibling dept_be still grants access; wsAlice stays open!
    state.teamMembers.splice(state.teamMembers.findIndex((tm) => tm.team_id === 'dept_fe' && tm.user_id === 'alice'), 1);
    await mutateAndRevalidateMachineGroupAccess(state.db, { teamId: 'dept_fe', actorId: 'alice' }, async () => {});
    expect(wsAlice.close).not.toHaveBeenCalled();
    expect(wsOwner.close).not.toHaveBeenCalled();
    expect(wsCarol.close).not.toHaveBeenCalled();
    expect(bridge.browserCount).toBe(3);
    expect(hubSpy).toHaveBeenCalledTimes(1);

    // 2. Remove last path dept_be with actorId -> ONLY wsAlice is cleaned up & closed; wsCarol & wsOwner stay open and receive broadcasts!
    state.teamMembers.splice(state.teamMembers.findIndex((tm) => tm.team_id === 'dept_be' && tm.user_id === 'alice'), 1);
    await mutateAndRevalidateMachineGroupAccess(state.db, { teamId: 'dept_be', actorId: 'alice' }, async () => {});
    expect(wsAlice.close).toHaveBeenCalledWith(1008, 'machine_group_revoked');
    expect(wsOwner.close).not.toHaveBeenCalled();
    expect(wsCarol.close).not.toHaveBeenCalled();
    expect(bridge.browserCount).toBe(2);

    wsAlice.send.mockClear();
    wsCarol.send.mockClear();
    bridge.broadcastToBrowsers(JSON.stringify({ type: 'ping' }));
    expect(wsAlice.send).not.toHaveBeenCalled();
    expect(wsCarol.send).toHaveBeenCalledTimes(1);

    // 3. Omitted actorId (e.g., team hierarchy move) revalidates all standard sockets on ancestor FULL server!
    state.teamMembers.push({ team_id: 'dept_fe', user_id: 'alice', role: 'admin' });
    const wsAliceMoved = makeWs();
    bridge.handleBrowserConnection(wsAliceMoved as never, 'alice', state.db);
    expect(bridge.browserCount).toBe(3);

    // Move dept_fe out from under dept_rd, then invalidate without actorId
    state.teams.get('dept_fe')!.parent_team_id = null;
    await applyMachineGroupInvalidation(state.db, { teamIds: ['dept_fe', 'dept_rd'] });
    expect(wsAliceMoved.close).toHaveBeenCalledWith(1008, 'machine_group_revoked');
    expect(wsOwner.close).not.toHaveBeenCalled();
    expect(wsCarol.close).not.toHaveBeenCalled();
    expect(bridge.browserCount).toBe(2);
  });

  it('preserves shared crons during team revocation when whole-server or matching session participant shares remain valid (P0 #3)', async () => {
    const state = createRelationalTestState();
    __setLoadedEnterpriseServerPluginForTests(state.createPlugin());

    // Case A: alice holds an active whole-server participant share on srv_rd_full expiring at 5000
    state.serverShares.push({
      id: 'ss_alice_srv', server_id: 'srv_rd_full', target_user_id: 'alice',
      role: 'participant', exec_granted: false, created_by: 'owner_rd',
      created_at: 100, updated_at: 100, expires_at: 5000, revoked_at: null,
    });
    // Revoke alice's last team path (dept_fe) at now=2000 -> cron_fe pauses, cron_rd & cron_rd_proj_b stay active!
    state.teamMembers.splice(state.teamMembers.findIndex((tm) => tm.team_id === 'dept_fe' && tm.user_id === 'alice'), 1);
    await pauseRevokedSharedCronJobs(state.db, { teamId: 'dept_fe', userId: 'alice', now: 2000 });
    expect(state.cronJobs.get('cron_fe')?.status).toBe('paused');
    expect(state.cronJobs.get('cron_rd')?.status).toBe('active');
    expect(state.cronJobs.get('cron_rd_proj_b')?.status).toBe('active');

    // Now the independent server_shares grant expires at now=6000 -> both srv_rd_full crons have no path left and pause!
    await pauseRevokedSharedCronJobs(state.db, { serverId: 'srv_rd_full', userId: 'alice', now: 6000 });
    expect(state.cronJobs.get('cron_rd')?.status).toBe('paused');
    expect(state.cronJobs.get('cron_rd_proj_b')?.status).toBe('paused');

    // Case B: scope-matched main session_shares grant preserves matching session cron while pausing uncovered session cron
    state.serverShares.length = 0;
    state.teamMembers.push({ team_id: 'dept_fe', user_id: 'alice', role: 'admin' });
    state.cronJobs.get('cron_rd')!.status = 'active';
    state.cronJobs.get('cron_rd_proj_b')!.status = 'active';
    state.sessionShares.push({
      id: 'sess_alice_a', server_id: 'srv_rd_full', session_name: 'deck_proj_a_brain',
      target_user_id: 'alice', role: 'participant', created_by: 'owner_rd',
      created_at: 100, updated_at: 100, expires_at: null, revoked_at: null,
    });
    state.teamMembers.splice(state.teamMembers.findIndex((tm) => tm.team_id === 'dept_fe' && tm.user_id === 'alice'), 1);
    await pauseRevokedSharedCronJobs(state.db, { teamId: 'dept_fe', userId: 'alice', now: 7000 });
    expect(state.cronJobs.get('cron_rd')?.status).toBe('active');
    expect(state.cronJobs.get('cron_rd_proj_b')?.status).toBe('paused');
  });

  it('adds zero extra standard-socket DB queries in public mode, legacy plugins, and standalone tab-share revalidation (Round 2 P0 #1)', async () => {
    const state = createRelationalTestState();
    const makeWs = () => ({ readyState: 1, send: vi.fn(), close: vi.fn(), on: vi.fn() });
    const bridge = WsBridge.get('srv_rd_full');
    const wsAlice = makeWs();
    bridge.handleBrowserConnection(wsAlice as never, 'alice', state.db);
    vi.spyOn(globalTaskHub, 'handleMachineGroupInvalidation').mockResolvedValue();

    // 1. No plugin loaded (public edition): revalidateShareSocketsForUser, revalidateMachineGroupAccess,
    //    and applyMachineGroupInvalidation execute ZERO standard-socket resolveServerWebSocketAccess queries.
    __setLoadedEnterpriseServerPluginForTests(null);
    state.recordedQueries.length = 0;
    await bridge.revalidateShareSocketsForUser('alice');
    await bridge.revalidateMachineGroupAccess();
    await applyMachineGroupInvalidation(state.db, { teamId: 'dept_fe', actorId: 'alice' });
    expect(state.recordedQueries.some((q) => q.sql.includes('SELECT node_role, user_id,'))).toBe(false);

    // 2. Legacy plugin without resolveEffectiveTeamMemberships: still ZERO extra standard-socket queries.
    __setLoadedEnterpriseServerPluginForTests({
      name: 'legacy-no-subdept',
      schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 1 },
      registerRoutes: () => {},
    });
    state.recordedQueries.length = 0;
    await bridge.revalidateShareSocketsForUser('alice');
    await bridge.revalidateMachineGroupAccess();
    await applyMachineGroupInvalidation(state.db, { teamId: 'dept_fe', actorId: 'alice' });
    expect(state.recordedQueries.some((q) => q.sql.includes('SELECT node_role, user_id,'))).toBe(false);

    // 3. Even with hierarchy plugin loaded, standalone tab-sharing route call revalidateShareSocketsForUser('alice')
    //    does NOT trigger standard FULL socket DB queries.
    __setLoadedEnterpriseServerPluginForTests(state.createPlugin());
    state.recordedQueries.length = 0;
    await bridge.revalidateShareSocketsForUser('alice');
    expect(state.recordedQueries.some((q) => q.sql.includes('SELECT node_role, user_id,'))).toBe(false);
    expect(wsAlice.close).not.toHaveBeenCalled();
  });

  it('fences standard FULL sockets fail-closed and rejects invalidation on DB error so receipts never ack (Round 2 P0 #2)', async () => {
    const state = createRelationalTestState();
    __setLoadedEnterpriseServerPluginForTests(state.createPlugin());
    const makeWs = () => ({ readyState: 1, send: vi.fn(), close: vi.fn(), on: vi.fn() });
    const bridge = WsBridge.get('srv_rd_full');
    const wsAlice = makeWs();
    const wsOwner = makeWs();
    bridge.handleBrowserConnection(wsAlice as never, 'alice', state.db);
    bridge.handleBrowserConnection(wsOwner as never, 'owner_rd', state.db);
    vi.spyOn(globalTaskHub, 'handleMachineGroupInvalidation').mockResolvedValue();

    // Remove alice's last team path, then simulate a transient DB read failure inside resolveServerWebSocketAccess
    state.teamMembers.splice(state.teamMembers.findIndex((tm) => tm.team_id === 'dept_fe' && tm.user_id === 'alice'), 1);
    state.setOnQueryHook((sql) => {
      if (sql.includes('SELECT node_role, user_id,')) {
        throw new Error('simulated_db_failure');
      }
    });

    await expect(
      applyMachineGroupInvalidation(state.db, { teamId: 'dept_fe', actorId: 'alice' }),
    ).rejects.toThrow('simulated_db_failure');

    // Stale candidate socket was immediately fenced & closed; broadcast cannot reach it; owner socket stays intact.
    expect(wsAlice.close).toHaveBeenCalledWith(1008, 'machine_group_revalidation_failed');
    expect(wsOwner.close).not.toHaveBeenCalled();
    expect(bridge.browserCount).toBe(1);
    wsAlice.send.mockClear();
    wsOwner.send.mockClear();
    bridge.broadcastToBrowsers(JSON.stringify({ type: 'ping' }));
    expect(wsAlice.send).not.toHaveBeenCalled();
    expect(wsOwner.send).toHaveBeenCalledTimes(1);
  });

  it('re-checks locked cron_jobs + provenance + team_members in tx so concurrent owner takeover or sibling restore is never overwritten (Round 2 P0 #3)', async () => {
    const state = createRelationalTestState();
    __setLoadedEnterpriseServerPluginForTests(state.createPlugin());

    // 1. Concurrent owner takeover between candidate query and FOR UPDATE lock (matching cron-api.ts:1001-1012, 1179-1182):
    //    remove alice from dept_fe, discover candidate cron_rd, then simulate owner taking over and deleting provenance right at lock acquisition.
    state.teamMembers.splice(state.teamMembers.findIndex((tm) => tm.team_id === 'dept_fe' && tm.user_id === 'alice'), 1);
    let tookOver = false;
    state.setOnQueryHook((sql, params) => {
      if (!tookOver && sql === 'SELECT * FROM cron_jobs WHERE id = $1 FOR UPDATE' && params[0] === 'cron_rd') {
        tookOver = true;
        const idx = state.cronProvenance.findIndex((p) => p.job_id === 'cron_rd');
        if (idx >= 0) state.cronProvenance.splice(idx, 1);
      }
    });
    await pauseRevokedSharedCronJobs(state.db, { teamId: 'dept_fe', userId: 'alice', now: 8000 });
    expect(state.cronJobs.get('cron_rd')?.status).toBe('active');
    expect(state.cronJobs.get('cron_fe')?.status).toBe('paused');

    // 2. Concurrent sibling team restoration right before/during lock acquisition:
    //    restore cron_rd shared provenance and revoke dept_fe, then inject sibling dept_be membership at FOR UPDATE lock time.
    state.setOnQueryHook(null);
    state.cronProvenance.push({ job_id: 'cron_rd', server_id: 'srv_rd_full', creator_user_id: 'alice', shared: true });
    let siblingRestored = false;
    state.setOnQueryHook((sql, params) => {
      if (!siblingRestored && sql === 'SELECT * FROM cron_jobs WHERE id = $1 FOR UPDATE' && params[0] === 'cron_rd') {
        siblingRestored = true;
        state.teamMembers.push({ team_id: 'dept_be', user_id: 'alice', role: 'member' });
      }
    });
    await pauseRevokedSharedCronJobs(state.db, { teamId: 'dept_fe', userId: 'alice', now: 9000 });
    expect(state.cronJobs.get('cron_rd')?.status).toBe('active');
  });

  it('enriches GET /api/team via plugin and stays unchanged in public edition', async () => {
    const state = createRelationalTestState();
    const signingKey = 'test-subdept-signing-key-32-chars!!';
    const app = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
    app.route('/api/team', teamRoutes);

    const token = await signJwt({ sub: 'alice', type: ACCOUNT_SESSION_JWT_TYPE }, signingKey, 3600);
    const makeEnv = () => ({ DB: state.db, JWT_SIGNING_KEY: signingKey } as unknown as Env);

    // Public edition (no plugin)
    __setLoadedEnterpriseServerPluginForTests(null);
    const publicRes = await app.request('/api/team', { headers: { Authorization: `Bearer ${token}` } }, makeEnv());
    expect(publicRes.status).toBe(200);
    expect(await publicRes.json()).toEqual({
      teams: [{ id: 'dept_fe', name: 'Frontend', role: 'admin' }],
    });
    expect(await resolveEffectiveTeamMemberships(state.db, 'alice')).toEqual([
      { teamId: 'dept_fe', role: 'admin', direct: true, teamName: 'Frontend' },
    ]);
    expect(await expandTeamWithAncestors(state.db, ['dept_fe'])).toEqual(['dept_fe']);

    // Enterprise plugin with enrichTeamList
    __setLoadedEnterpriseServerPluginForTests(state.createPlugin());
    const eeRes = await app.request('/api/team', { headers: { Authorization: `Bearer ${token}` } }, makeEnv());
    expect(eeRes.status).toBe(200);
    expect(await eeRes.json()).toEqual({
      teams: [{ id: 'dept_fe', name: 'Frontend', role: 'admin', parentTeamId: 'dept_rd', displayPath: 'R&D / Frontend' }],
    });

    // Backwards compatibility: existing plugin without new optional hooks works cleanly
    const legacyPlugin: EnterpriseServerPlugin = {
      name: 'legacy-enterprise-plugin',
      schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 1 },
      registerRoutes: () => {},
      async getUserEnterpriseInfo() {
        const summary: EnterpriseUserSummary = {
          enterpriseId: 'dept_root',
          enterpriseName: 'Engineering',
          slug: 'eng',
          role: 'member',
          managedDepartmentIds: ['dept_fe'],
        };
        return summary;
      },
    };
    __setLoadedEnterpriseServerPluginForTests(legacyPlugin);
    const legacyRes = await app.request('/api/team', { headers: { Authorization: `Bearer ${token}` } }, makeEnv());
    expect(legacyRes.status).toBe(200);
    expect(await legacyRes.json()).toEqual({
      teams: [{ id: 'dept_fe', name: 'Frontend', role: 'admin' }],
    });
    expect(await loadEnterpriseServerPlugin('')).toBeNull();
  });

  it('fences group-dependent standard FULL sockets fail-closed on pre-query failure or timeout while preserving owner, explicit share, and public paths (Round 3 P0 #1)', async () => {
    vi.useFakeTimers();
    const state = createRelationalTestState();
    const pendingEvents: Array<{ id: string; team_id: string | null; server_id: string | null; actor_id: string | null }> = [];
    const acknowledgements: string[] = [];
    const runtimeDb = {
      async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
        if (sql.includes('FROM machine_group_invalidations')) {
          return pendingEvents.filter((e) => !acknowledgements.includes(e.id)) as unknown as T[];
        }
        return state.db.query<T>(sql, params);
      },
      async queryOne<T>(sql: string, params: unknown[] = []): Promise<T | null> {
        return state.db.queryOne<T>(sql, params);
      },
      async execute(sql: string, params: unknown[] = []) {
        if (sql.includes('UPDATE machine_group_invalidations SET acknowledgements')) {
          acknowledgements.push(String(params[0] ?? ''));
          return { changes: 1, lastInsertRowid: 0 };
        }
        return { changes: 1, lastInsertRowid: 0 };
      },
    } as unknown as Database;

    __setLoadedEnterpriseServerPluginForTests(state.createPlugin());
    const errors: unknown[] = [];
    let failMode: 'none' | 'throw_ancestor' | 'hang' = 'none';
    const releaseHangs: Array<() => void> = [];
    const runtime = new MachineGroupInvalidationRuntime(
      runtimeDb,
      async (scope) => {
        if (failMode === 'hang') {
          return new Promise<void>((resolve) => { releaseHangs.push(resolve); });
        }
        await applyMachineGroupInvalidation(runtimeDb, scope);
      },
      failClosedMachineGroupConnections,
      undefined,
      (err) => errors.push(err),
    );
    await runtime.start();

    try {
      const makeWs = () => ({ readyState: 1, send: vi.fn(), close: vi.fn(), on: vi.fn() });
      const bridge = WsBridge.get('srv_rd_full');
      const wsGroupMember = makeWs();
      const wsOwner = makeWs();
      const wsExplicitShare = makeWs();
      // Group-authorized standard FULL connection vs owner vs explicit share
      bridge.handleBrowserConnection(wsGroupMember as never, 'alice', runtimeDb, false, false, 0, true);
      bridge.handleBrowserConnection(wsOwner as never, 'owner_rd', runtimeDb, false, false, 0, false);
      bridge.handleShareBrowserConnection(wsExplicitShare as never, 'carol', runtimeDb, {
        ticketId: 'tick-1',
        target: { kind: 'main', serverId: 'srv_rd_full', sessionName: 'deck_proj_a_brain' },
        snapshot: {
          effectiveRole: 'participant',
          grants: [],
          expiresAt: null,
        } as never,
      });
      expect(bridge.browserCount).toBe(3);

      // 1. Pre-query failure BEFORE revalidateStandardBrowserSockets (machine_groups lookup fails):
      //    no receipt written, runtime marks unavailable, group FULL socket evicted from broadcast set,
      //    while owner and explicit share stay connected and receive broadcasts.
      pendingEvents.push({ id: 'inv-1', team_id: 'dept_fe', server_id: null, actor_id: 'alice' });
      failMode = 'throw_ancestor';
      state.setOnQueryHook((sql) => {
        if (sql.includes('SELECT DISTINCT server_id FROM machine_groups')) {
          throw new Error('prequery_machine_groups_failed');
        }
      });
      runtime.wake();
      await vi.advanceTimersByTimeAsync(20);
      expect(errors.length).toBeGreaterThanOrEqual(1);
      expect(acknowledgements).toEqual([]);
      expect(machineGroupInvalidationReady(runtimeDb)).toBe(false);
      expect(wsGroupMember.close).toHaveBeenCalledWith(1008, 'machine_group_authority_unavailable');
      expect(wsOwner.close).not.toHaveBeenCalled();
      expect(wsExplicitShare.close).not.toHaveBeenCalled();
      expect(bridge.browserCount).toBe(2);

      wsGroupMember.send.mockClear();
      wsOwner.send.mockClear();
      wsExplicitShare.send.mockClear();
      (bridge as unknown as { broadcastToBrowsers(json: string): void }).broadcastToBrowsers(
        JSON.stringify({ type: 'session.event', session: 'deck_proj_a_brain' }),
      );
      expect(wsGroupMember.send).not.toHaveBeenCalled();
      expect(wsOwner.send).toHaveBeenCalledTimes(1);
      expect(wsExplicitShare.send).toHaveBeenCalledTimes(1);

      // New group-authorized FULL connection while invalidation runtime is unhealthy closes fail-closed immediately.
      const wsRejectedLate = makeWs();
      bridge.handleBrowserConnection(wsRejectedLate as never, 'alice', runtimeDb, false, false, 0, true);
      expect(wsRejectedLate.close).toHaveBeenCalledWith(1008, 'machine_group_authority_unavailable');
      expect(bridge.browserCount).toBe(2);

      // 2. Hung apply() hitting APPLY_TIMEOUT_MS triggers the same fail-closed fence and leaves no receipt.
      pendingEvents.length = 0;
      state.setOnQueryHook(null);
      failMode = 'none';
      const wsGroupMember2 = makeWs();
      // Temporarily allow healthy runtime tick to register socket2, then hang during next wake
      vi.spyOn(globalTaskHub, 'handleMachineGroupInvalidation').mockResolvedValue();
      await vi.advanceTimersByTimeAsync(MACHINE_GROUP_INVALIDATION.POLL_MS + 20);
      expect(machineGroupInvalidationReady(runtimeDb)).toBe(true);
      bridge.handleBrowserConnection(wsGroupMember2 as never, 'alice', runtimeDb, false, false, 0, true);
      expect(bridge.browserCount).toBe(3);

      pendingEvents.push({ id: 'inv-2', team_id: 'dept_fe', server_id: null, actor_id: 'alice' });
      failMode = 'hang';
      acknowledgements.length = 0;
      runtime.wake();
      await vi.advanceTimersByTimeAsync(MACHINE_GROUP_INVALIDATION.APPLY_TIMEOUT_MS + 50);
      expect(wsGroupMember2.close).toHaveBeenCalledWith(1008, 'machine_group_authority_unavailable');
      expect(acknowledgements).toEqual([]);
      expect(wsOwner.close).not.toHaveBeenCalled();
      expect(wsExplicitShare.close).not.toHaveBeenCalled();

      // 3. Public path preserved: when no hierarchical plugin is active, failClosedMachineGroupConnections leaves FULL sockets untouched.
      __setLoadedEnterpriseServerPluginForTests(null);
      const wsPublicGroup = makeWs();
      bridge.handleBrowserConnection(wsPublicGroup as never, 'bob', runtimeDb, false, false, 0, true);
      failClosedMachineGroupConnections();
      expect(wsPublicGroup.close).not.toHaveBeenCalled();
    } finally {
      failMode = 'none';
      for (const resolve of releaseHangs.splice(0)) resolve();
      const stopping = runtime.stop();
      await vi.advanceTimersByTimeAsync(MACHINE_GROUP_INVALIDATION.APPLY_TIMEOUT_MS + 10);
      await stopping;
    }
  });

  it('acquires epoch FOR SHARE and creator users FOR UPDATE locks inside pauseRevokedSharedCronJobs before re-checking auth (Round 3 P0 #2 lock order)', async () => {
    const state = createRelationalTestState();
    __setLoadedEnterpriseServerPluginForTests(state.createPlugin());
    state.teamMembers.splice(state.teamMembers.findIndex((tm) => tm.team_id === 'dept_fe' && tm.user_id === 'alice'), 1);

    // Inject sibling restoration AFTER cron_jobs/provenance FOR UPDATE and RIGHT ON users FOR UPDATE lock acquisition
    // (simulating PostgreSQL blocking at users FOR UPDATE behind an uncommitted INSERT INTO team_members FK FOR KEY SHARE).
    let injected = false;
    state.setOnQueryHook((sql, params) => {
      if (!injected && sql === 'SELECT id FROM users WHERE id = $1 FOR UPDATE' && params[0] === 'alice') {
        injected = true;
        state.teamMembers.push({ team_id: 'dept_be', user_id: 'alice', role: 'member' });
      }
    });

    await pauseRevokedSharedCronJobs(state.db, { teamId: 'dept_fe', userId: 'alice', now: 9500 });
    expect(injected).toBe(true);
    expect(state.recordedQueries.some((q) => q.sql.includes('machine_group_invalidation_epoch') && q.sql.includes('FOR SHARE'))).toBe(true);
    expect(state.cronJobs.get('cron_rd')?.status).toBe('active');
    expect(state.cronJobs.get('cron_fe')?.status).toBe('paused');
  });

  it('advances pod invalidation epoch synchronously on apply and fail-closed fence even when no WsBridge exists (Round 4 P0)', async () => {
    const state = createRelationalTestState();
    __setLoadedEnterpriseServerPluginForTests(state.createPlugin());
    WsBridge.disposeAll();
    expect(WsBridge.getAll().size).toBe(0);

    const e0 = getMachineGroupInvalidationPodEpoch();
    const applyPromise = applyMachineGroupInvalidation(state.db, { teamId: 'dept_fe', actorId: 'alice' });
    // Incremented synchronously before the first await!
    expect(getMachineGroupInvalidationPodEpoch()).toBeGreaterThan(e0);
    await applyPromise;

    const e1 = getMachineGroupInvalidationPodEpoch();
    failClosedMachineGroupConnections();
    expect(getMachineGroupInvalidationPodEpoch()).toBeGreaterThan(e1);
  });
});
