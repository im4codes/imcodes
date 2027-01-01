import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/index.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { sha256Hex } from '../src/security/crypto.js';
import { WsBridge } from '../src/ws/bridge.js';
import { daemonPodRebalancer } from '../src/ws/daemon-pod-rebalance.js';
import {
  cancelCollabDeliveryRetriesForTests,
  deliverPendingCollabMessageOnPod,
  drainPendingCollabMessagesForServer,
  ensureCollabRuntimeHooksRegistered,
  handleCollabRpcOnPod,
  setCollabDeliveryRetryDelaysForTests,
  setCollabHistoryTimeoutForTests,
  setCollabTaskDetailTimeoutForTests,
  withCollabPodRuntimeForTests,
} from '../src/routes/collab.js';
import { DaemonPodRebalancer } from '../src/ws/daemon-pod-rebalance.js';
import { collabHistoryRegistryStats } from '../src/ws/collab-history-registry.js';
import { activeUserAnswer } from './helpers/user-status.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import {
  COLLAB_ERRORS,
  COLLAB_LIMITS,
  COLLAB_PARTICIPANT_INBOUND_CAPABILITY_V1,
  COLLAB_RPC_NOTIFY_CHANNEL,
  COLLAB_WS_MSG,
} from '../../shared/cross-server-collab.js';
import { TASK_PAIR_BRIEF_ERROR, TASK_PAIR_BRIEF_MSG } from '../../shared/task-pair-brief.js';
import {
  AUTHORITY_DENIAL_HEADER,
  SHARED_HOST_DAEMON_AUTHORITY_REQUIRED_REASON,
  SHARED_MACHINE_AUTHORITY_FIELD,
  SHARED_MACHINE_AUTHORITY_HEADER,
  TURN_AUTHORITY_INVALIDATED_REASON,
  TURN_AUTHORITY_REVOKE_CAPABILITY_V1,
} from '../../shared/shared-machine-authority.js';
import {
  clearTurnAuthorityGrantsForTests,
  createTurnAuthorityGrantStoreForTests,
  issueOwnerMachineAuthorityForSession,
  issueSharedMachineAuthorityForSession,
  resolveSharedMachineAuthority,
  revokeTurnAuthorityGrantByToken,
  withTurnAuthorityGrantStoreForTests,
} from '../src/share/shared-machine-authority.js';

interface ServerRow {
  id: string;
  node_id: string | null;
  user_id: string;
  team_id: string | null;
  name: string;
  token_hash: string;
  node_role: string | null;
  revoked_at: number | null;
  cli_control_enabled?: boolean;
  status: string;
  last_heartbeat_at: number | null;
  created_at: number;
}

interface SessionRow {
  server_id: string;
  name: string;
  project_name: string;
  project_dir: string;
  label: string | null;
  role: string;
  agent_type: string;
  state: string;
  quota_label?: string | null;
  quota_usage_label?: string | null;
  quota_meta?: unknown;
  quota_updated_at?: number | null;
  quota_switch_version?: number | null;
  updated_at?: number | null;
  created_at: number;
}

interface SubSessionRow {
  server_id: string;
  id: string;
  parent_session: string | null;
  type?: string;
  closed_at?: number | null;
  quota_label?: string | null;
  quota_usage_label?: string | null;
  quota_meta?: unknown;
  quota_updated_at?: number | null;
  quota_switch_version?: number | null;
  updated_at?: number | null;
  execution_clone_metadata?: unknown;
}

interface TaskRow {
  server_id: string;
  task_id: string;
  project_name: string;
  brain_session: string;
  brain_label: string;
  title: string;
  status: string;
  round: number;
  checklist_total: number;
  checklist_implemented: number;
  checklist_audited: number;
  checklist_items_json?: string | null;
  rework_count?: number | null;
  audit_history_json?: string | null;
  flags_json?: string | null;
  executor_label?: string | null;
  auditor_label?: string | null;
  executor_model?: string | null;
  auditor_model?: string | null;
  auditor?: string | null;
  live_summary: string | null;
  last_audit_json?: string | null;
  scheduling_json?: string | null;
  started_at?: number | null;
  ended_at?: number | null;
  created_at?: number | null;
  is_terminal: boolean;
  needs_attention: boolean;
  updated_at: number;
}

interface CollabRow {
  id: string;
  user_id: string;
  from_server_id: string;
  from_server_name: string;
  from_session: string;
  from_project: string;
  to_server_id: string;
  to_session: string;
  to_project: string;
  correlation_id: string;
  reply_to_message_id: string | null;
  reply_to_session: string | null;
  idempotency_key: string | null;
  body: string;
  status: string;
  created_at: number;
  delivered_at: number | null;
  expires_at: number;
}

function makeCollabTestEnv() {
  const servers = new Map<string, ServerRow>();
  const sessions: SessionRow[] = [];
  const subSessions: SubSessionRow[] = [];
  const tasks: TaskRow[] = [];
  const messages = new Map<string, CollabRow>();
  const serverShares: Array<{
    id?: string;
    server_id: string;
    target_user_id?: string;
    role?: 'viewer' | 'participant';
    created_at?: number;
    expires_at: number | null;
    revoked_at?: number | null;
  }> = [];
  const sessionShares: Array<{
    id?: string;
    server_id: string;
    session_name?: string;
    target_user_id?: string;
    role?: 'viewer' | 'participant';
    created_at?: number;
    expires_at: number | null;
    revoked_at?: number | null;
  }> = [];
  const subSessionShares: Array<{
    id?: string;
    server_id: string;
    sub_session_id?: string;
    target_user_id?: string;
    role?: 'viewer' | 'participant';
    created_at?: number;
    expires_at: number | null;
    revoked_at?: number | null;
  }> = [];
  const machineGroupTeams: Array<{
    server_id: string;
    team_id?: string;
    user_id: string;
    owner_user_id: string;
    role?: 'owner' | 'admin' | 'member';
  }> = [];
  const users = new Map<string, { id: string; status: string; display_name?: string | null; username?: string | null }>();
  const notifyQueries: Array<{ channel: string; payload: string }> = [];
  const quotaDbWrites: Array<{ table: 'sessions' | 'sub_sessions'; serverId: string; keys: string[] }> = [];
  const getUserStatus = (id: string): string => users.get(id)?.status ?? 'active';
  const isShareRowActive = (r: { expires_at: number | null; revoked_at?: number | null }, now: number): boolean => (
    r.revoked_at == null && (r.expires_at === null || r.expires_at > now)
  );
  const toDbShareRow = (
    kind: 'server' | 'main' | 'subsession',
    idx: number,
    r: {
      id?: string;
      server_id: string;
      session_name?: string;
      sub_session_id?: string;
      target_user_id?: string;
      role?: 'viewer' | 'participant';
      created_at?: number;
      expires_at: number | null;
      revoked_at?: number | null;
    },
  ) => ({
    target_kind: kind,
    id: r.id ?? `${kind}-shr-${idx}`,
    server_id: r.server_id,
    session_name: kind === 'main' ? (r.session_name ?? 'deck_codedeck_brain') : null,
    sub_session_id: kind === 'subsession' ? (r.sub_session_id ?? 'sub1') : null,
    target_user_id: r.target_user_id ?? 'user-2',
    role: r.role ?? 'participant',
    created_by: 'user-1',
    created_at: r.created_at ?? idx + 1,
    updated_at: r.created_at ?? idx + 1,
    expires_at: r.expires_at,
    revoked_at: r.revoked_at ?? null,
  });

  // Check real PostgreSQL schema invariants against mock queries:
  const assertValidPgQuery = (sql: string) => {
    if (/\bFROM sub_sessions\b/i.test(sql) && /\bss\.name\b|\bsub_sessions\.name\b|(?:SELECT|WHERE|AND)\s+name\b/i.test(sql)) {
      throw new Error('PG 42703: column "name" of relation "sub_sessions" does not exist');
    }
    if (/SELECT\s+DISTINCT\b/i.test(sql) && /\bORDER\s+BY\s+s\.created_at\b/i.test(sql)) {
      throw new Error('PG 42P10: for SELECT DISTINCT, ORDER BY expressions must appear in select list');
    }
  };

  const rpcRows = new Map<string, {
    id: string;
    target_server_id: string;
    kind: string;
    request_json: string;
    status: string;
    response_json: string | null;
    created_at: number;
    completed_at: number | null;
    expires_at: number;
  }>();

  const db: Database = {
    query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
      assertValidPgQuery(sql);
      if (sql.includes('FROM server_shares ss') && sql.includes('AS shared')) {
        const [serverId, userId, now] = params as [string, string, number];
        const s = servers.get(serverId);
        const shared = Boolean(
          s && s.user_id !== userId
          && serverShares.some((r) => r.server_id === serverId && (r.target_user_id ?? 'user-2') === userId && isShareRowActive(r, now)),
        );
        return [{ shared }] as T[];
      }
      if (sql.includes('AS shared') && sql.includes('server_shares')) {
        const [serverId, now] = params as [string, number];
        const shared = (
          serverShares.some((r) => r.server_id === serverId && isShareRowActive(r, now))
          || sessionShares.some((r) => r.server_id === serverId && isShareRowActive(r, now))
          || subSessionShares.some((r) => r.server_id === serverId && isShareRowActive(r, now))
          || machineGroupTeams.some((r) => r.server_id === serverId && r.user_id !== r.owner_user_id)
        );
        return [{ shared }] as T[];
      }
      if (sql.includes('UNION ALL') && sql.includes('server_shares') && sql.includes('target_user_id = $2')) {
        const [now, userId] = params as [number, string];
        const out = [
          ...serverShares.map((r, i) => toDbShareRow('server', i, r)),
          ...sessionShares.map((r, i) => toDbShareRow('main', i, r)),
          ...subSessionShares.map((r, i) => toDbShareRow('subsession', i, r)),
        ].filter((r) => r.target_user_id === userId && isShareRowActive(r, now));
        return out.sort((a, b) => a.created_at - b.created_at) as T[];
      }
      if (sql.includes('FROM server_shares') && sql.includes('target_user_id = $2')) {
        const [now, userId, serverId] = params as [number, string, string];
        return serverShares
          .map((r, i) => toDbShareRow('server', i, r))
          .filter((r) => r.server_id === serverId && r.target_user_id === userId && isShareRowActive(r, now)) as T[];
      }
      if (sql.includes('FROM session_shares') && sql.includes("role = 'viewer'")) {
        const [serverId, userId, now] = params as [string, string, number];
        return sessionShares
          .map((r, i) => toDbShareRow('main', i, r))
          .filter((r) => r.server_id === serverId && r.target_user_id === userId && r.role === 'viewer' && isShareRowActive(r, now))
          .map((r) => ({ session_name: r.session_name })) as T[];
      }
      if (sql.includes('FROM session_shares') && sql.includes('target_user_id = $2')) {
        const [now, userId, serverId, sessionName] = params as [number, string, string, string];
        return sessionShares
          .map((r, i) => toDbShareRow('main', i, r))
          .filter((r) => r.server_id === serverId && r.session_name === sessionName && r.target_user_id === userId && isShareRowActive(r, now)) as T[];
      }
      if (sql.includes('FROM sub_session_shares') && sql.includes('target_user_id = $2')) {
        const [now, userId, serverId, subSessionId] = params as [number, string, string, string];
        return subSessionShares
          .map((r, i) => toDbShareRow('subsession', i, r))
          .filter((r) => r.server_id === serverId && r.sub_session_id === subSessionId && r.target_user_id === userId && isShareRowActive(r, now)) as T[];
      }
      if (sql.includes('FROM team_members tm')) {
        const [userId] = params as [string];
        const seen = new Set<string>();
        const rows: Array<{ team_id: string; role: string; name: string }> = [];
        for (const entry of machineGroupTeams) {
          if (entry.user_id !== userId) continue;
          const tid = entry.team_id ?? `team-${entry.server_id}`;
          if (seen.has(tid)) continue;
          seen.add(tid);
          rows.push({ team_id: tid, role: entry.role ?? 'member', name: tid });
        }
        return rows as T[];
      }
      if (sql.includes('machine_groups mg') && sql.includes('mg.team_id = ANY')) {
        const [teamIdsRaw, excludedRole] = params as [string[], string | undefined];
        const teamIds = new Set(teamIdsRaw ?? []);
        const matchedIds = new Set(
          machineGroupTeams
            .filter((entry) => teamIds.has(entry.team_id ?? `team-${entry.server_id}`))
            .map((entry) => entry.server_id),
        );
        return [...servers.values()]
          .filter((s) => matchedIds.has(s.id) && s.revoked_at == null && (!excludedRole || s.node_role !== excludedRole))
          .sort((a, b) => a.created_at - b.created_at) as T[];
      }
      if (sql.includes('FROM servers') && sql.includes('WHERE id = ANY($1::text[])')) {
        const [idsRaw, excludedRole] = params as [string[], string];
        const ids = new Set(idsRaw ?? []);
        return [...servers.values()]
          .filter((s) => ids.has(s.id) && s.revoked_at == null && s.node_role !== excludedRole)
          .sort((a, b) => a.created_at - b.created_at) as T[];
      }
      if (sql.includes('FROM servers') && sql.includes('ORDER BY created_at ASC')) {
        const [userId, excludedRole] = params as [string, string];
        return [...servers.values()]
          .filter((s) => s.user_id === userId && s.revoked_at == null && s.node_role !== excludedRole)
          .sort((a, b) => a.created_at - b.created_at) as T[];
      }
      if (sql.includes('FROM servers') && sql.includes('WHERE user_id = $1')) {
        const [userId] = params as [string];
        return [...servers.values()]
          .filter((s) => s.user_id === userId && s.revoked_at == null) as T[];
      }
      if (sql.includes('FROM sessions') && sql.includes('WHERE server_id = ANY($1::text[])')) {
        const ids = new Set((params[0] as string[]) ?? []);
        return sessions.filter((s) => ids.has(s.server_id)) as T[];
      }
      if (sql.startsWith('SELECT name AS entity_key, quota_meta, quota_usage_label, quota_updated_at FROM sessions WHERE server_id = $1 AND name IN (')) {
        const serverId = String(params[0]);
        const keys = new Set(params.slice(1).map(String));
        return sessions
          .filter((s) => s.server_id === serverId && keys.has(s.name))
          .map((s) => ({ entity_key: s.name, quota_meta: s.quota_meta ?? null, quota_usage_label: s.quota_usage_label ?? null, quota_updated_at: s.quota_updated_at ?? null })) as T[];
      }
      if (sql.startsWith('SELECT id AS entity_key, quota_meta, quota_usage_label, quota_updated_at FROM sub_sessions WHERE server_id = $1 AND id IN (')) {
        const serverId = String(params[0]);
        const keys = new Set(params.slice(1).map(String));
        return subSessions
          .filter((s) => s.server_id === serverId && keys.has(s.id))
          .map((s) => ({ entity_key: s.id, quota_meta: s.quota_meta ?? null, quota_usage_label: s.quota_usage_label ?? null, quota_updated_at: s.quota_updated_at ?? null })) as T[];
      }
      if (sql.includes('FROM sessions') && sql.includes('WHERE server_id = $1')) {
        const [serverId] = params as [string];
        return sessions
          .filter((s) => s.server_id === serverId)
          .sort((a, b) => a.created_at - b.created_at) as T[];
      }
      if (sql.includes('FROM sub_sessions') && sql.includes('WHERE server_id = $1') && sql.includes('closed_at IS NULL')) {
        const [serverId] = params as [string];
        return subSessions
          .filter((s) => s.server_id === serverId && s.closed_at == null && typeof s.type === 'string' && s.type.length > 0) as T[];
      }
      if (sql.startsWith('UPDATE sessions AS t') && sql.includes('SET quota_usage_label = v.quota_usage_label')) {
        const serverId = String(params[0]);
        for (let i = 1; i < params.length; i += 3) {
          const key = String(params[i]);
          const qUsage = params[i + 1] as string | null;
          const expectedAgentType = params[i + 2] as string | null;
          const row = sessions.find((s) => s.server_id === serverId && s.name === key);
          if (row && (expectedAgentType == null || row.agent_type === expectedAgentType) && (row.quota_usage_label ?? null) !== qUsage) {
            row.quota_usage_label = qUsage;
          }
        }
        return [] as T[];
      }
      if (sql.startsWith('UPDATE sub_sessions AS t') && sql.includes('SET quota_usage_label = v.quota_usage_label')) {
        const serverId = String(params[0]);
        for (let i = 1; i < params.length; i += 3) {
          const key = String(params[i]);
          const qUsage = params[i + 1] as string | null;
          const expectedAgentType = params[i + 2] as string | null;
          const row = subSessions.find((s) => s.server_id === serverId && s.id === key);
          if (row && (expectedAgentType == null || row.type === expectedAgentType) && (row.quota_usage_label ?? null) !== qUsage) {
            row.quota_usage_label = qUsage;
          }
        }
        return [] as T[];
      }
      if (sql.startsWith('UPDATE sessions AS t') && sql.includes('RETURNING t.name AS entity_key')) {
        const serverId = String(params[0]);
        const updatedKeys: Array<{ entity_key: string; quota_updated_at: number }> = [];
        for (let i = 1; i < params.length; i += 9) {
          const key = String(params[i]);
          const qLabel = params[i + 1] as string | null;
          const qUsage = params[i + 2] as string | null;
          const qMeta = params[i + 3] == null ? null : JSON.parse(String(params[i + 3]));
          const qUpdatedAt = Number(params[i + 4]);
          const expectedAgentType = params[i + 5] as string | null;
          const expectedSwitchVersion = params[i + 6] == null ? null : Number(params[i + 6]);
          const checkExistingTs = Boolean(params[i + 7]);
          const expectedExistingUpdatedAt = params[i + 8] == null ? null : Number(params[i + 8]);
          const row = sessions.find((s) => s.server_id === serverId && s.name === key);
          const casOk = !checkExistingTs || ((row?.quota_updated_at ?? null) === expectedExistingUpdatedAt);
          const tieByExpectedVersion =
            expectedSwitchVersion != null
            && row?.quota_switch_version != null
            && row.quota_updated_at === expectedSwitchVersion
            && row.quota_switch_version === expectedSwitchVersion;
          const tieBySwitchEpoch =
            expectedAgentType != null
            && row?.quota_switch_version != null
            && row.quota_updated_at === qUpdatedAt
            && row.quota_switch_version === qUpdatedAt;
          if (
            row
            && casOk
            && (
              row.quota_updated_at == null
              || row.quota_updated_at < qUpdatedAt
              || (
                row.quota_label == null
                && row.quota_usage_label == null
                && row.quota_meta == null
                && (tieByExpectedVersion || tieBySwitchEpoch)
              )
            )
            && (expectedAgentType == null || row.agent_type === expectedAgentType)
          ) {
            row.quota_label = qLabel;
            row.quota_usage_label = qUsage;
            row.quota_meta = qMeta;
            row.quota_updated_at = Math.max(
              qUpdatedAt,
              expectedSwitchVersion != null ? expectedSwitchVersion + 1 : 0,
              tieBySwitchEpoch ? (row.quota_updated_at ?? 0) + 1 : 0,
            );
            row.quota_switch_version = null;
            updatedKeys.push({ entity_key: key, quota_updated_at: row.quota_updated_at });
          }
        }
        quotaDbWrites.push({ table: 'sessions', serverId, keys: updatedKeys.map((r) => r.entity_key) });
        return updatedKeys as T[];
      }
      if (sql.startsWith('UPDATE sub_sessions AS t') && sql.includes('RETURNING t.id AS entity_key')) {
        const serverId = String(params[0]);
        const updatedKeys: Array<{ entity_key: string; quota_updated_at: number }> = [];
        for (let i = 1; i < params.length; i += 9) {
          const key = String(params[i]);
          const qLabel = params[i + 1] as string | null;
          const qUsage = params[i + 2] as string | null;
          const qMeta = params[i + 3] == null ? null : JSON.parse(String(params[i + 3]));
          const qUpdatedAt = Number(params[i + 4]);
          const expectedAgentType = params[i + 5] as string | null;
          const expectedSwitchVersion = params[i + 6] == null ? null : Number(params[i + 6]);
          const checkExistingTs = Boolean(params[i + 7]);
          const expectedExistingUpdatedAt = params[i + 8] == null ? null : Number(params[i + 8]);
          const row = subSessions.find((s) => s.server_id === serverId && s.id === key);
          const casOk = !checkExistingTs || ((row?.quota_updated_at ?? null) === expectedExistingUpdatedAt);
          const tieByExpectedVersion =
            expectedSwitchVersion != null
            && row?.quota_switch_version != null
            && row.quota_updated_at === expectedSwitchVersion
            && row.quota_switch_version === expectedSwitchVersion;
          const tieBySwitchEpoch =
            expectedAgentType != null
            && row?.quota_switch_version != null
            && row.quota_updated_at === qUpdatedAt
            && row.quota_switch_version === qUpdatedAt;
          if (
            row
            && casOk
            && (
              row.quota_updated_at == null
              || row.quota_updated_at < qUpdatedAt
              || (
                row.quota_label == null
                && row.quota_usage_label == null
                && row.quota_meta == null
                && (tieByExpectedVersion || tieBySwitchEpoch)
              )
            )
            && (expectedAgentType == null || row.type === expectedAgentType)
          ) {
            row.quota_label = qLabel;
            row.quota_usage_label = qUsage;
            row.quota_meta = qMeta;
            row.quota_updated_at = Math.max(
              qUpdatedAt,
              expectedSwitchVersion != null ? expectedSwitchVersion + 1 : 0,
              tieBySwitchEpoch ? (row.quota_updated_at ?? 0) + 1 : 0,
            );
            row.quota_switch_version = null;
            updatedKeys.push({ entity_key: key, quota_updated_at: row.quota_updated_at });
          }
        }
        quotaDbWrites.push({ table: 'sub_sessions', serverId, keys: updatedKeys.map((r) => r.entity_key) });
        return updatedKeys as T[];
      }
      if (sql.includes('FROM global_task_pair_summaries')) {
        const ids = Array.isArray(params[0])
          ? new Set(params[0] as string[])
          : new Set([String(params[0] ?? '')]);
        const taskIdFilter = sql.includes('AND task_id = $2') ? String(params[1] ?? '') : null;
        const openOnly = sql.includes('is_terminal = FALSE');
        return tasks
          .filter((t) => ids.has(t.server_id) && (!taskIdFilter || t.task_id === taskIdFilter) && (!openOnly || !t.is_terminal))
          .sort((a, b) => b.updated_at - a.updated_at) as T[];
      }
      if (sql.includes('FROM cross_server_collab_messages') && sql.includes('WHERE to_server_id = $1')) {
        const [toServerId, status, now, limit, cursorCreatedAt, cursorId] = params as [
          string, string, number, number, number?, string?,
        ];
        return [...messages.values()]
          .filter((m) => {
            if (m.to_server_id !== toServerId || m.status !== status || m.expires_at <= now) return false;
            if (cursorCreatedAt !== undefined && cursorId !== undefined) {
              return m.created_at > cursorCreatedAt || (m.created_at === cursorCreatedAt && m.id > cursorId);
            }
            return true;
          })
          .sort((a, b) => (a.created_at - b.created_at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .slice(0, limit) as T[];
      }
      if (sql.includes('pg_notify')) {
        notifyQueries.push({ channel: String(params[0]), payload: String(params[1]) });
        return [] as T[];
      }
      return [] as T[];
    },
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      assertValidPgQuery(sql);
      if (sql.includes('FROM sub_sessions ss') && sql.includes('LEFT JOIN sessions s')) {
        const [srvId, subId] = params as [string, string];
        const sub = subSessions.find((row) => row.server_id === srvId && row.id === subId && row.closed_at == null);
        if (!sub) return null;
        const parentSess = sub.parent_session
          ? sessions.find((s) => s.server_id === srvId && s.name === sub.parent_session)
          : undefined;
        return {
          project_name: parentSess?.project_name ?? null,
          parent_session: sub.parent_session,
        } as T;
      }
      if (/select status, sessions_valid_after(?:,\s*password_must_change)? from users where id = \$1/i.test(sql.replace(/\s+/g, ' '))) {
        const [uid] = params as [string];
        return { status: getUserStatus(uid), sessions_valid_after: 0, password_must_change: false } as unknown as T;
      }
      if (sql.includes('SELECT display_name, username FROM users WHERE id = $1')) {
        const [uid] = params as [string];
        const u = users.get(uid);
        return { display_name: u?.display_name ?? null, username: u?.username ?? uid } as unknown as T;
      }
      if (sql.includes('SELECT EXISTS (SELECT 1 FROM servers WHERE id = $1) AS exists')) {
        const [id] = params as [string];
        return { exists: servers.has(id) } as unknown as T;
      }
      if (sql.includes('SELECT EXISTS (SELECT 1 FROM sessions WHERE server_id = $1 AND name = $2) AS exists')) {
        const [sid, name] = params as [string, string];
        return { exists: sessions.some((s) => s.server_id === sid && s.name === name) } as unknown as T;
      }
      if (sql.includes('SELECT EXISTS (SELECT 1 FROM sub_sessions WHERE server_id = $1 AND id = $2 AND closed_at IS NULL) AS exists')) {
        const [sid, subId] = params as [string, string];
        return { exists: subSessions.some((s) => s.server_id === sid && s.id === subId && s.closed_at == null) } as unknown as T;
      }
      if (sql.includes('SELECT project_name FROM sessions WHERE server_id = $1 AND name = $2 LIMIT 1')) {
        const [sid, name] = params as [string, string];
        const s = sessions.find((row) => row.server_id === sid && row.name === name);
        return (s ? { project_name: s.project_name } : null) as T | null;
      }
      const active = activeUserAnswer(sql);
      if (active) return active as unknown as T;

      if (sql.includes('FROM servers WHERE id = $1 AND token_hash = $2')) {
        const [id, tokenHash] = params as [string, string];
        const s = servers.get(id);
        if (!s || s.token_hash !== tokenHash) return null;
        return {
          owner_status: getUserStatus(s.user_id),
          id: s.id,
          token_hash: s.token_hash,
          user_id: s.user_id,
          team_id: s.team_id,
          node_role: s.node_role ?? NODE_ROLE.FULL,
          revoked_at: s.revoked_at,
        } as T;
      }
      if (sql.includes('FROM servers WHERE token_hash = $1')) {
        const [tokenHash] = params as [string];
        const s = [...servers.values()].find((candidate) => candidate.token_hash === tokenHash);
        if (!s) return null;
        return {
          owner_status: getUserStatus(s.user_id),
          id: s.id,
          token_hash: s.token_hash,
          user_id: s.user_id,
          team_id: s.team_id,
          node_role: s.node_role ?? NODE_ROLE.FULL,
          revoked_at: s.revoked_at,
        } as T;
      }
      if (sql.includes('FROM servers s') && sql.includes('LEFT JOIN users u ON u.id = $2')) {
        const [id, actorId] = params as [string, string];
        const s = servers.get(id);
        return (s ? { user_id: s.user_id, user_status: getUserStatus(actorId) } : null) as T | null;
      }
      if (sql.includes('FROM servers s') && sql.includes('JOIN users u ON u.id = s.user_id')) {
        const [id] = params as [string];
        const s = servers.get(id);
        return (s ? { ...s, cli_control_enabled: s.cli_control_enabled === true, owner_status: getUserStatus(s.user_id), node_role: s.node_role ?? NODE_ROLE.FULL } : null) as T | null;
      }
      if (sql.includes('AS owner_status') && sql.includes('AS actor_status') && sql.includes('FROM servers WHERE id = $1')) {
        const [id, actorId] = params as [string, string];
        const s = servers.get(id);
        return (s ? { user_id: s.user_id, owner_status: getUserStatus(s.user_id), actor_status: getUserStatus(actorId) } : null) as T | null;
      }
      if (sql.includes('FROM servers') && sql.includes('WHERE id = $1')) {
        const [id] = params as [string];
        const s = servers.get(id);
        return (s ? { ...s, owner_status: getUserStatus(s.user_id), node_role: s.node_role ?? NODE_ROLE.FULL } : null) as T | null;
      }
      if (sql.includes('FROM server_shares')) {
        const [serverId, now] = params as [string, number];
        const hit = serverShares.some((r) => r.server_id === serverId && isShareRowActive(r, now));
        return (hit ? { '?column?': 1 } : null) as T | null;
      }
      if (sql.includes('FROM session_shares') && sql.includes("role = 'viewer'")) {
        const [serverId, userId, sessionName, now] = params as [string, string, string, number];
        const hit = sessionShares
          .map((r, i) => toDbShareRow('main', i, r))
          .some((r) => r.server_id === serverId && r.target_user_id === userId && r.session_name === sessionName && r.role === 'viewer' && isShareRowActive(r, now));
        return { exists: hit } as T;
      }
      if (sql.includes('FROM session_shares')) {
        const [serverId, now] = params as [string, number];
        const hit = sessionShares.some((r) => r.server_id === serverId && isShareRowActive(r, now));
        return (hit ? { '?column?': 1 } : null) as T | null;
      }
      if (sql.includes('FROM sub_session_shares')) {
        const [serverId, now] = params as [string, number];
        const hit = subSessionShares.some((r) => r.server_id === serverId && isShareRowActive(r, now));
        return (hit ? { '?column?': 1 } : null) as T | null;
      }
      if (sql.includes('FROM machine_groups mg') && sql.includes('JOIN team_members tm')) {
        const [serverId, userId] = params as [string, string];
        const hits = machineGroupTeams.filter((r) => r.server_id === serverId && r.user_id === userId);
        if (hits.length === 0) return null;
        const best = hits.some((h) => h.role === 'owner') ? 'owner' : hits.some((h) => h.role === 'admin') ? 'admin' : 'member';
        return { role: best } as T;
      }
      if (sql.includes('FROM machine_groups')) {
        const [serverId] = params as [string];
        const hit = machineGroupTeams.some((r) => r.server_id === serverId && r.user_id !== r.owner_user_id);
        return (hit ? { '?column?': 1 } : null) as T | null;
      }
      if (sql.includes('INSERT INTO sub_sessions') && sql.includes('RETURNING')) {
        const subId = String(params[0]);
        const srvId = String(params[1]);
        const subType = String(params[2]);
        let row = subSessions.find((s) => s.server_id === srvId && s.id === subId);
        if (!row) {
          row = {
            id: subId,
            server_id: srvId,
            type: subType,
            parent_session: (params[8] as string | null) ?? null,
            closed_at: null,
            updated_at: Number(params[14] ?? Date.now()),
            execution_clone_metadata: params[20] == null ? null : JSON.parse(String(params[20])),
          };
          subSessions.push(row);
        } else {
          const nextUpdatedAt = Math.max(row.updated_at + 1, Number(params[14] ?? Date.now()));
          row.updated_at = nextUpdatedAt;
          if (row.type !== subType || row.closed_at != null) {
            row.quota_label = null;
            row.quota_usage_label = null;
            row.quota_meta = null;
            const nextQuotaUpdatedAt = Math.max(row.quota_updated_at ?? 0, nextUpdatedAt);
            row.quota_updated_at = nextQuotaUpdatedAt;
            row.quota_switch_version = nextQuotaUpdatedAt;
          }
          row.type = subType;
          row.closed_at = null;
        }
        return {
          ...row,
          transport_config: JSON.parse(String(params[19] ?? '{}')),
        } as T;
      }
      if (sql.includes('INSERT INTO cross_server_collab_messages')) {
        const [
          id, user_id, from_server_id, from_server_name, from_session, from_project,
          to_server_id, to_session, to_project, correlation_id, reply_to_message_id,
          reply_to_session, idempotency_key, body, status, created_at, expires_at,
        ] = params as [
          string, string, string, string, string, string,
          string, string, string, string, string | null,
          string | null, string | null, string, string, number, number,
        ];
        if (idempotency_key !== null) {
          for (const existing of messages.values()) {
            if (
              existing.from_server_id === from_server_id
              && existing.user_id === user_id
              && existing.idempotency_key === idempotency_key
            ) {
              return null;
            }
          }
        }
        const row: CollabRow = {
          id,
          user_id,
          from_server_id,
          from_server_name,
          from_session,
          from_project,
          to_server_id,
          to_session,
          to_project,
          correlation_id,
          reply_to_message_id,
          reply_to_session,
          idempotency_key,
          body,
          status,
          created_at,
          delivered_at: null,
          expires_at,
        };
        messages.set(id, row);
        return row as T;
      }
      if (sql.includes('FROM cross_server_collab_messages') && sql.includes('idempotency_key = $3')) {
        const [fromServerId, userId, key] = params as [string, string, string];
        for (const row of messages.values()) {
          if (row.from_server_id === fromServerId && row.user_id === userId && row.idempotency_key === key) {
            return row as T;
          }
        }
        return null;
      }
      if (sql.includes('FROM cross_server_collab_messages') && sql.includes('idempotency_key = $2')) {
        const [fromServerId, key] = params as [string, string];
        for (const row of messages.values()) {
          if (row.from_server_id === fromServerId && row.idempotency_key === key) {
            return row as T;
          }
        }
        return null;
      }
      if (sql.includes('FROM cross_server_collab_messages') && sql.includes('WHERE id = $1')) {
        const [id, toServerId, status, now] = params as [string, string, string?, number?];
        const row = messages.get(id);
        if (!row || row.to_server_id !== toServerId) return null;
        if (status !== undefined && row.status !== status) return null;
        if (now !== undefined && row.expires_at <= now) return null;
        return row as T;
      }
      if (sql.includes('UPDATE cross_server_collab_rpc') && sql.includes('RETURNING')) {
        const [id, targetServerId, now] = params as [string, string, number];
        const row = rpcRows.get(id);
        if (!row || row.target_server_id !== targetServerId || row.status !== 'pending' || row.expires_at <= now) {
          return null;
        }
        row.status = 'claimed';
        return { ...row } as T;
      }
      if (sql.includes('DELETE FROM cross_server_collab_rpc WHERE id = $1 RETURNING status, response_json')) {
        const [id] = params as [string];
        const row = rpcRows.get(id);
        if (!row) return null;
        rpcRows.delete(id);
        return { status: row.status, response_json: row.response_json } as T;
      }
      if (sql.includes('UPDATE cross_server_collab_messages')) {
        const [status, deliveredAt, id, toServerId] = params as [string, number, string, string];
        const row = messages.get(id);
        if (!row || row.to_server_id !== toServerId) return null;
        row.status = status;
        row.delivered_at = row.delivered_at ?? deliveredAt;
        return { id: row.id, status: row.status } as T;
      }
      return null;
    },
    execute: async (sql: string, params: unknown[] = []) => {
      assertValidPgQuery(sql);
      if (sql.includes('INSERT INTO cross_server_collab_rpc')) {
        const [id, targetServerId, kind, requestJson, createdAt, expiresAt] = params as [
          string, string, string, string, number, number,
        ];
        rpcRows.set(id, {
          id,
          target_server_id: targetServerId,
          kind,
          request_json: requestJson,
          status: 'pending',
          response_json: null,
          created_at: createdAt,
          completed_at: null,
          expires_at: expiresAt,
        });
        return { changes: 1 };
      }
      if (sql.includes('UPDATE cross_server_collab_rpc') && sql.includes("status = 'completed'")) {
        const [id, responseJson, completedAt] = params as [string, string, number];
        const row = rpcRows.get(id);
        if (!row) return { changes: 0 };
        row.status = 'completed';
        row.response_json = responseJson;
        row.completed_at = completedAt;
        return { changes: 1 };
      }
      if (sql.includes('DELETE FROM cross_server_collab_rpc WHERE id = $1')) {
        const [id] = params as [string];
        return { changes: rpcRows.delete(id) ? 1 : 0 };
      }
      if (sql.includes('DELETE FROM cross_server_collab_rpc WHERE expires_at < $1')) {
        const [now] = params as [number];
        let changes = 0;
        for (const [id, row] of rpcRows.entries()) {
          if (row.expires_at < now) {
            rpcRows.delete(id);
            changes += 1;
          }
        }
        return { changes };
      }
      return { changes: 1 };
    },
    exec: async () => {},
    close: async () => {},
  };

  const env = {
    DB: db,
    JWT_SIGNING_KEY: 'test-jwt-signing-key-padding-32chars',
    BOT_ENCRYPTION_KEY: 'a'.repeat(32),
    TRUSTED_PROXIES: '',
    SERVER_URL: 'http://localhost',
  } as unknown as Env;

  return {
    db,
    env,
    servers,
    sessions,
    subSessions,
    tasks,
    messages,
    serverShares,
    sessionShares,
    subSessionShares,
    machineGroupTeams,
    users,
    notifyQueries,
    quotaDbWrites,
  };
}

function daemonHeaders(serverId: string, token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    [SERVER_ID_HEADER]: serverId,
    'Content-Type': 'application/json',
  };
}

describe('cross-server collaboration routes and guards', () => {
  const createdServerIds: string[] = [];

  beforeEach(() => {
    ensureCollabRuntimeHooksRegistered();
  });

  afterEach(() => {
    clearTurnAuthorityGrantsForTests();
    cancelCollabDeliveryRetriesForTests();
    setCollabDeliveryRetryDelaysForTests(null);
    setCollabHistoryTimeoutForTests(null);
    WsBridge.disposeAll();
    createdServerIds.splice(0);
    vi.restoreAllMocks();
  });

  function registerServer(
    ctx: ReturnType<typeof makeCollabTestEnv>,
    opts: {
      id: string;
      name: string;
      userId?: string;
      token?: string;
      nodeRole?: string | null;
      revokedAt?: number | null;
      cliControlEnabled?: boolean;
      status?: string;
      heartbeatAt?: number | null;
    },
  ): string {
    const token = opts.token ?? `tok-${opts.id}`;
    ctx.servers.set(opts.id, {
      id: opts.id,
      node_id: null,
      user_id: opts.userId ?? 'user-1',
      team_id: null,
      name: opts.name,
      token_hash: sha256Hex(token),
      node_role: opts.nodeRole ?? null,
      revoked_at: opts.revokedAt ?? null,
      ...(opts.cliControlEnabled !== undefined ? { cli_control_enabled: opts.cliControlEnabled } : {}),
      status: opts.status ?? 'online',
      last_heartbeat_at: opts.heartbeatAt ?? Date.now(),
      created_at: ctx.servers.size + 1,
    });
    createdServerIds.push(opts.id);
    return token;
  }

  async function attachMockDaemonBridge(
    ctx: ReturnType<typeof makeCollabTestEnv>,
    serverId: string,
    token: string,
    opts?: { capabilities?: string[] },
  ): Promise<{
    sent: Array<Record<string, unknown>>;
    close: () => void;
    emitAck: (messageId: string) => void;
    emitRaw: (frame: Record<string, unknown>) => void;
  }> {
    const sent: Array<Record<string, unknown>> = [];
    const bridge = WsBridge.get(serverId);
    class MockWs extends EventEmitter {
      readyState = 1;
      send(raw: string) {
        sent.push(JSON.parse(raw));
      }
      close() {
        this.readyState = 3;
        this.emit('close');
      }
      terminate() {
        this.readyState = 3;
        this.emit('close');
      }
    }
    const fakeWs = new MockWs();
    bridge.handleDaemonConnection(fakeWs as never, ctx.db, ctx.env);
    fakeWs.emit('message', JSON.stringify({ type: 'auth', serverId, token }));
    for (let i = 0; i < 6; i += 1) await new Promise((r) => process.nextTick(r));
    await new Promise((r) => setImmediate(r));
    if (opts?.capabilities && opts.capabilities.length > 0) {
      fakeWs.emit('message', JSON.stringify({
        type: 'daemon.hello',
        daemonId: serverId,
        helloEpoch: 1,
        sentAt: Date.now(),
        capabilities: opts.capabilities,
      }));
      await new Promise((r) => setImmediate(r));
    }
    return {
      sent,
      close: () => fakeWs.close(),
      emitAck: (messageId: string) => {
        fakeWs.emit('message', JSON.stringify({ type: COLLAB_WS_MSG.ACK, messageId }));
      },
      emitRaw: (frame: Record<string, unknown>) => {
        fakeWs.emit('message', JSON.stringify(frame));
      },
    };
  }

  it('defines idempotent 148_cross_server_collab.sql schema and indexes', () => {
    const sqlPath = resolve(__dirname, '../src/db/migrations/148_cross_server_collab.sql');
    const sql = readFileSync(sqlPath, 'utf8');
    expect(sql).toContain('-- imcodes:no-transaction');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS cross_server_collab_messages');
    expect(sql).toContain('CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_collab_messages_idempotency');
    expect(sql).toContain('WHERE idempotency_key IS NOT NULL');
    expect(sql).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_collab_messages_to_pending');
  });

  it('lists same-project targets and tasks across different checkout paths while excluding sub-sessions, offline filter, controlled, revoked, and other users', async () => {
    const ctx = makeCollabTestEnv();
    const now = Date.now();
    const tokSrc = registerServer(ctx, { id: 'srv-src', name: 'laptop', status: 'online', heartbeatAt: now });
    registerServer(ctx, { id: 'srv-macmini', name: 'mac-mini', status: 'online', heartbeatAt: now });
    registerServer(ctx, { id: 'srv-offline', name: 'home-nas', status: 'offline', heartbeatAt: now - 3600_000 });
    registerServer(ctx, { id: 'srv-ctrl', name: 'ctrl-win', nodeRole: NODE_ROLE.CONTROLLED, heartbeatAt: now });
    registerServer(ctx, { id: 'srv-revoked', name: 'old-box', revokedAt: now - 1000, heartbeatAt: now });
    registerServer(ctx, { id: 'srv-other-user', name: 'bob-box', userId: 'user-2', heartbeatAt: now });

    ctx.sessions.push(
      {
        server_id: 'srv-macmini',
        name: 'deck_codedeck_brain',
        project_name: 'codedeck',
        project_dir: '/Users/alice/work/codedeck',
        label: 'Codedeck Brain',
        role: 'brain',
        agent_type: 'claude-code',
        state: 'idle',
        created_at: 1,
      },
      {
        server_id: 'srv-macmini',
        name: 'deck_sub_abcd1234',
        project_name: 'codedeck',
        project_dir: '/Users/alice/work/codedeck',
        label: 'Subagent',
        role: 'worker',
        agent_type: 'codex',
        state: 'running',
        created_at: 2,
      },
      {
        server_id: 'srv-macmini',
        name: 'deck_codedeck_w1',
        project_name: 'codedeck',
        project_dir: '/Users/alice/work/codedeck',
        label: null,
        role: 'w1',
        agent_type: 'codex',
        state: 'idle',
        created_at: 3,
      },
      {
        server_id: 'srv-macmini',
        name: 'deck_codedeck_w2',
        project_name: 'codedeck',
        project_dir: '/Users/alice/work/codedeck',
        label: 'Labeled Worker',
        role: 'worker',
        agent_type: 'codex',
        state: 'idle',
        created_at: 4,
      },
      {
        server_id: 'srv-macmini',
        name: 'deck_other_brain',
        project_name: 'billing-api',
        project_dir: '/opt/repos/billing-api',
        label: 'Billing',
        role: 'brain',
        agent_type: 'claude-code',
        state: 'idle',
        created_at: 5,
      },
      {
        server_id: 'srv-offline',
        name: 'deck_repo_main',
        project_name: 'different-alias',
        project_dir: '/srv/checkout/codedeck',
        label: 'NAS Checkout',
        role: 'brain',
        agent_type: 'claude-code',
        state: 'stopped',
        created_at: 6,
      },
      {
        server_id: 'srv-ctrl',
        name: 'deck_ctrl_brain',
        project_name: 'codedeck',
        project_dir: '/c/codedeck',
        label: null,
        role: 'brain',
        agent_type: 'claude-code',
        state: 'idle',
        created_at: 7,
      },
      {
        server_id: 'srv-other-user',
        name: 'deck_bob_brain',
        project_name: 'codedeck',
        project_dir: '/home/bob/codedeck',
        label: null,
        role: 'brain',
        agent_type: 'claude-code',
        state: 'idle',
        created_at: 8,
      },
    );

    ctx.tasks.push(
      {
        server_id: 'srv-macmini',
        task_id: 'tsk_open_1',
        project_name: 'codedeck',
        brain_session: 'deck_codedeck_brain',
        brain_label: 'Codedeck Brain',
        title: 'Build release binary',
        status: 'working',
        round: 1,
        checklist_total: 4,
        checklist_implemented: 2,
        checklist_audited: 0,
        live_summary: 'Compiling Rust binary',
        is_terminal: false,
        needs_attention: false,
        updated_at: now - 10,
      },
      {
        server_id: 'srv-macmini',
        task_id: 'tsk_done_1',
        project_name: 'codedeck',
        brain_session: 'deck_codedeck_brain',
        brain_label: 'Codedeck Brain',
        title: 'Closed task',
        status: 'done',
        round: 1,
        checklist_total: 1,
        checklist_implemented: 1,
        checklist_audited: 1,
        live_summary: null,
        is_terminal: true,
        needs_attention: false,
        updated_at: now - 20,
      },
      {
        server_id: 'srv-macmini',
        task_id: 'tsk_billing',
        project_name: 'billing-api',
        brain_session: 'deck_other_brain',
        brain_label: 'Billing',
        title: 'Invoice fix',
        status: 'working',
        round: 1,
        checklist_total: 2,
        checklist_implemented: 0,
        checklist_audited: 0,
        live_summary: null,
        is_terminal: false,
        needs_attention: true,
        updated_at: now - 5,
      },
    );

    const app = buildApp(ctx.env);

    // Default sameProjectOnly=true with callerProject=codedeck:
    const targetsRes = await app.request('/api/collab/targets?callerProject=codedeck', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    expect(targetsRes.status).toBe(200);
    const targetsJson = await targetsRes.json() as {
      ok: boolean;
      sameProjectOnly: boolean;
      filterProject: string | null;
      servers: Array<{ serverId: string; online: boolean; sessions: Array<{ name: string; matchesProject: boolean }> }>;
    };
    expect(targetsJson.ok).toBe(true);
    expect(targetsJson.sameProjectOnly).toBe(true);
    expect(targetsJson.servers.map((s) => s.serverId)).toEqual(['srv-macmini', 'srv-offline']);
    // Exclude deck_sub_abcd1234, unlabelled deck_codedeck_w1, and other-project deck_other_brain
    expect(targetsJson.servers[0]!.sessions.map((s) => s.name)).toEqual(['deck_codedeck_brain', 'deck_codedeck_w2']);
    // Baseline directory basename matched /srv/checkout/codedeck
    expect(targetsJson.servers[1]!.sessions.map((s) => s.name)).toEqual(['deck_repo_main']);

    // includeOffline=false hides offline NAS:
    const onlineOnlyRes = await app.request('/api/collab/targets?callerProject=codedeck&includeOffline=false', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    const onlineOnlyJson = await onlineOnlyRes.json() as { servers: Array<{ serverId: string }> };
    expect(onlineOnlyJson.servers.map((s) => s.serverId)).toEqual(['srv-macmini']);

    // sameProjectOnly=false with explicit project filters to billing-api:
    const explicitProjRes = await app.request('/api/collab/targets?sameProjectOnly=false&project=billing-api', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    const explicitProjJson = await explicitProjRes.json() as { servers: Array<{ serverId: string; sessions: Array<{ name: string }> }> };
    expect(explicitProjJson.servers.map((s) => s.serverId)).toEqual(['srv-macmini']);
    expect(explicitProjJson.servers[0]!.sessions.map((s) => s.name)).toEqual(['deck_other_brain']);

    // sameProjectOnly=false returns all projects and keeps matchesProject accurate:
    const allRes = await app.request('/api/collab/targets?sameProjectOnly=false&callerProject=codedeck', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    const allJson = await allRes.json() as {
      sameProjectOnly: boolean;
      servers: Array<{ serverId: string; sessions: Array<{ name: string; matchesProject: boolean }> }>;
    };
    expect(allJson.sameProjectOnly).toBe(false);
    expect(allJson.servers[0]!.sessions.find((s) => s.name === 'deck_other_brain')?.matchesProject).toBe(false);
    expect(allJson.servers[0]!.sessions.find((s) => s.name === 'deck_codedeck_brain')?.matchesProject).toBe(true);

    // GET /api/collab/tasks defaults to open same-project tasks:
    const tasksRes = await app.request('/api/collab/tasks?callerProject=codedeck', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    expect(tasksRes.status).toBe(200);
    const tasksJson = await tasksRes.json() as { tasks: Array<{ taskId: string }> };
    expect(tasksJson.tasks.map((t) => t.taskId)).toEqual(['tsk_open_1']);

    // sameProjectOnly=false&status=all includes billing-api + terminal task:
    const allTasksRes = await app.request('/api/collab/tasks?sameProjectOnly=false&status=all', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    const allTasksJson = await allTasksRes.json() as { tasks: Array<{ taskId: string }> };
    expect(allTasksJson.tasks.map((t) => t.taskId)).toEqual(['tsk_billing', 'tsk_open_1', 'tsk_done_1']);
  });

  it('allows owner across own shared servers while refusing shared source hosts lacking turn authority or Host CLI control', async () => {
    const shareKinds: Array<{
      name: string;
      attach: (ctx: ReturnType<typeof makeCollabTestEnv>, serverId: string) => void;
    }> = [
      {
        name: 'server_shares',
        attach: (ctx, serverId) => ctx.serverShares.push({ server_id: serverId, target_user_id: 'user-2', role: 'participant', expires_at: null }),
      },
      {
        name: 'session_shares',
        attach: (ctx, serverId) => ctx.sessionShares.push({ server_id: serverId, session_name: 'deck_codedeck_brain', target_user_id: 'user-2', role: 'participant', expires_at: Date.now() + 60_000 }),
      },
      {
        name: 'sub_session_shares',
        attach: (ctx, serverId) => ctx.subSessionShares.push({ server_id: serverId, sub_session_id: 'sub1', target_user_id: 'user-2', role: 'participant', expires_at: null }),
      },
      {
        name: 'multi-user machine_groups',
        attach: (ctx, serverId) => ctx.machineGroupTeams.push({ server_id: serverId, team_id: `team-${serverId}`, user_id: 'user-2', owner_user_id: 'user-1', role: 'member' }),
      },
    ];

    for (const shareCase of shareKinds) {
      // Case A: owner retains access to their own target server even when that target has shares/team grants:
      {
        const ctx = makeCollabTestEnv();
        const tokSrc = registerServer(ctx, { id: 'srv-src', name: 'laptop' });
        registerServer(ctx, { id: 'srv-shared-tgt', name: 'shared-box' });
        ctx.sessions.push({
          server_id: 'srv-shared-tgt',
          name: 'deck_codedeck_brain',
          project_name: 'codedeck',
          project_dir: '/repo/codedeck',
          label: null,
          role: 'brain',
          agent_type: 'claude-code',
          state: 'idle',
          created_at: 1,
        });
        shareCase.attach(ctx, 'srv-shared-tgt');
        const app = buildApp(ctx.env);

        const listRes = await app.request('/api/collab/targets?sameProjectOnly=false', {
          headers: daemonHeaders('srv-src', tokSrc),
        });
        expect(listRes.status).toBe(200);
        const listJson = await listRes.json() as { servers: Array<{ serverId: string }> };
        expect(listJson.servers.map((s) => s.serverId)).toEqual(['srv-shared-tgt']);

        const sendRes = await app.request('/api/collab/messages', {
          method: 'POST',
          headers: daemonHeaders('srv-src', tokSrc),
          body: JSON.stringify({ targetServer: 'srv-shared-tgt', message: `test ${shareCase.name}` }),
        });
        expect(sendRes.status, `${shareCase.name} owner send status`).toBe(201);
      }

      // Case B: shared source host WITHOUT turn authority & WITHOUT cli_control_enabled is refused 403 on caller RPCs,
      // while daemon queue drain (/messages/pending, /ack) on that server remains functional:
      {
        const ctx = makeCollabTestEnv();
        const tokSharedSrc = registerServer(ctx, { id: 'srv-shared-src', name: 'shared-src' });
        registerServer(ctx, { id: 'srv-priv-tgt', name: 'priv-tgt' });
        ctx.sessions.push({
          server_id: 'srv-priv-tgt',
          name: 'deck_codedeck_brain',
          project_name: 'codedeck',
          project_dir: '/repo/codedeck',
          label: null,
          role: 'brain',
          agent_type: 'claude-code',
          state: 'idle',
          created_at: 1,
        });
        shareCase.attach(ctx, 'srv-shared-src');
        const app = buildApp(ctx.env);

        for (const [method, url, payload] of [
          ['GET', '/api/collab/targets', undefined],
          ['GET', '/api/collab/tasks', undefined],
          ['GET', '/api/collab/task?taskId=tsk_1', undefined],
          ['GET', '/api/collab/session-history?targetServer=srv-priv-tgt', undefined],
          ['POST', '/api/collab/messages', { targetServer: 'srv-priv-tgt', message: 'hello' }],
        ] as const) {
          const res = await app.request(url, {
            method,
            headers: daemonHeaders('srv-shared-src', tokSharedSrc),
            ...(payload ? { body: JSON.stringify(payload) } : {}),
          });
          expect(res.status, `${shareCase.name} source ${method} ${url}`).toBe(403);
          const json = await res.json() as { error: string; reason?: string };
          expect(json.error).toBe(COLLAB_ERRORS.SOURCE_SHARED_BLOCKED);
          expect(json.reason).toBe(SHARED_HOST_DAEMON_AUTHORITY_REQUIRED_REASON);
        }

        const pendingRes = await app.request('/api/collab/messages/pending', {
          headers: daemonHeaders('srv-shared-src', tokSharedSrc),
        });
        expect(pendingRes.status).toBe(200);
        const ackRes = await app.request('/api/collab/messages/msg-1/ack', {
          method: 'POST',
          headers: daemonHeaders('srv-shared-src', tokSharedSrc),
        });
        expect(ackRes.status).toBe(404);
      }
    }
  });

  it('refuses controlled node role, ambiguous server name, self-target, serverId query mismatch, and oversized >32 KiB bodies before DB write', async () => {
    const ctx = makeCollabTestEnv();
    const tokSrc = registerServer(ctx, { id: 'srv-src', name: 'laptop' });
    const tokCtrl = registerServer(ctx, { id: 'srv-ctrl', name: 'ctrl', nodeRole: NODE_ROLE.CONTROLLED });
    registerServer(ctx, { id: 'srv-dup-1', name: 'worker' });
    registerServer(ctx, { id: 'srv-dup-2', name: 'Worker' });
    registerServer(ctx, { id: 'srv-tgt', name: 'mac-mini' });

    const app = buildApp(ctx.env);

    // Controlled caller blocked 403
    const ctrlRes = await app.request('/api/collab/targets', {
      headers: daemonHeaders('srv-ctrl', tokCtrl),
    });
    expect(ctrlRes.status).toBe(403);

    // Controlled target blocked 403
    const ctrlTargetRes = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: daemonHeaders('srv-src', tokSrc),
      body: JSON.stringify({ targetServer: 'srv-ctrl', message: 'hi' }),
    });
    expect(ctrlTargetRes.status).toBe(403);
    expect((await ctrlTargetRes.json() as { error: string }).error).toBe(COLLAB_ERRORS.CONTROLLED_BLOCKED);

    // Ambiguous target server name -> 409
    const ambigRes = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: daemonHeaders('srv-src', tokSrc),
      body: JSON.stringify({ targetServer: 'worker', message: 'hi' }),
    });
    expect(ambigRes.status).toBe(409);
    expect((await ambigRes.json() as { error: string }).error).toBe(COLLAB_ERRORS.TARGET_AMBIGUOUS);

    // Self-target -> 400
    const selfRes = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: daemonHeaders('srv-src', tokSrc),
      body: JSON.stringify({ targetServer: 'srv-src', message: 'hi' }),
    });
    expect(selfRes.status).toBe(400);

    // Query ?serverId mismatch -> 400
    const mismatchRes = await app.request('/api/collab/messages?serverId=srv-other', {
      method: 'POST',
      headers: daemonHeaders('srv-src', tokSrc),
      body: JSON.stringify({ targetServer: 'srv-tgt', message: 'hi' }),
    });
    expect(mismatchRes.status).toBe(400);

    // Body > 32 KiB rejected BEFORE DB insert
    const hugeBody = 'x'.repeat(COLLAB_LIMITS.MAX_BODY_BYTES + 1);
    const largeRes = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: daemonHeaders('srv-src', tokSrc),
      body: JSON.stringify({ targetServer: 'srv-tgt', message: hugeBody }),
    });
    expect(largeRes.status).toBe(400);
    expect((await largeRes.json() as { error: string }).error).toBe(COLLAB_ERRORS.BODY_TOO_LARGE);
    expect(ctx.messages.size).toBe(0);
  });

  it('auto-resolves unique project Brain, fails closed on ambiguous Brain sessions, dispatches over WS / offline queue / PG notify, dedups idempotencyKey, and drains/acks cleanly', async () => {
    const ctx = makeCollabTestEnv();
    const now = Date.now();
    const tokSrc = registerServer(ctx, { id: 'srv-src', name: 'laptop', status: 'online', heartbeatAt: now });
    const tokTgt = registerServer(ctx, { id: 'srv-tgt', name: 'mac-mini', status: 'online', heartbeatAt: now });

    ctx.sessions.push(
      {
        server_id: 'srv-tgt',
        name: 'deck_codedeck_brain',
        project_name: 'codedeck',
        project_dir: '/repo/codedeck',
        label: 'Brain',
        role: 'brain',
        agent_type: 'claude-code',
        state: 'idle',
        created_at: 1,
      },
      {
        server_id: 'srv-tgt',
        name: 'deck_dup_brain_1',
        project_name: 'dup-proj',
        project_dir: '/repo/dup-proj',
        label: 'B1',
        role: 'brain',
        agent_type: 'claude-code',
        state: 'idle',
        created_at: 2,
      },
      {
        server_id: 'srv-tgt',
        name: 'deck_dup_brain_2',
        project_name: 'dup-proj',
        project_dir: '/repo/dup-proj',
        label: 'B2',
        role: 'brain',
        agent_type: 'claude-code',
        state: 'idle',
        created_at: 3,
      },
    );

    const app = buildApp(ctx.env);

    // 1. Ambiguous project Brain returns 409 with candidates:
    const ambigSessionRes = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: daemonHeaders('srv-src', tokSrc),
      body: JSON.stringify({ targetServer: 'mac-mini', fromProject: 'dup-proj', message: 'check ambiguity' }),
    });
    expect(ambigSessionRes.status).toBe(409);
    const ambigJson = await ambigSessionRes.json() as { error: string; candidates: Array<{ name: string }> };
    expect(ambigJson.error).toBe(COLLAB_ERRORS.SESSION_AMBIGUOUS);
    expect(ambigJson.candidates.map((c) => c.name)).toEqual(['deck_dup_brain_1', 'deck_dup_brain_2']);

    // 2. Unmatched project returns 404:
    const missingProjRes = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: daemonHeaders('srv-src', tokSrc),
      body: JSON.stringify({ targetServer: 'mac-mini', fromProject: 'nonexistent', message: 'check missing' }),
    });
    expect(missingProjRes.status).toBe(404);
    expect((await missingProjRes.json() as { error: string }).error).toBe(COLLAB_ERRORS.SESSION_NOT_FOUND);

    // 3. Connected local WsBridge dispatches immediately by server name & unique project Brain:
    const tgtConn = await attachMockDaemonBridge(ctx, 'srv-tgt', tokTgt) as {
      sent: Array<Record<string, unknown>>;
      close: () => void;
      emitAck: (messageId: string) => void;
    };
    const sentFrames = tgtConn.sent;
    const dispatchRes = await app.request('/api/collab/messages?serverId=srv-tgt', {
      method: 'POST',
      headers: daemonHeaders('srv-src', tokSrc),
      body: JSON.stringify({
        targetServer: 'mac-mini',
        fromSession: 'deck_laptop_brain',
        fromProject: 'codedeck',
        correlationId: 'corr-123',
        idempotencyKey: 'idem-123',
        message: 'Please run CI tests on mac-mini',
      }),
    });
    expect(dispatchRes.status).toBe(201);
    const dispatchJson = await dispatchRes.json() as {
      ok: boolean;
      status: string;
      messageId: string;
      correlationId: string;
      toServerId: string;
      toSession: string;
    };
    expect(dispatchJson.ok).toBe(true);
    expect(dispatchJson.status).toBe('dispatched');
    expect(dispatchJson.toServerId).toBe('srv-tgt');
    expect(dispatchJson.toSession).toBe('deck_codedeck_brain');
    expect(dispatchJson.correlationId).toBe('corr-123');
    expect(sentFrames.filter((f) => f.type === COLLAB_WS_MSG.DELIVER)).toHaveLength(1);

    // 4. Ack via WS inbound handler transitions status to delivered:
    tgtConn.emitAck(dispatchJson.messageId);
    await new Promise((r) => setTimeout(r, 30));
    expect(ctx.messages.get(dispatchJson.messageId)?.status).toBe('delivered');

    // 5. Idempotency replay returns same messageId with deduplicated=true and does NOT re-send delivered msg:
    const replayRes = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: daemonHeaders('srv-src', tokSrc),
      body: JSON.stringify({
        targetServer: 'mac-mini',
        fromSession: 'deck_laptop_brain',
        fromProject: 'codedeck',
        idempotencyKey: 'idem-123',
        message: 'Please run CI tests on mac-mini',
      }),
    });
    expect(replayRes.status).toBe(200);
    const replayJson = await replayRes.json() as { messageId: string; deduplicated?: boolean; status: string };
    expect(replayJson.messageId).toBe(dispatchJson.messageId);
    expect(replayJson.deduplicated).toBe(true);
    expect(replayJson.status).toBe('dispatched');
    expect(sentFrames.filter((f) => f.type === COLLAB_WS_MSG.DELIVER)).toHaveLength(1);

    // 6. Disconnected target queues offline + publishes PG NOTIFY; cross-pod handler delivers on pod holding socket:
    tgtConn.close();
    ctx.servers.get('srv-tgt')!.status = 'offline';
    ctx.servers.get('srv-tgt')!.last_heartbeat_at = now - 3600_000;

    const notifySpy = vi.spyOn(daemonPodRebalancer, 'publishCollabNotify').mockResolvedValue(true);
    const offlineRes = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: daemonHeaders('srv-src', tokSrc),
      body: JSON.stringify({
        targetServer: 'srv-tgt',
        targetSession: 'deck_codedeck_brain',
        message: 'Queued offline message',
      }),
    });
    expect(offlineRes.status).toBe(201);
    const offlineJson = await offlineRes.json() as { status: string; messageId: string };
    expect(offlineJson.status).toBe('queued_offline');
    expect(notifySpy).toHaveBeenCalledWith(ctx.env.DB, {
      messageId: offlineJson.messageId,
      toServerId: 'srv-tgt',
    });

    // Inject an expired pending message directly into DB — should NOT be returned or drained:
    ctx.messages.set('msg-expired', {
      id: 'msg-expired',
      user_id: 'user-1',
      from_server_id: 'srv-src',
      from_server_name: 'laptop',
      from_session: 'deck_laptop_brain',
      from_project: 'codedeck',
      to_server_id: 'srv-tgt',
      to_session: 'deck_codedeck_brain',
      to_project: 'codedeck',
      correlation_id: 'corr-expired',
      reply_to_message_id: null,
      idempotency_key: null,
      body: 'Expired msg',
      status: 'pending',
      created_at: now - 10_000,
      reply_to_session: null,
      delivered_at: null,
      expires_at: now - 1000,
    });

    // 7. Pending HTTP list omits expired + delivered messages:
    const pendingRes = await app.request('/api/collab/messages/pending', {
      headers: daemonHeaders('srv-tgt', tokTgt),
    });
    expect(pendingRes.status).toBe(200);
    const pendingJson = await pendingRes.json() as { messages: Array<{ messageId: string }> };
    expect(pendingJson.messages.map((m) => m.messageId)).toEqual([offlineJson.messageId]);

    // 8. Reconnect bridge automatically drains pending non-expired message + explicit deliverPendingCollabMessageOnPod works:
    const tgtConn2 = await attachMockDaemonBridge(ctx, 'srv-tgt', tokTgt);
    const targetDeliverFrames = tgtConn2.sent.filter((f) => f.type === COLLAB_WS_MSG.DELIVER);
    expect(targetDeliverFrames.length).toBeGreaterThanOrEqual(1);
    const podDelivered = await deliverPendingCollabMessageOnPod(ctx.env.DB, offlineJson.messageId, 'srv-tgt');
    expect(podDelivered).toBe(true);
    const drained = await drainPendingCollabMessagesForServer(ctx.env.DB, 'srv-tgt');
    expect(drained).toBe(1);
    expect(tgtConn2.sent.filter((f) => f.type === COLLAB_WS_MSG.DELIVER).length).toBeGreaterThanOrEqual(3);

    // 9. HTTP ACK marks delivered and subsequent pending list is empty:
    const ackRes = await app.request(`/api/collab/messages/${offlineJson.messageId}/ack`, {
      method: 'POST',
      headers: daemonHeaders('srv-tgt', tokTgt),
    });
    expect(ackRes.status).toBe(200);
    expect((await ackRes.json() as { status: string }).status).toBe('delivered');

    const pendingAfterAck = await app.request('/api/collab/messages/pending', {
      headers: daemonHeaders('srv-tgt', tokTgt),
    });
    expect((await pendingAfterAck.json() as { messages: unknown[] }).messages).toHaveLength(0);

    // 10. Non-existent messageId ACK returns 404:
    const missingAckRes = await app.request('/api/collab/messages/does-not-exist/ack', {
      method: 'POST',
      headers: daemonHeaders('srv-tgt', tokTgt),
    });
    expect(missingAckRes.status).toBe(404);
  });

  it('re-checks persisted row eligibility and idempotency conflicts, supports multi-page reconnect drain across filtered head rows, and preserves caller basename / fail-closed missing project', async () => {
    const ctx = makeCollabTestEnv();
    const now = Date.now();
    const tokSrc = registerServer(ctx, { id: 'srv-src', name: 'laptop', status: 'online', heartbeatAt: now });
    const tokSrcSharedLater = registerServer(ctx, { id: 'srv-src-2', name: 'laptop-2', status: 'online', heartbeatAt: now });
    const tokTgt = registerServer(ctx, { id: 'srv-tgt', name: 'mac-mini', status: 'online', heartbeatAt: now });

    // Caller display name is custom ('Laptop Display'), checkout dir basename is 'codedeck';
    // target display name is 'MacMini Display', checkout dir basename is also 'codedeck':
    ctx.sessions.push(
      {
        server_id: 'srv-src',
        name: 'deck_codedeck_brain',
        project_name: 'Laptop Display',
        project_dir: '/Users/alice/work/codedeck',
        label: null,
        role: 'brain',
        agent_type: 'claude-code',
        state: 'idle',
        created_at: 1,
      },
      {
        server_id: 'srv-tgt',
        name: 'deck_codedeck_brain',
        project_name: 'MacMini Display',
        project_dir: '/opt/repos/codedeck',
        label: null,
        role: 'brain',
        agent_type: 'claude-code',
        state: 'idle',
        created_at: 2,
      },
      {
        server_id: 'srv-tgt',
        name: 'deck_other_brain',
        project_name: 'other-repo',
        project_dir: '/opt/repos/other-repo',
        label: null,
        role: 'brain',
        agent_type: 'claude-code',
        state: 'idle',
        created_at: 3,
      },
    );
    ctx.subSessions.push({
      server_id: 'srv-src',
      id: 'worker1',
      parent_session: 'deck_codedeck_brain',
    });
    ctx.tasks.push({
      server_id: 'srv-tgt',
      task_id: 'tsk_basename',
      project_name: 'MacMini Display',
      brain_session: 'deck_codedeck_brain',
      brain_label: 'Brain',
      title: 'Matched via checkout basename',
      status: 'working',
      round: 1,
      checklist_total: 1,
      checklist_implemented: 0,
      checklist_audited: 0,
      live_summary: null,
      is_terminal: false,
      needs_attention: false,
      updated_at: now,
    });

    const app = buildApp(ctx.env);

    // P0 #5a: caller sends both display projectName and checkout root -> matches target by basename despite differing display names
    const basenameTargets = await app.request(
      `/api/collab/targets?callerProject=${encodeURIComponent('Laptop Display')}&callerProjectRoot=${encodeURIComponent('/Users/alice/work/codedeck')}`,
      { headers: daemonHeaders('srv-src', tokSrc) },
    );
    expect(basenameTargets.status).toBe(200);
    const basenameJson = await basenameTargets.json() as { servers: Array<{ sessions: Array<{ name: string }> }> };
    expect(basenameJson.servers[0]?.sessions.map((s) => s.name)).toEqual(['deck_codedeck_brain']);

    const basenameTasks = await app.request(
      `/api/collab/tasks?callerProject=${encodeURIComponent('Laptop Display')}&callerProjectRoot=${encodeURIComponent('/Users/alice/work/codedeck')}`,
      { headers: daemonHeaders('srv-src', tokSrc) },
    );
    expect(((await basenameTasks.json()) as { tasks: Array<{ taskId: string }> }).tasks.map((t) => t.taskId)).toEqual(['tsk_basename']);

    // P0 #5b: no caller project context + default sameProjectOnly -> fail closed (empty list, never cross-project leak)
    const noCtxTargets = await app.request('/api/collab/targets', { headers: daemonHeaders('srv-src', tokSrc) });
    expect(((await noCtxTargets.json()) as { servers: unknown[] }).servers).toHaveLength(0);
    const noCtxTasks = await app.request('/api/collab/tasks', { headers: daemonHeaders('srv-src', tokSrc) });
    expect(((await noCtxTasks.json()) as { tasks: unknown[] }).tasks).toHaveLength(0);

    // P0 #4: Sub-session sender resolves routable parent session replyToSession
    const tgtConn = await attachMockDaemonBridge(ctx, 'srv-tgt', tokTgt);
    const subSendRes = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: daemonHeaders('srv-src', tokSrc),
      body: JSON.stringify({
        targetServer: 'srv-tgt',
        fromSession: 'deck_sub_worker1',
        fromProject: 'Laptop Display',
        fromProjectRoot: '/Users/alice/work/codedeck',
        idempotencyKey: 'idem-sub-1',
        message: 'From subsession with parent',
      }),
    });
    expect(subSendRes.status).toBe(201);
    const subDeliverFrame = tgtConn.sent.find((f) => f.type === COLLAB_WS_MSG.DELIVER) as { message: { replyToSession?: string | null; fromSession: string } };
    expect(subDeliverFrame.message.fromSession).toBe('deck_sub_worker1');
    expect(subDeliverFrame.message.replyToSession).toBe('deck_codedeck_brain');

    // P0 #1: Same idempotencyKey with different body/target rejected 409; persisted message never delivered if target/user becomes ineligible
    const conflictRes = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: daemonHeaders('srv-src', tokSrc),
      body: JSON.stringify({
        targetServer: 'srv-tgt',
        fromSession: 'deck_sub_worker1',
        fromProject: 'Laptop Display',
        fromProjectRoot: '/Users/alice/work/codedeck',
        idempotencyKey: 'idem-sub-1',
        message: 'MUTATED BODY',
      }),
    });
    expect(conflictRes.status).toBe(409);
    expect((await conflictRes.json() as { error: string }).error).toBe(COLLAB_ERRORS.IDEMPOTENCY_CONFLICT);

    // P0 #3: Notify failure when offline/remote returns queued_offline even if server status was online:
    tgtConn.close();
    vi.spyOn(daemonPodRebalancer, 'publishCollabNotify').mockResolvedValue(false);
    const notifyFailRes = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: daemonHeaders('srv-src', tokSrc),
      body: JSON.stringify({
        targetServer: 'srv-tgt',
        targetSession: 'deck_codedeck_brain',
        message: 'Should be queued_offline when notify fails',
      }),
    });
    expect(notifyFailRes.status).toBe(201);
    expect((await notifyFailRes.json() as { status: string }).status).toBe('queued_offline');
    const notifyFailId = ((await (await app.request('/api/collab/messages/pending', { headers: daemonHeaders('srv-tgt', tokTgt) })).json()) as {
      messages: Array<{ messageId: string }>;
    }).messages.find((m) => m.messageId)?.messageId;
    expect(notifyFailId).toBeTruthy();

    // P0 #3: Paginated pending drain across > pageSize and filtered head rows:
    // Queue 2 messages from srv-src-2 (which then becomes shared so head is filtered!), followed by 3 eligible messages from srv-src:
    ctx.messages.clear();
    let monotonicTs = now;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      monotonicTs += 10;
      return monotonicTs;
    });
    for (let i = 0; i < 2; i += 1) {
      await app.request('/api/collab/messages', {
        method: 'POST',
        headers: daemonHeaders('srv-src-2', tokSrcSharedLater),
        body: JSON.stringify({ targetServer: 'srv-tgt', targetSession: 'deck_codedeck_brain', message: `filtered-head-${i}` }),
      });
    }
    for (let i = 0; i < 3; i += 1) {
      await app.request('/api/collab/messages', {
        method: 'POST',
        headers: daemonHeaders('srv-src', tokSrc),
        body: JSON.stringify({ targetServer: 'srv-tgt', targetSession: 'deck_codedeck_brain', message: `eligible-${i}` }),
      });
    }
    // Revoke srv-src-2 so its 2 head rows become ineligible BEFORE reconnect/drain!
    ctx.servers.get('srv-src-2')!.revoked_at = monotonicTs;

    // Page 1 (limit=2): returns 0 eligible messages (both filtered), yet hasMore=true and nextCursor advances past filtered head!
    const page1 = await (await app.request('/api/collab/messages/pending?limit=2', {
      headers: daemonHeaders('srv-tgt', tokTgt),
    })).json() as { messages: Array<{ body: string }>; hasMore: boolean; nextCursor: { createdAt: number; id: string } | null };
    expect(page1.messages).toHaveLength(0);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await (await app.request(
      `/api/collab/messages/pending?limit=2&cursorCreatedAt=${page1.nextCursor!.createdAt}&cursorId=${encodeURIComponent(page1.nextCursor!.id)}`,
      { headers: daemonHeaders('srv-tgt', tokTgt) },
    )).json() as { messages: Array<{ body: string }>; hasMore: boolean; nextCursor: { createdAt: number; id: string } | null };
    expect(page2.messages).toHaveLength(2);
    expect(page2.hasMore).toBe(true);

    const page3 = await (await app.request(
      `/api/collab/messages/pending?limit=2&cursorCreatedAt=${page2.nextCursor!.createdAt}&cursorId=${encodeURIComponent(page2.nextCursor!.id)}`,
      { headers: daemonHeaders('srv-tgt', tokTgt) },
    )).json() as { messages: Array<{ body: string }>; hasMore: boolean; nextCursor: null };
    expect(page3.messages).toHaveLength(1);
    expect(page3.hasMore).toBe(false);
    expect([...page2.messages, ...page3.messages].map((m) => m.body).sort()).toEqual(['eligible-0', 'eligible-1', 'eligible-2']);

    // WS drainPendingCollabMessagesForServer with pageSize=2 drains all 3 eligible messages across all pages (and skips 2 filtered):
    const tgtConnPage = await attachMockDaemonBridge(ctx, 'srv-tgt', tokTgt);
    const initialDrained = await drainPendingCollabMessagesForServer(ctx.env.DB, 'srv-tgt', undefined, Date.now(), 2);
    expect(initialDrained).toBe(3);
    const deliveredBodies = tgtConnPage.sent
      .filter((f) => f.type === COLLAB_WS_MSG.DELIVER)
      .map((f) => (f as { message: { body: string } }).message.body);
    expect(deliveredBodies).toEqual(expect.arrayContaining(['eligible-0', 'eligible-1', 'eligible-2']));
    expect(deliveredBodies).not.toContain('filtered-head-0');

    // P0 #1: If persisted row user_id lacks target permission OR share revoked, deliverPendingCollabMessageOnPod refuses,
    // while owner's own row remains deliverable even when target is shared:
    const eligibleRow = [...ctx.messages.values()].find((m) => m.body === 'eligible-0')!;
    const tamperedRow = { ...eligibleRow, id: 'msg-user-mismatch', user_id: 'user-other' };
    ctx.messages.set('msg-user-mismatch', tamperedRow);
    expect(await deliverPendingCollabMessageOnPod(ctx.env.DB, 'msg-user-mismatch', 'srv-tgt')).toBe(false);

    ctx.serverShares.push({ server_id: 'srv-tgt', target_user_id: 'user-2', role: 'participant', expires_at: null });
    expect(await deliverPendingCollabMessageOnPod(ctx.env.DB, eligibleRow.id, 'srv-tgt')).toBe(true);
  });

  it('checks real DB session role/label before replyToSession, retries transient online delivery failure, and continues drain past maxPages', async () => {
    const ctx = makeCollabTestEnv();
    const now = Date.now();
    const tokSrc = registerServer(ctx, { id: 'srv-src', name: 'laptop', status: 'online', heartbeatAt: now });
    const tokTgt = registerServer(ctx, { id: 'srv-tgt', name: 'mac-mini', status: 'online', heartbeatAt: now });

    ctx.sessions.push(
      {
        server_id: 'srv-src',
        name: 'deck_codedeck_w1',
        project_name: 'codedeck',
        project_dir: '/Users/alice/codedeck',
        label: null,
        role: 'w1',
        agent_type: 'claude-code',
        state: 'idle',
        created_at: 1,
      },
      {
        server_id: 'srv-src',
        name: 'deck_codedeck_w2',
        project_name: 'codedeck',
        project_dir: '/Users/alice/codedeck',
        label: 'Helper',
        role: 'w2',
        agent_type: 'claude-code',
        state: 'idle',
        created_at: 2,
      },
      {
        server_id: 'srv-src',
        name: 'deck_codedeck_brain',
        project_name: 'codedeck',
        project_dir: '/Users/alice/codedeck',
        label: 'Codedeck Brain',
        role: 'brain',
        agent_type: 'claude-code',
        state: 'idle',
        created_at: 3,
      },
      {
        server_id: 'srv-tgt',
        name: 'deck_codedeck_brain',
        project_name: 'codedeck',
        project_dir: '/repo/codedeck',
        label: 'Target Brain',
        role: 'brain',
        agent_type: 'claude-code',
        state: 'idle',
        created_at: 4,
      },
    );

    const app = buildApp(ctx.env);
    const tgtConn = await attachMockDaemonBridge(ctx, 'srv-tgt', tokTgt);

    // 1) Unlabelled w1 source session checks real role/label and resolves replyToSession -> deck_codedeck_brain:
    const w1Res = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: daemonHeaders('srv-src', tokSrc),
      body: JSON.stringify({
        targetServer: 'srv-tgt',
        fromSession: 'deck_codedeck_w1',
        fromProject: 'codedeck',
        fromProjectRoot: '/Users/alice/codedeck',
        message: 'From unlabelled worker w1',
      }),
    });
    expect(w1Res.status).toBe(201);
    const w1Frame = tgtConn.sent.find(
      (f) => f.type === COLLAB_WS_MSG.DELIVER && (f as { message: { fromSession: string } }).message.fromSession === 'deck_codedeck_w1',
    ) as { message: { replyToSession?: string | null } } | undefined;
    expect(w1Frame?.message.replyToSession).toBe('deck_codedeck_brain');

    // Labelled w2 source session keeps its own name as replyToSession:
    const w2Res = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: daemonHeaders('srv-src', tokSrc),
      body: JSON.stringify({
        targetServer: 'srv-tgt',
        fromSession: 'deck_codedeck_w2',
        fromProject: 'codedeck',
        fromProjectRoot: '/Users/alice/codedeck',
        message: 'From labelled worker w2',
      }),
    });
    expect(w2Res.status).toBe(201);
    const w2Frame = tgtConn.sent.find(
      (f) => f.type === COLLAB_WS_MSG.DELIVER && (f as { message: { fromSession: string } }).message.fromSession === 'deck_codedeck_w2',
    ) as { message: { replyToSession?: string | null } } | undefined;
    expect(w2Frame?.message.replyToSession).toBe('deck_codedeck_w2');

    // 2) Transient online publishCollabNotify failure schedules server retry and recovers once publish/WS succeeds:
    tgtConn.close();
    setCollabDeliveryRetryDelaysForTests([20, 40]);
    const publishSpy = vi.spyOn(daemonPodRebalancer, 'publishCollabNotify')
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    const retrySendRes = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: daemonHeaders('srv-src', tokSrc),
      body: JSON.stringify({
        targetServer: 'srv-tgt',
        targetSession: 'deck_codedeck_brain',
        message: 'Recover after transient notify failure',
      }),
    });
    expect(retrySendRes.status).toBe(201);
    await vi.waitFor(() => {
      expect(publishSpy).toHaveBeenCalledTimes(2);
    }, { timeout: 2_000 });
    publishSpy.mockRestore();

    // 3) drainPendingCollabMessagesForServer continues asynchronously past capped page budget:
    ctx.messages.clear();
    const tgtConnCont = await attachMockDaemonBridge(ctx, 'srv-tgt', tokTgt);
    tgtConnCont.sent.length = 0;
    let monoTs = now;
    for (let i = 0; i < 3; i += 1) {
      monoTs += 10;
      ctx.messages.set(`msg-cont-${i}`, {
        id: `msg-cont-${i}`,
        user_id: 'user-1',
        correlation_id: `corr-cont-${i}`,
        reply_to_message_id: null,
        from_server_id: 'srv-src',
        from_server_name: 'laptop',
        from_session: 'deck_codedeck_brain',
        from_project: 'codedeck',
        reply_to_session: 'deck_codedeck_brain',
        to_server_id: 'srv-tgt',
        to_session: 'deck_codedeck_brain',
        to_project: 'codedeck',
        body: `cont-msg-${i}`,
        status: 'pending',
        idempotency_key: null,
        request_hash: null,
        created_at: monoTs,
        delivered_at: null,
        expires_at: monoTs + 60_000,
      });
    }
    const firstBatchCount = await drainPendingCollabMessagesForServer(ctx.env.DB, 'srv-tgt', undefined, monoTs + 1, 1, null, 1);
    expect(firstBatchCount).toBe(1);
    await vi.waitFor(() => {
      const bodies = tgtConnCont.sent
        .filter((f) => f.type === COLLAB_WS_MSG.DELIVER)
        .map((f) => (f as { message: { body: string } }).message.body);
      expect(bodies).toEqual(['cont-msg-0', 'cont-msg-1', 'cont-msg-2']);
    }, { timeout: 2_000 });

    // 4) Online missing-ACK watchdog + transient DB error recovery while staying connected:
    tgtConnCont.sent.length = 0;
    setCollabDeliveryRetryDelaysForTests([20, 40]);
    const origQueryOne = ctx.db.queryOne.bind(ctx.db);
    let failRetryReadOnce = true;
    const queryOneSpy = vi.spyOn(ctx.db, 'queryOne').mockImplementation(async (sql, params) => {
      if (failRetryReadOnce && sql.includes('FROM cross_server_collab_messages') && sql.includes('WHERE id = $1')) {
        failRetryReadOnce = false;
        throw new Error('transient DB pool error during retry lookup');
      }
      return origQueryOne(sql, params);
    });
    const onlineLossRes = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: daemonHeaders('srv-src', tokSrc),
      body: JSON.stringify({
        targetServer: 'srv-tgt',
        targetSession: 'deck_codedeck_brain',
        message: 'Recover missing online ACK while staying connected',
      }),
    });
    expect(onlineLossRes.status).toBe(201);
    const onlineLossJson = await onlineLossRes.json() as { status: string; messageId: string };
    expect(onlineLossJson.status).toBe('dispatched');

    // Initial push arrived (simulated daemon dropped it before ACK), transient DB read failed on first watchdog tick,
    // and second watchdog tick re-pushed while connected; emitting ACK settles the row:
    await vi.waitFor(() => {
      const deliverFrames = tgtConnCont.sent.filter(
        (f) => f.type === COLLAB_WS_MSG.DELIVER
          && (f as { message: { messageId: string } }).message.messageId === onlineLossJson.messageId,
      );
      expect(deliverFrames.length).toBeGreaterThanOrEqual(2);
    }, { timeout: 2_000 });
    expect(failRetryReadOnce).toBe(false);
    tgtConnCont.emitAck(onlineLossJson.messageId);
    await vi.waitFor(() => {
      expect(ctx.messages.get(onlineLossJson.messageId)?.status).toBe('delivered');
    }, { timeout: 2_000 });
    queryOneSpy.mockRestore();
  });

  it('serves GET /api/collab/session-history with unambiguous Brain resolution, sticky serverId check, and non-shared/controlled isolation', async () => {
    const ctx = makeCollabTestEnv();
    const now = Date.now();
    const tokSrc = registerServer(ctx, { id: 'srv-src', name: 'laptop', status: 'online', heartbeatAt: now });
    const tokTgt = registerServer(ctx, { id: 'srv-tgt', name: 'mac-mini', status: 'online', heartbeatAt: now });
    const tokShared = registerServer(ctx, { id: 'srv-shared', name: 'shared-box', status: 'online', heartbeatAt: now });
    const tokCtrl = registerServer(ctx, { id: 'srv-ctrl', name: 'ctrl-win', nodeRole: NODE_ROLE.CONTROLLED, heartbeatAt: now });
    const tokBob = registerServer(ctx, { id: 'srv-bob', name: 'bob-box', userId: 'user-2', heartbeatAt: now });
    registerServer(ctx, { id: 'srv-offline', name: 'offline-nas', status: 'offline', heartbeatAt: now - 3600_000 });

    ctx.serverShares.push({ server_id: 'srv-shared', expires_at: null });
    ctx.sessions.push(
      {
        server_id: 'srv-tgt',
        name: 'deck_codedeck_brain',
        project_name: 'codedeck',
        project_dir: '/repo/codedeck',
        label: 'Codedeck Brain',
        role: 'brain',
        agent_type: 'claude-code',
        state: 'idle',
        created_at: 1,
      },
      {
        server_id: 'srv-tgt',
        name: 'deck_sub_hidden',
        project_name: 'codedeck',
        project_dir: '/repo/codedeck',
        label: 'Subagent',
        role: 'worker',
        agent_type: 'codex',
        state: 'running',
        created_at: 2,
      },
      {
        server_id: 'srv-tgt',
        name: 'deck_codedeck_w1',
        project_name: 'codedeck',
        project_dir: '/repo/codedeck',
        label: null,
        role: 'w1',
        agent_type: 'codex',
        state: 'idle',
        created_at: 3,
      },
      {
        server_id: 'srv-bob',
        name: 'deck_bob_brain',
        project_name: 'codedeck',
        project_dir: '/bob/codedeck',
        label: 'Bob Brain',
        role: 'brain',
        agent_type: 'claude-code',
        state: 'idle',
        created_at: 4,
      },
      {
        server_id: 'srv-offline',
        name: 'deck_codedeck_brain',
        project_name: 'codedeck',
        project_dir: '/nas/codedeck',
        label: 'NAS Brain',
        role: 'brain',
        agent_type: 'claude-code',
        state: 'stopped',
        created_at: 5,
      },
    );

    const app = buildApp(ctx.env);
    const tgtConn = await attachMockDaemonBridge(ctx, 'srv-tgt', tokTgt);

    // Default kind=text, limit=20, auto-resolved unambiguous single Brain session:
    const reqPromise = app.request('/api/collab/session-history?targetServer=srv-tgt&serverId=srv-tgt', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    let rpcFrame: Record<string, unknown> | undefined;
    await vi.waitFor(() => {
      rpcFrame = tgtConn.sent.find((f) => f.type === COLLAB_WS_MSG.HISTORY_REQUEST);
      expect(rpcFrame).toBeDefined();
    }, { timeout: 2_000 });
    expect(rpcFrame).toMatchObject({
      type: COLLAB_WS_MSG.HISTORY_REQUEST,
      sessionName: 'deck_codedeck_brain',
      kind: 'text',
      limit: COLLAB_LIMITS.DEFAULT_HISTORY_LIMIT,
    });
    tgtConn.emitRaw({
      type: COLLAB_WS_MSG.HISTORY_RESPONSE,
      correlationId: rpcFrame!.correlationId,
      ok: true,
      kind: 'text',
      sessionName: 'deck_codedeck_brain',
      messages: [{ role: 'assistant', text: 'Build succeeded', ts: 100 }],
      truncated: false,
    });
    const okRes = await reqPromise;
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({
      ok: true,
      targetServerId: 'srv-tgt',
      targetServerName: 'mac-mini',
      sessionName: 'deck_codedeck_brain',
      kind: 'text',
      requested: 20,
      count: 1,
      messages: [{ role: 'assistant', text: 'Build succeeded', ts: 100 }],
    });

    // Reject internal deck_sub_* and unlabelled w1:
    for (const hidden of ['deck_sub_hidden', 'deck_codedeck_w1']) {
      const res = await app.request(
        `/api/collab/session-history?targetServer=srv-tgt&targetSession=${encodeURIComponent(hidden)}`,
        { headers: daemonHeaders('srv-src', tokSrc) },
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ error: COLLAB_ERRORS.SESSION_NOT_FOUND });
    }

    // Multiple Brain sessions without targetSession -> 409 ambiguous with candidates:
    ctx.sessions.push({
      server_id: 'srv-tgt',
      name: 'deck_other_brain',
      project_name: 'other',
      project_dir: '/repo/other',
      label: 'Other Brain',
      role: 'brain',
      agent_type: 'claude-code',
      state: 'idle',
      created_at: 5,
    });
    const ambigRes = await app.request('/api/collab/session-history?targetServer=srv-tgt', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    expect(ambigRes.status).toBe(409);
    const ambigBody = await ambigRes.json() as {
      error: string;
      candidates: Array<{ name: string; projectName: string; projectDir: string }>;
    };
    expect(ambigBody.error).toBe(COLLAB_ERRORS.SESSION_AMBIGUOUS);
    expect(ambigBody.candidates).toEqual([
      { name: 'deck_codedeck_brain', projectName: 'codedeck', projectDir: '/repo/codedeck' },
      { name: 'deck_other_brain', projectName: 'other', projectDir: '/repo/other' },
    ]);

    // Explicit targetSession + kind=summary & kind=tool succeed cleanly:
    tgtConn.sent.length = 0;
    const summaryPromise = app.request(
      '/api/collab/session-history?targetServer=srv-tgt&targetSession=deck_other_brain&kind=summary&limit=5',
      { headers: daemonHeaders('srv-src', tokSrc) },
    );
    let summaryFrame: Record<string, unknown> | undefined;
    await vi.waitFor(() => {
      summaryFrame = tgtConn.sent.find((f) => f.type === COLLAB_WS_MSG.HISTORY_REQUEST);
      expect(summaryFrame).toBeDefined();
    }, { timeout: 2_000 });
    expect(summaryFrame).toMatchObject({ sessionName: 'deck_other_brain', kind: 'summary', limit: 5 });
    tgtConn.emitRaw({
      type: COLLAB_WS_MSG.HISTORY_RESPONSE,
      correlationId: summaryFrame!.correlationId,
      ok: true,
      kind: 'summary',
      sessionName: 'deck_other_brain',
      items: [{ turnId: 't1', summary: 'Checked deployment', ts: 200 }],
      truncated: false,
    });
    const summaryRes = await summaryPromise;
    expect(summaryRes.status).toBe(200);
    expect(await summaryRes.json()).toMatchObject({
      kind: 'summary',
      items: [{ turnId: 't1', summary: 'Checked deployment', ts: 200 }],
    });

    // Reject sticky serverId mismatch:
    const mismatchRes = await app.request('/api/collab/session-history?targetServer=srv-tgt&serverId=srv-wrong', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    expect(mismatchRes.status).toBe(400);

    // Owner may read their own shared server, while unauthorized viewer/sub_session_shares/controlled/other users are refused:
    tgtConn.sent.length = 0;
    const offlineSharedResPromise = app.request('/api/collab/session-history?targetServer=srv-tgt&targetSession=deck_codedeck_brain', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    let ownerShareFrame: Record<string, unknown> | undefined;
    await vi.waitFor(() => {
      ownerShareFrame = tgtConn.sent.find((f) => f.type === COLLAB_WS_MSG.HISTORY_REQUEST);
      expect(ownerShareFrame).toBeDefined();
    }, { timeout: 2_000 });
    tgtConn.emitRaw({
      type: COLLAB_WS_MSG.HISTORY_RESPONSE,
      correlationId: ownerShareFrame!.correlationId,
      ok: true,
      kind: 'text',
      sessionName: 'deck_codedeck_brain',
      messages: [{ role: 'assistant', text: 'Owner ok on shared', ts: 300 }],
      truncated: false,
    });
    expect((await offlineSharedResPromise).status).toBe(200);
    ctx.serverShares.push({ server_id: 'srv-tgt', target_user_id: 'user-2', role: 'viewer', expires_at: null });
    ctx.sessions.push({
      server_id: 'srv-src',
      name: 'deck_codedeck_brain',
      project_name: 'codedeck',
      project_dir: '/repo/codedeck',
      label: 'Brain',
      role: 'brain',
      agent_type: 'claude-code',
      state: 'idle',
      created_at: 1,
    });
    const viewerAuth = await issueSharedMachineAuthorityForSession(ctx.env.DB, {
      actorUserId: 'user-2',
      sourceServerId: 'srv-src',
      sessionName: 'deck_codedeck_brain',
      shareTarget: { kind: 'main', serverId: 'srv-src', sessionName: 'deck_codedeck_brain' },
      actionId: 'act-viewer-test',
    });
    // Wait: user-2 needs a participant share on srv-src to even hold a valid participant authority on srv-src!
    ctx.sessionShares.push({ server_id: 'srv-src', session_name: 'deck_codedeck_brain', target_user_id: 'user-2', role: 'participant', expires_at: null });
    const partOnSrcAuth = await issueSharedMachineAuthorityForSession(ctx.env.DB, {
      actorUserId: 'user-2',
      sourceServerId: 'srv-src',
      sessionName: 'deck_codedeck_brain',
      shareTarget: { kind: 'main', serverId: 'srv-src', sessionName: 'deck_codedeck_brain' },
      actionId: 'act-viewer-test-2',
    });
    expect(viewerAuth).toBeTruthy();
    expect(partOnSrcAuth).toBeTruthy();
    // Viewer-only token minted before share check is still rejected fail-closed at verification time (403):
    expect((await app.request('/api/collab/session-history?targetServer=srv-tgt', {
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: viewerAuth! },
    })).status).toBe(403);
    expect((await app.request('/api/collab/session-history?targetServer=srv-tgt', {
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: partOnSrcAuth! },
    })).status).toBe(403);
    ctx.sessionShares.pop();
    ctx.serverShares.pop();

    // Reject shared source lacking authority/CLI control, controlled nodes, other users, and offline targets:
    expect((await app.request('/api/collab/session-history?targetServer=srv-tgt', { headers: daemonHeaders('srv-shared', tokShared) })).status).toBe(403);
    expect((await app.request('/api/collab/session-history?targetServer=srv-tgt', { headers: daemonHeaders('srv-ctrl', tokCtrl) })).status).toBe(403);
    expect((await app.request('/api/collab/session-history?targetServer=srv-ctrl', { headers: daemonHeaders('srv-src', tokSrc) })).status).toBe(403);
    expect((await app.request('/api/collab/session-history?targetServer=srv-bob', { headers: daemonHeaders('srv-src', tokSrc) })).status).toBe(404);
    expect((await app.request('/api/collab/session-history?targetServer=srv-offline', { headers: daemonHeaders('srv-src', tokSrc) })).status).toBe(503);
    void tokBob;
  });

  it('fences collab history RPC against correlation spoofing, controlled nodes, stale generations, disconnects, oversized frames, and timeouts', async () => {
    const ctx = makeCollabTestEnv();
    const now = Date.now();
    const tokSrc = registerServer(ctx, { id: 'srv-src', name: 'laptop', status: 'online', heartbeatAt: now });
    const tokTgt = registerServer(ctx, { id: 'srv-tgt', name: 'mac-mini', status: 'online', heartbeatAt: now });
    const tokOther = registerServer(ctx, { id: 'srv-other', name: 'other-box', status: 'online', heartbeatAt: now });
    const tokCtrl = registerServer(ctx, { id: 'srv-ctrl', name: 'ctrl-box', nodeRole: NODE_ROLE.CONTROLLED, status: 'online', heartbeatAt: now });

    ctx.sessions.push({
      server_id: 'srv-tgt',
      name: 'deck_codedeck_brain',
      project_name: 'codedeck',
      project_dir: '/repo/codedeck',
      label: 'Brain',
      role: 'brain',
      agent_type: 'claude-code',
      state: 'idle',
      created_at: 1,
    });

    const app = buildApp(ctx.env);

    // 1) Offline target -> 503 and attaching WS afterward never delivers stale RPC:
    const offlineRes = await app.request('/api/collab/session-history?targetServer=srv-tgt&targetSession=deck_codedeck_brain', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    expect(offlineRes.status).toBe(503);
    expect(await offlineRes.json()).toMatchObject({ error: COLLAB_ERRORS.TARGET_OFFLINE });

    const tgtConn = await attachMockDaemonBridge(ctx, 'srv-tgt', tokTgt);
    const otherConn = await attachMockDaemonBridge(ctx, 'srv-other', tokOther);
    const ctrlConn = await attachMockDaemonBridge(ctx, 'srv-ctrl', tokCtrl);
    expect(tgtConn.sent.some((f) => f.type === COLLAB_WS_MSG.HISTORY_REQUEST)).toBe(false);

    // 2) Cross-server spoofing, controlled-node spoofing, and oversized frame are dropped; genuine reply resolves:
    const beforeDropped = collabHistoryRegistryStats().droppedResponses;
    const spoofPromise = app.request('/api/collab/session-history?targetServer=srv-tgt&targetSession=deck_codedeck_brain', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    let corrId = '';
    await vi.waitFor(() => {
      const req = tgtConn.sent.find((f) => f.type === COLLAB_WS_MSG.HISTORY_REQUEST);
      expect(req).toBeDefined();
      corrId = String(req!.correlationId);
    }, { timeout: 2_000 });

    otherConn.emitRaw({
      type: COLLAB_WS_MSG.HISTORY_RESPONSE,
      correlationId: corrId,
      ok: true,
      kind: 'text',
      sessionName: 'deck_codedeck_brain',
      messages: [{ role: 'assistant', text: 'SPOOFED_OTHER', ts: 1 }],
    });
    ctrlConn.emitRaw({
      type: COLLAB_WS_MSG.HISTORY_RESPONSE,
      correlationId: corrId,
      ok: true,
      kind: 'text',
      sessionName: 'deck_codedeck_brain',
      messages: [{ role: 'assistant', text: 'SPOOFED_CTRL', ts: 1 }],
    });
    tgtConn.emitRaw({
      type: COLLAB_WS_MSG.HISTORY_RESPONSE,
      correlationId: corrId,
      ok: true,
      kind: 'text',
      sessionName: 'deck_codedeck_brain',
      messages: [{ role: 'assistant', text: 'x'.repeat(COLLAB_LIMITS.MAX_HISTORY_WIRE_BYTES + 1024), ts: 1 }],
    });
    await new Promise((r) => setImmediate(r));
    expect(collabHistoryRegistryStats().droppedResponses).toBeGreaterThan(beforeDropped);
    expect(collabHistoryRegistryStats().inFlight).toBe(1);

    tgtConn.emitRaw({
      type: COLLAB_WS_MSG.HISTORY_RESPONSE,
      correlationId: corrId,
      ok: true,
      kind: 'text',
      sessionName: 'deck_codedeck_brain',
      messages: [{ role: 'assistant', text: 'AUTHENTIC', ts: 2 }],
      truncated: false,
    });
    const spoofRes = await spoofPromise;
    expect(spoofRes.status).toBe(200);
    expect(await spoofRes.json()).toMatchObject({ messages: [{ role: 'assistant', text: 'AUTHENTIC', ts: 2 }] });

    // 3) Disconnect / new generation abandons in-flight RPC immediately as 503 and ignores stale-generation response:
    tgtConn.sent.length = 0;
    const genPromise = app.request('/api/collab/session-history?targetServer=srv-tgt&targetSession=deck_codedeck_brain', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    let genCorrId = '';
    await vi.waitFor(() => {
      const req = tgtConn.sent.find((f) => f.type === COLLAB_WS_MSG.HISTORY_REQUEST);
      expect(req).toBeDefined();
      genCorrId = String(req!.correlationId);
    }, { timeout: 2_000 });
    const droppedBeforeGen = collabHistoryRegistryStats().droppedResponses;
    const tgtConnGen2 = await attachMockDaemonBridge(ctx, 'srv-tgt', tokTgt);
    const genRes = await genPromise;
    expect(genRes.status).toBe(503);
    tgtConn.emitRaw({
      type: COLLAB_WS_MSG.HISTORY_RESPONSE,
      correlationId: genCorrId,
      ok: true,
      kind: 'text',
      sessionName: 'deck_codedeck_brain',
      messages: [{ role: 'assistant', text: 'STALE_GEN', ts: 3 }],
    });
    await new Promise((r) => setImmediate(r));
    expect(collabHistoryRegistryStats().droppedResponses).toBeGreaterThanOrEqual(droppedBeforeGen);
    void tgtConnGen2;

    // 4) RPC timeout -> 504 collab_timeout:
    setCollabHistoryTimeoutForTests(25);
    const timeoutRes = await app.request('/api/collab/session-history?targetServer=srv-tgt&targetSession=deck_codedeck_brain', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    expect(timeoutRes.status).toBe(504);
    expect(await timeoutRes.json()).toMatchObject({ error: COLLAB_ERRORS.TIMEOUT });
  });

  it('re-checks private eligibility on both source and target after async RPC wait before releasing history', async () => {
    const ctx = makeCollabTestEnv();
    const now = Date.now();
    const tokSrc = registerServer(ctx, { id: 'srv-src', name: 'laptop', status: 'online', heartbeatAt: now });
    const tokTgt = registerServer(ctx, { id: 'srv-tgt', name: 'mac-mini', status: 'online', heartbeatAt: now });
    ctx.sessions.push({
      server_id: 'srv-tgt',
      name: 'deck_codedeck_brain',
      project_name: 'codedeck',
      project_dir: '/repo/codedeck',
      label: 'Brain',
      role: 'brain',
      agent_type: 'claude-code',
      state: 'idle',
      created_at: 1,
    });
    const app = buildApp(ctx.env);
    const tgtConn = await attachMockDaemonBridge(ctx, 'srv-tgt', tokTgt);

    // Case A: participant share on target is downgraded/revoked while history RPC is in flight -> 403, history withheld:
    ctx.sessions.push({
      server_id: 'srv-src',
      name: 'deck_codedeck_brain',
      project_name: 'codedeck',
      project_dir: '/repo/codedeck',
      label: 'Brain',
      role: 'brain',
      agent_type: 'claude-code',
      state: 'idle',
      created_at: 1,
    });
    ctx.serverShares.push({ server_id: 'srv-src', target_user_id: 'user-2', role: 'participant', expires_at: null });
    ctx.serverShares.push({ server_id: 'srv-tgt', target_user_id: 'user-2', role: 'participant', expires_at: null });
    const partHistAuth = await issueSharedMachineAuthorityForSession(ctx.env.DB, {
      actorUserId: 'user-2',
      sourceServerId: 'srv-src',
      sessionName: 'deck_codedeck_brain',
      shareTarget: { kind: 'server', serverId: 'srv-src' },
      actionId: 'act-hist-inflight',
    });
    const tgtSharePromise = app.request('/api/collab/session-history?targetServerId=srv-tgt&serverId=srv-tgt', {
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: partHistAuth! },
    });
    let frameA: Record<string, unknown> | undefined;
    await vi.waitFor(() => {
      frameA = tgtConn.sent.find((f) => f.type === COLLAB_WS_MSG.HISTORY_REQUEST);
      expect(frameA).toBeDefined();
    }, { timeout: 2_000 });
    ctx.sessionShares.push({ server_id: 'srv-tgt', session_name: 'deck_codedeck_brain', target_user_id: 'user-2', role: 'viewer', expires_at: null });
    ctx.serverShares.splice(
      ctx.serverShares.findIndex((s) => s.server_id === 'srv-tgt' && s.target_user_id === 'user-2'),
      1,
    );
    tgtConn.emitRaw({
      type: COLLAB_WS_MSG.HISTORY_RESPONSE,
      correlationId: frameA!.correlationId,
      ok: true,
      kind: 'text',
      sessionName: 'deck_codedeck_brain',
      messages: [{ role: 'assistant', text: 'MUST_NOT_LEAK_TARGET_SHARED', ts: 10 }],
    });
    const tgtShareRes = await tgtSharePromise;
    expect(tgtShareRes.status).toBe(403);
    const tgtShareText = await tgtShareRes.text();
    expect(tgtShareText).toContain(COLLAB_ERRORS.PARTICIPANT_FORBIDDEN);
    expect(tgtShareText).not.toContain('MUST_NOT_LEAK_TARGET_SHARED');
    ctx.serverShares.length = 0;
    ctx.sessionShares.length = 0;

    // Case B: source server becomes shared while history RPC is in flight -> 403, history withheld:
    tgtConn.sent.length = 0;
    const srcSharePromise = app.request('/api/collab/session-history?targetServerId=srv-tgt&serverId=srv-tgt', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    let frameB: Record<string, unknown> | undefined;
    await vi.waitFor(() => {
      frameB = tgtConn.sent.find((f) => f.type === COLLAB_WS_MSG.HISTORY_REQUEST);
      expect(frameB).toBeDefined();
    }, { timeout: 2_000 });
    ctx.sessionShares.push({ server_id: 'srv-src', expires_at: null });
    tgtConn.emitRaw({
      type: COLLAB_WS_MSG.HISTORY_RESPONSE,
      correlationId: frameB!.correlationId,
      ok: true,
      kind: 'text',
      sessionName: 'deck_codedeck_brain',
      messages: [{ role: 'assistant', text: 'MUST_NOT_LEAK_SOURCE_SHARED', ts: 11 }],
    });
    const srcShareRes = await srcSharePromise;
    expect(srcShareRes.status).toBe(403);
    const srcShareText = await srcShareRes.text();
    expect(srcShareText).toContain(COLLAB_ERRORS.SOURCE_SHARED_BLOCKED);
    expect(srcShareText).not.toContain('MUST_NOT_LEAK_SOURCE_SHARED');
    ctx.sessionShares.length = 0;

    // Case C: target server transitions to controlled while RPC is in flight -> 403, history withheld:
    tgtConn.sent.length = 0;
    const ctrlPromise = app.request('/api/collab/session-history?targetServerId=srv-tgt&serverId=srv-tgt', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    let frameC: Record<string, unknown> | undefined;
    await vi.waitFor(() => {
      frameC = tgtConn.sent.find((f) => f.type === COLLAB_WS_MSG.HISTORY_REQUEST);
      expect(frameC).toBeDefined();
    }, { timeout: 2_000 });
    ctx.servers.get('srv-tgt')!.node_role = NODE_ROLE.CONTROLLED;
    tgtConn.emitRaw({
      type: COLLAB_WS_MSG.HISTORY_RESPONSE,
      correlationId: frameC!.correlationId,
      ok: true,
      kind: 'text',
      sessionName: 'deck_codedeck_brain',
      messages: [{ role: 'assistant', text: 'MUST_NOT_LEAK_CONTROLLED', ts: 12 }],
    });
    const ctrlRes = await ctrlPromise;
    expect(ctrlRes.status).toBe(403);
    const ctrlText = await ctrlRes.text();
    expect(ctrlText).toContain(COLLAB_ERRORS.CONTROLLED_BLOCKED);
    expect(ctrlText).not.toContain('MUST_NOT_LEAK_CONTROLLED');
  });

  it('supports targetServerId as an independent target across duplicate server names on /session-history and /messages', async () => {
    const ctx = makeCollabTestEnv();
    const now = Date.now();
    const tokSrc = registerServer(ctx, { id: 'srv-src', name: 'laptop', status: 'online', heartbeatAt: now });
    const tokDup1 = registerServer(ctx, { id: 'srv-dup-1', name: 'mac-mini', status: 'online', heartbeatAt: now });
    const tokDup2 = registerServer(ctx, { id: 'srv-dup-2', name: 'mac-mini', status: 'online', heartbeatAt: now });
    ctx.sessions.push(
      {
        server_id: 'srv-dup-1',
        name: 'deck_codedeck_brain',
        project_name: 'codedeck',
        project_dir: '/repo/codedeck',
        label: 'Mini 1',
        role: 'brain',
        agent_type: 'claude-code',
        state: 'idle',
        created_at: 1,
      },
      {
        server_id: 'srv-dup-2',
        name: 'deck_codedeck_brain',
        project_name: 'codedeck',
        project_dir: '/repo/codedeck',
        label: 'Mini 2',
        role: 'brain',
        agent_type: 'claude-code',
        state: 'idle',
        created_at: 2,
      },
    );
    const app = buildApp(ctx.env);
    await attachMockDaemonBridge(ctx, 'srv-dup-1', tokDup1);
    const conn2 = await attachMockDaemonBridge(ctx, 'srv-dup-2', tokDup2);

    // 1. Name-only query still rejects ambiguity with 409:
    const nameOnlyRes = await app.request('/api/collab/session-history?targetServer=mac-mini', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    expect(nameOnlyRes.status).toBe(409);
    expect(await nameOnlyRes.json()).toMatchObject({ error: COLLAB_ERRORS.TARGET_AMBIGUOUS });

    // 2. ID-only query succeeds against srv-dup-2 without targetServer:
    const idOnlyPromise = app.request('/api/collab/session-history?targetServerId=srv-dup-2&serverId=srv-dup-2', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    let fId: Record<string, unknown> | undefined;
    await vi.waitFor(() => {
      fId = conn2.sent.find((f) => f.type === COLLAB_WS_MSG.HISTORY_REQUEST);
      expect(fId).toBeDefined();
    }, { timeout: 2_000 });
    conn2.emitRaw({
      type: COLLAB_WS_MSG.HISTORY_RESPONSE,
      correlationId: fId!.correlationId,
      ok: true,
      kind: 'text',
      sessionName: 'deck_codedeck_brain',
      messages: [{ role: 'assistant', text: 'from dup-2 id-only', ts: 21 }],
    });
    const idOnlyRes = await idOnlyPromise;
    expect(idOnlyRes.status).toBe(200);
    expect(await idOnlyRes.json()).toMatchObject({
      targetServerId: 'srv-dup-2',
      messages: [{ role: 'assistant', text: 'from dup-2 id-only', ts: 21 }],
    });

    // 3. Duplicate name + matching explicit targetServerId disambiguates to srv-dup-2 (not 409):
    conn2.sent.length = 0;
    const bothPromise = app.request('/api/collab/session-history?targetServer=mac-mini&targetServerId=srv-dup-2&serverId=srv-dup-2', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    let fBoth: Record<string, unknown> | undefined;
    await vi.waitFor(() => {
      fBoth = conn2.sent.find((f) => f.type === COLLAB_WS_MSG.HISTORY_REQUEST);
      expect(fBoth).toBeDefined();
    }, { timeout: 2_000 });
    conn2.emitRaw({
      type: COLLAB_WS_MSG.HISTORY_RESPONSE,
      correlationId: fBoth!.correlationId,
      ok: true,
      kind: 'text',
      sessionName: 'deck_codedeck_brain',
      messages: [{ role: 'assistant', text: 'from dup-2 both', ts: 22 }],
    });
    const bothRes = await bothPromise;
    expect(bothRes.status).toBe(200);
    expect(await bothRes.json()).toMatchObject({ targetServerId: 'srv-dup-2' });

    // 4. Mismatched targetServer + targetServerId rejects with 400:
    const badNameRes = await app.request('/api/collab/session-history?targetServer=wrong-name&targetServerId=srv-dup-2&serverId=srv-dup-2', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    expect(badNameRes.status).toBe(400);

    // 5. Same disambiguation works for POST /api/collab/messages:
    const msgRes = await app.request('/api/collab/messages?serverId=srv-dup-2', {
      method: 'POST',
      headers: daemonHeaders('srv-src', tokSrc),
      body: JSON.stringify({ targetServer: 'mac-mini', targetServerId: 'srv-dup-2', message: 'hello dup 2' }),
    });
    expect(msgRes.status).toBe(201);
    expect(await msgRes.json()).toMatchObject({ toServerId: 'srv-dup-2' });
  });

  it('defines idempotent 150_sessions_quota_metadata.sql columns on sessions and sub_sessions', () => {
    const sqlPath = resolve(__dirname, '../src/db/migrations/150_sessions_quota_metadata.sql');
    const sql = readFileSync(sqlPath, 'utf8');
    expect(sql).toContain('ALTER TABLE sessions');
    expect(sql).toContain('ALTER TABLE sub_sessions');
    for (const col of ['quota_label TEXT', 'quota_usage_label TEXT', 'quota_meta JSONB', 'quota_updated_at BIGINT']) {
      expect(sql).toContain(`ADD COLUMN IF NOT EXISTS ${col}`);
    }
  });

  it('throttles WsBridge quota persistence to PG and serves multi-pod 5h/7d selfServer and peer quota summaries while enforcing share/account isolation', async () => {
    const ctx = makeCollabTestEnv();
    const now = Date.now();
    const tokSrc = registerServer(ctx, { id: 'srv-k1', name: 'k1-srv', status: 'online', heartbeatAt: now });
    const tokMini = registerServer(ctx, { id: 'srv-mini', name: 'mini', status: 'online', heartbeatAt: now });
    registerServer(ctx, { id: 'srv-shared', name: 'shared-box', status: 'online', heartbeatAt: now });
    registerServer(ctx, { id: 'srv-other', name: 'bob-box', userId: 'user-2', status: 'online', heartbeatAt: now });
    ctx.serverShares.push({ server_id: 'srv-shared', expires_at: null });

    ctx.sessions.push(
      {
        server_id: 'srv-k1',
        name: 'deck_imcodes_brain',
        project_name: 'imcodes',
        project_dir: '/home/k1/codedeck',
        label: 'Brain',
        role: 'brain',
        agent_type: 'agy-sdk',
        state: 'idle',
        created_at: 1,
      },
      {
        server_id: 'srv-mini',
        name: 'deck_imcodes_brain',
        project_name: 'imcodes',
        project_dir: '/Users/mini/imcodes',
        label: 'Mini Brain',
        role: 'brain',
        agent_type: 'claude-code-sdk',
        state: 'idle',
        created_at: 2,
      },
      {
        server_id: 'srv-shared',
        name: 'deck_imcodes_brain',
        project_name: 'imcodes',
        project_dir: '/srv/shared/imcodes',
        label: 'Shared Secret',
        role: 'brain',
        agent_type: 'codex-sdk',
        state: 'idle',
        quota_label: '7d 99%',
        quota_meta: { primary: { usedPercent: 99, windowDurationMins: 10080 } },
        quota_updated_at: now,
        created_at: 3,
      },
      {
        server_id: 'srv-other',
        name: 'deck_imcodes_brain',
        project_name: 'imcodes',
        project_dir: '/srv/bob/imcodes',
        label: 'Bob Secret',
        role: 'brain',
        agent_type: 'codex-sdk',
        state: 'idle',
        quota_label: '7d 88%',
        quota_meta: { primary: { usedPercent: 88, windowDurationMins: 10080 } },
        quota_updated_at: now,
        created_at: 4,
      },
    );

    const k1Conn = await attachMockDaemonBridge(ctx, 'srv-k1', tokSrc);
    const miniConn = await attachMockDaemonBridge(ctx, 'srv-mini', tokMini);

    const nowSec = Math.floor(now / 1000);
    const resetGemini7d = nowSec + 5 * 86_400;
    const resetClaude7d = nowSec + 6 * 86_400;
    const resetCodex7d = nowSec + 4 * 86_400;
    const resetMini7d = nowSec + 3 * 86_400;
    const k1SessionList = {
      type: 'session_list',
      sessions: [
        {
          name: 'deck_imcodes_brain',
          state: 'idle',
          project: 'imcodes',
          agentType: 'agy-sdk',
          quotaLabel: 'Gemini 5h 1% · 7d 6.13% | Claude/GPT 5h 22% · 7d 31%',
          quotaUsageLabel: '1/5',
          quotaMeta: {
            groups: [
              {
                id: 'gemini',
                label: 'Gemini',
                primary: { usedPercent: 1, windowDurationMins: 300 },
                secondary: { usedPercent: 6.13, windowDurationMins: 10080, resetsAt: resetGemini7d },
              },
              {
                id: 'claude-gpt',
                label: 'Claude/GPT',
                primary: { usedPercent: 22, windowDurationMins: 300 },
                secondary: { usedPercent: 31, windowDurationMins: 10080, resetsAt: resetClaude7d },
              },
            ],
            internalSecret: 'should-be-stripped',
          },
        },
        {
          // Incognito session MUST NOT be persisted to DB
          name: 'deck_incognito_brain',
          state: 'idle',
          project: 'imcodes',
          agentType: 'codex-sdk',
          incognito: true,
          quotaLabel: '7d 50%',
          quotaMeta: { primary: { usedPercent: 50, windowDurationMins: 10080 } },
        },
      ],
    };

    // Emit identical session_list twice -> only 1 PG write due to change/throttle guard
    k1Conn.emitRaw(k1SessionList);
    await vi.waitFor(() => {
      expect(ctx.quotaDbWrites.filter((w) => w.table === 'sessions' && w.serverId === 'srv-k1')).toHaveLength(1);
    });
    k1Conn.emitRaw(k1SessionList);
    await new Promise((r) => setTimeout(r, 30));
    expect(ctx.quotaDbWrites.filter((w) => w.table === 'sessions' && w.serverId === 'srv-k1')).toHaveLength(1);

    // Emit subsession.sync for k1 Codex worker + closed/clone rows that must NOT enter quota summary
    k1Conn.emitRaw({
      type: 'subsession.sync',
      id: 'cx1',
      sessionType: 'codex-sdk',
      parentSession: 'deck_imcodes_brain',
      cwd: '/home/k1/codedeck',
      quotaLabel: '7d 21%',
      quotaUsageLabel: '3/5',
      quotaMeta: { primary: { usedPercent: 21, windowDurationMins: 10080, resetsAt: resetCodex7d } },
    });
    await vi.waitFor(() => {
      expect(ctx.quotaDbWrites.filter((w) => w.table === 'sub_sessions' && w.serverId === 'srv-k1')).toHaveLength(1);
    });
    // Repeat unchanged subsession.sync -> 0 additional quota writes
    k1Conn.emitRaw({
      type: 'subsession.sync',
      id: 'cx1',
      sessionType: 'codex-sdk',
      parentSession: 'deck_imcodes_brain',
      cwd: '/home/k1/codedeck',
      quotaLabel: '7d 21%',
      quotaUsageLabel: '3/5',
      quotaMeta: { primary: { usedPercent: 21, windowDurationMins: 10080, resetsAt: resetCodex7d } },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(ctx.quotaDbWrites.filter((w) => w.table === 'sub_sessions' && w.serverId === 'srv-k1')).toHaveLength(1);

    // Batch subsession.sync_batch updates quota on change without rewriting unchanged entries
    k1Conn.emitRaw({
      type: 'subsession.sync.batch',
      items: [
        {
          id: 'cx1',
          sessionType: 'codex-sdk',
          parentSession: 'deck_imcodes_brain',
          cwd: '/home/k1/codedeck',
          quotaLabel: '7d 23%',
          quotaUsageLabel: '3/5',
          quotaMeta: { primary: { usedPercent: 23, windowDurationMins: 10080, resetsAt: resetCodex7d } },
        },
      ],
    });
    await vi.waitFor(() => {
      expect(ctx.quotaDbWrites.filter((w) => w.table === 'sub_sessions' && w.serverId === 'srv-k1')).toHaveLength(2);
    });
    // Revert cx1 back to 21% cleanly for subsequent assertions, or expect 23% below:
    expect(ctx.subSessions.find((s) => s.id === 'cx1')?.quota_label).toBe('7d 23%');

    // Mini reports claude-code-sdk on Pod A
    miniConn.emitRaw({
      type: 'session_list',
      sessions: [
        {
          name: 'deck_imcodes_brain',
          state: 'idle',
          project: 'imcodes',
          agentType: 'claude-code-sdk',
          quotaLabel: '5h 8% · 7d 4.5%',
          quotaMeta: {
            primary: { usedPercent: 8, windowDurationMins: 300 },
            secondary: { usedPercent: 4.5, windowDurationMins: 10080, resetsAt: resetMini7d },
          },
        },
      ],
    });
    await vi.waitFor(() => {
      expect(ctx.quotaDbWrites.some((w) => w.table === 'sessions' && w.serverId === 'srv-mini')).toBe(true);
    });

    // Also add closed sub-session and execution-clone sub-session on k1 that must NOT pollute quotaSummary
    ctx.subSessions.push(
      {
        id: 'closed-sub',
        server_id: 'srv-k1',
        name: 'deck_sub_closed-sub',
        type: 'codex-sdk',
        parent_session: 'deck_imcodes_brain',
        closed_at: now - 100,
        quota_label: '7d 99%',
        quota_meta: { primary: { usedPercent: 99, windowDurationMins: 10080 } },
        quota_updated_at: now + 10_000,
      },
      {
        id: 'clone-sub',
        server_id: 'srv-k1',
        name: 'deck_sub_clone-sub',
        type: 'codex-sdk',
        parent_session: 'deck_imcodes_brain',
        closed_at: null,
        execution_clone_metadata: { kind: 'execution_clone', parentRunId: 'run-1' },
        quota_label: '7d 97%',
        quota_meta: { primary: { usedPercent: 97, windowDurationMins: 10080 } },
        quota_updated_at: now + 10_000,
      },
    );

    // Simulate Pod B serving GET /api/collab/targets with ZERO WsBridge instances in memory!
    WsBridge.disposeAll();
    const app = buildApp(ctx.env);
    const res = await app.request('/api/collab/targets?callerProject=imcodes', {
      headers: daemonHeaders('srv-k1', tokSrc),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      ok: boolean;
      selfServer: {
        serverId: string;
        serverName: string;
        quotaSummary: { providers: Array<Record<string, unknown>> };
      };
      servers: Array<{
        serverId: string;
        serverName: string;
        quotaSummary: { providers: Array<Record<string, unknown>> };
        sessions: Array<Record<string, unknown>>;
      }>;
    };

    expect(body.selfServer.serverId).toBe('srv-k1');
    expect(body.selfServer.serverName).toBe('k1-srv');
    expect(body.selfServer.quotaSummary.providers).toEqual([
      expect.objectContaining({
        agentType: 'agy-sdk',
        groupId: 'claude-gpt',
        fiveHourUsedPercent: 22,
        sevenDayUsedPercent: 31,
      }),
      expect.objectContaining({
        agentType: 'agy-sdk',
        groupId: 'gemini',
        fiveHourUsedPercent: 1,
        sevenDayUsedPercent: 6.13,
      }),
      expect.objectContaining({
        agentType: 'codex-sdk',
        fiveHourUsedPercent: null,
        sevenDayUsedPercent: 23,
      }),
    ]);
    // Owner sees their own servers (including shared srv-shared), and NEVER sees other users' unshared servers (srv-bob):
    expect(body.servers.map((s) => s.serverId)).toEqual(['srv-mini', 'srv-shared']);
    expect(body.servers[0]!.quotaSummary.providers).toEqual([
      expect.objectContaining({
        agentType: 'claude-code-sdk',
        fiveHourUsedPercent: 8,
        sevenDayUsedPercent: 4.5,
      }),
    ]);
    expect(body.servers[0]!.sessions[0]).toMatchObject({
      name: 'deck_imcodes_brain',
      quotaLabel: '5h 8% · 7d 4.5%',
      quotaMeta: {
        primary: { usedPercent: 8, windowDurationMins: 300 },
        secondary: { usedPercent: 4.5, windowDurationMins: 10080, resetsAt: resetMini7d },
      },
    });
  });

  it('ignores expired quotaMeta from older reconnecting daemons so quota_updated_at is not stamped NOW and fresher DB rows survive', async () => {
    const ctx = makeCollabTestEnv();
    const now = Date.now();
    const nowSec = Math.floor(now / 1000);
    const activeReset = nowSec + 5 * 86_400;
    const expiredReset = nowSec - 42 * 86_400;
    const tok = registerServer(ctx, { id: 'srv-stale', name: 'stale-srv', status: 'online', heartbeatAt: now });
    ctx.sessions.push(
      {
        server_id: 'srv-stale',
        name: 'deck_stale_active',
        project_name: 'imcodes',
        project_dir: '/home/k/codedeck',
        label: 'Active',
        role: 'brain',
        agent_type: 'codex-sdk',
        state: 'idle',
        created_at: now - 10_000,
        quota_label: '7d 33%',
        quota_usage_label: null,
        quota_meta: { primary: { usedPercent: 33, windowDurationMins: 10_080, resetsAt: activeReset } },
        quota_updated_at: now - 5_000,
      },
      {
        server_id: 'srv-stale',
        name: 'deck_stale_expired_db',
        project_name: 'imcodes',
        project_dir: '/home/k/codedeck',
        label: 'Expired',
        role: 'w1',
        agent_type: 'claude-code-sdk',
        state: 'idle',
        created_at: now - 10_000,
        quota_label: '7d 99% 10/1 00:00',
        quota_usage_label: null,
        quota_meta: { secondary: { usedPercent: 99, windowDurationMins: 10_080, resetsAt: expiredReset } },
        quota_updated_at: now - 1_000,
      },
    );

    const conn = await attachMockDaemonBridge(ctx, 'srv-stale', tok);
    conn.emitRaw({
      type: 'session_list',
      sessions: [
        {
          name: 'deck_stale_active',
          state: 'idle',
          project: 'imcodes',
          agentType: 'codex-sdk',
          quotaLabel: '7d 100% 11/20 21:54',
          quotaMeta: { primary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: expiredReset } },
        },
        {
          name: 'deck_stale_expired_db',
          state: 'idle',
          project: 'imcodes',
          agentType: 'claude-code-sdk',
          quotaLabel: '7d 99% 10/1 00:00',
          quotaMeta: { secondary: { usedPercent: 99, windowDurationMins: 10_080, resetsAt: expiredReset } },
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 40));

    // Must NOT persist or stamp quota_updated_at = NOW for expired incoming frames.
    expect(ctx.quotaDbWrites).toHaveLength(0);
    const activeRow = ctx.sessions.find((s) => s.name === 'deck_stale_active');
    expect(activeRow?.quota_label).toBe('7d 33%');
    expect(activeRow?.quota_updated_at).toBe(now - 5_000);

    // Even if DB still holds an expired row, GET /api/collab/targets drops it from quotaSummary.
    WsBridge.disposeAll();
    const app = buildApp(ctx.env);
    const res = await app.request('/api/collab/targets?callerProject=imcodes', {
      headers: daemonHeaders('srv-stale', tok),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      selfServer: { quotaSummary: { providers: Array<Record<string, unknown>> } };
    };
    expect(body.selfServer.quotaSummary.providers).toEqual([
      expect.objectContaining({
        agentType: 'codex-sdk',
        sevenDayUsedPercent: 33,
        sevenDayResetsAt: activeReset,
      }),
    ]);

    // Round 2 P0 #1/#2 regressions:
    // (a) older daemon sends all-expired window + non-null quotaUsageLabel -> updates ONLY quota_usage_label
    // (b) older daemon sends expired 5h + older active 7d 28% -> preserves DB's active 7d 33% & timestamp
    // (c) new daemon omits expired quotaLabel/quotaMeta on subsession.sync -> preserves DB's active 7d 33%
    // (d) older daemon session_list broadcast strips expired main-session quota for browsers
    // (e) explicit clear (null/null/null without expired windows) still clears DB row
    ctx.subSessions.push({
      id: 'sub-keep-33',
      server_id: 'srv-stale',
      name: 'deck_sub_sub-keep-33',
      type: 'codex-sdk',
      parent_session: 'deck_stale_active',
      closed_at: null,
      quota_label: '7d 33%',
      quota_usage_label: '1/5',
      quota_meta: { primary: { usedPercent: 33, windowDurationMins: 10_080, resetsAt: activeReset } },
      quota_updated_at: now - 5_000,
    });
    const browserSent: Array<Record<string, unknown>> = [];
    const mockBrowser = Object.assign(new EventEmitter(), {
      readyState: 1,
      send: (raw: string) => { browserSent.push(JSON.parse(raw)); },
      close: () => {},
      terminate: () => {},
    });
    const conn2 = await attachMockDaemonBridge(ctx, 'srv-stale', tok);
    WsBridge.get('srv-stale').handleBrowserConnection(mockBrowser as never, 'owner-user', ctx.db, ctx.env);

    conn2.emitRaw({
      type: 'session_list',
      sessions: [
        {
          name: 'deck_stale_active',
          state: 'idle',
          project: 'imcodes',
          agentType: 'codex-sdk',
          quotaLabel: '7d 100% 11/20 21:54',
          quotaUsageLabel: '4/5',
          quotaMeta: { primary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: expiredReset } },
        },
        {
          name: 'deck_stale_expired_db',
          state: 'idle',
          project: 'imcodes',
          agentType: 'claude-code-sdk',
          quotaLabel: '5h 90% 0m · 7d 28% 2d00h',
          quotaMeta: {
            primary: { usedPercent: 90, windowDurationMins: 300, resetsAt: expiredReset },
            secondary: { usedPercent: 28, windowDurationMins: 10_080, resetsAt: nowSec + 2 * 86_400 },
          },
        },
      ],
    });
    conn2.emitRaw({
      type: 'subsession.sync',
      id: 'sub-keep-33',
      sessionType: 'codex-sdk',
      parentSession: 'deck_stale_active',
      cwd: '/home/k/codedeck',
      // Omitted quotaLabel/quotaMeta (new daemon expired-omission semantics)
      quotaUsageLabel: '4/5',
    });
    await new Promise((r) => setTimeout(r, 60));

    // (a) Active main session kept 7d 33% & timestamp, updated only quota_usage_label -> '4/5'
    const activeAfterUsageOnly = ctx.sessions.find((s) => s.name === 'deck_stale_active');
    expect(activeAfterUsageOnly?.quota_label).toBe('7d 33%');
    expect(activeAfterUsageOnly?.quota_meta).toEqual({ primary: { usedPercent: 33, windowDurationMins: 10_080, resetsAt: activeReset } });
    expect(activeAfterUsageOnly?.quota_updated_at).toBe(now - 5_000);
    expect(activeAfterUsageOnly?.quota_usage_label).toBe('4/5');

    // (b) Partial-expired mixed frame sent against active DB window MUST NOT downgrade 7d 33% to 28%
    conn2.emitRaw({
      type: 'session_list',
      sessions: [
        {
          name: 'deck_stale_active',
          state: 'idle',
          project: 'imcodes',
          agentType: 'codex-sdk',
          quotaLabel: '5h 90% 0m · 7d 28% 2d00h',
          quotaMeta: {
            primary: { usedPercent: 90, windowDurationMins: 300, resetsAt: expiredReset },
            secondary: { usedPercent: 28, windowDurationMins: 10_080, resetsAt: nowSec + 2 * 86_400 },
          },
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 60));
    const activeAfterPartial = ctx.sessions.find((s) => s.name === 'deck_stale_active');
    expect(activeAfterPartial?.quota_label).toBe('7d 33%');
    expect(activeAfterPartial?.quota_updated_at).toBe(now - 5_000);

    // (c) New daemon omitted quotaLabel/quotaMeta on subsession.sync -> DB active 7d 33% preserved, usage label updated
    const subAfterOmit = ctx.subSessions.find((s) => s.id === 'sub-keep-33');
    expect(subAfterOmit?.quota_label).toBe('7d 33%');
    expect(subAfterOmit?.quota_updated_at).toBe(now - 5_000);
    expect(subAfterOmit?.quota_usage_label).toBe('4/5');

    // (d) Browser session_list broadcast strips expired main-session quotaLabel/quotaMeta
    const listBroadcast = browserSent.find((m) => m.type === 'session_list') as { sessions?: Array<Record<string, unknown>> } | undefined;
    const broadcastedActive = listBroadcast?.sessions?.find((s) => s.name === 'deck_stale_active');
    expect(broadcastedActive).toBeDefined();
    expect(broadcastedActive).not.toHaveProperty('quotaLabel');
    expect(broadcastedActive).not.toHaveProperty('quotaMeta');
    expect(broadcastedActive?.quotaUsageLabel).toBe('4/5');
    const broadcastedPartial = listBroadcast?.sessions?.find((s) => s.name === 'deck_stale_expired_db');
    expect(String(broadcastedPartial?.quotaLabel ?? '')).not.toContain('5h');
    expect(String(broadcastedPartial?.quotaLabel ?? '')).toContain('7d 28%');

    // (e) Explicit clear (null/null/null without expired windows) still clears DB row cleanly
    conn2.emitRaw({
      type: 'subsession.sync',
      id: 'sub-keep-33',
      sessionType: 'codex-sdk',
      parentSession: 'deck_stale_active',
      cwd: '/home/k/codedeck',
      quotaLabel: null,
      quotaUsageLabel: null,
      quotaMeta: null,
    });
    await vi.waitFor(() => {
      const cleared = ctx.subSessions.find((s) => s.id === 'sub-keep-33');
      expect(cleared?.quota_label).toBeNull();
      expect(cleared?.quota_usage_label).toBeNull();
      expect(cleared?.quota_meta).toBeNull();
    });
  });

  it('guards pruned/older-cycle writes atomically with CAS and keeps queued window writes when usage-label-only frame follows immediately', async () => {
    const ctx = makeCollabTestEnv();
    const now = Date.now();
    const nowSec = Math.floor(now / 1000);
    const activeReset = nowSec + 5 * 86_400;
    const sameCycleReset = activeReset + 10; // within 900s jitter
    const olderCycleReset = nowSec + 2 * 86_400; // >900s older cycle
    const tok = registerServer(ctx, { id: 'srv-r3', name: 'r3-srv', status: 'online', heartbeatAt: now });
    ctx.sessions.push(
      {
        server_id: 'srv-r3',
        name: 'deck_r3_pruned',
        project_name: 'imcodes',
        project_dir: '/home/k/codedeck',
        label: 'Pruned',
        role: 'brain',
        agent_type: 'codex-sdk',
        state: 'idle',
        created_at: now - 10_000,
        quota_label: '7d 33%',
        quota_usage_label: '1/5',
        quota_meta: { primary: { usedPercent: 33, windowDurationMins: 10_080, resetsAt: activeReset } },
        quota_updated_at: now - 5_000,
      },
      {
        server_id: 'srv-r3',
        name: 'deck_r3_pair',
        project_name: 'imcodes',
        project_dir: '/home/k/codedeck',
        label: 'Pair',
        role: 'w1',
        agent_type: 'codex-sdk',
        state: 'idle',
        created_at: now - 10_000,
        quota_label: '7d 33%',
        quota_usage_label: '1/5',
        quota_meta: { primary: { usedPercent: 33, windowDurationMins: 10_080, resetsAt: activeReset } },
        quota_updated_at: now - 5_000,
      },
      {
        server_id: 'srv-r3',
        name: 'deck_r3_cas',
        project_name: 'imcodes',
        project_dir: '/home/k/codedeck',
        label: 'CAS',
        role: 'w2',
        agent_type: 'codex-sdk',
        state: 'idle',
        created_at: now - 10_000,
        quota_label: '7d 33%',
        quota_usage_label: '1/5',
        quota_meta: { primary: { usedPercent: 33, windowDurationMins: 10_080, resetsAt: activeReset } },
        quota_updated_at: now - 5_000,
      },
    );

    // Inject a concurrent pod write strictly between SELECT and UPDATE for deck_r3_cas
    let injectedCasRace = false;
    const origQuery = ctx.db.query!;
    ctx.db.query = async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
      const res = await origQuery<T>(sql, params);
      if (
        !injectedCasRace
        && sql.startsWith('SELECT name AS entity_key, quota_meta, quota_usage_label, quota_updated_at FROM sessions')
        && params.includes('deck_r3_cas')
      ) {
        injectedCasRace = true;
        const casRow = ctx.sessions.find((s) => s.name === 'deck_r3_cas')!;
        casRow.quota_label = '7d 49% peer';
        casRow.quota_meta = { primary: { usedPercent: 49, windowDurationMins: 10_080, resetsAt: activeReset } };
        casRow.quota_updated_at = now + 50_000;
      }
      return res;
    };

    const conn = await attachMockDaemonBridge(ctx, 'srv-r3', tok);
    // 1. New daemon pruned same-cycle (quotaPruned: true) AND older-cycle without flag MUST NOT overwrite 7d 33%
    conn.emitRaw({
      type: 'session_list',
      sessions: [
        {
          name: 'deck_r3_pruned',
          state: 'idle',
          project: 'imcodes',
          agentType: 'codex-sdk',
          quotaLabel: '7d 28%',
          quotaMeta: { primary: { usedPercent: 28, windowDurationMins: 10_080, resetsAt: sameCycleReset } },
          quotaPruned: true,
        },
        {
          name: 'deck_r3_cas',
          state: 'idle',
          project: 'imcodes',
          agentType: 'codex-sdk',
          quotaLabel: '7d 35%',
          quotaMeta: { primary: { usedPercent: 35, windowDurationMins: 10_080, resetsAt: sameCycleReset } },
        },
      ],
    });
    // 2. Two back-to-back frames: valid 7d 38% immediately followed by usage-label-only '4/5'
    conn.emitRaw({
      type: 'session_list',
      sessions: [
        {
          name: 'deck_r3_pair',
          state: 'idle',
          project: 'imcodes',
          agentType: 'codex-sdk',
          quotaLabel: '7d 38%',
          quotaMeta: { primary: { usedPercent: 38, windowDurationMins: 10_080, resetsAt: activeReset } },
        },
      ],
    });
    conn.emitRaw({
      type: 'session_list',
      sessions: [
        {
          name: 'deck_r3_pair',
          state: 'idle',
          project: 'imcodes',
          agentType: 'codex-sdk',
          quotaUsageLabel: '4/5',
        },
      ],
    });

    await vi.waitFor(() => {
      const pairRow = ctx.sessions.find((s) => s.name === 'deck_r3_pair');
      expect(pairRow?.quota_label).toBe('7d 38%');
      expect(pairRow?.quota_usage_label).toBe('4/5');
    });

    // Superseding full frame with an explicit usage label clears any older queued usage-label-only update.
    conn.emitRaw({
      type: 'session_list',
      sessions: [
        {
          name: 'deck_r3_pair',
          state: 'idle',
          project: 'imcodes',
          agentType: 'codex-sdk',
          quotaUsageLabel: '4/5-stale',
        },
      ],
    });
    conn.emitRaw({
      type: 'session_list',
      sessions: [
        {
          name: 'deck_r3_pair',
          state: 'idle',
          project: 'imcodes',
          agentType: 'codex-sdk',
          quotaLabel: '7d 39%',
          quotaUsageLabel: '5/5',
          quotaMeta: { primary: { usedPercent: 39, windowDurationMins: 10_080, resetsAt: activeReset + 60 } },
        },
      ],
    });
    await vi.waitFor(() => {
      const pairRow = ctx.sessions.find((s) => s.name === 'deck_r3_pair');
      expect(pairRow?.quota_label).toBe('7d 39%');
      expect(pairRow?.quota_usage_label).toBe('5/5');
    });

    // Older-cycle frame WITHOUT quotaPruned flag is still rejected universally
    conn.emitRaw({
      type: 'session_list',
      sessions: [
        {
          name: 'deck_r3_pruned',
          state: 'idle',
          project: 'imcodes',
          agentType: 'codex-sdk',
          quotaLabel: '7d 20%',
          quotaMeta: { primary: { usedPercent: 20, windowDurationMins: 10_080, resetsAt: olderCycleReset } },
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 60));

    const prunedRow = ctx.sessions.find((s) => s.name === 'deck_r3_pruned');
    expect(prunedRow?.quota_label).toBe('7d 33%');
    expect(prunedRow?.quota_updated_at).toBe(now - 5_000);

    // Concurrent peer pod's newer write MUST survive CAS race
    expect(injectedCasRace).toBe(true);
    const casRow = ctx.sessions.find((s) => s.name === 'deck_r3_cas');
    expect(casRow?.quota_label).toBe('7d 49% peer');
    expect(casRow?.quota_updated_at).toBe(now + 50_000);
  });

  it('prevents A->B->A fast queue drop, preserves omitted quota fields, executes cold explicit clear once, clears on provider switch, and isolates subsession quota failures', async () => {
    const ctx = makeCollabTestEnv();
    const now = Date.now();
    const tok = registerServer(ctx, { id: 'srv-race', name: 'race-srv', status: 'online', heartbeatAt: now });
    ctx.sessions.push({
      server_id: 'srv-race',
      name: 'deck_race_brain',
      project_name: 'imcodes',
      project_dir: '/home/k1/codedeck',
      label: 'Brain',
      role: 'brain',
      agent_type: 'codex-sdk',
      state: 'idle',
      created_at: now - 5_000,
      quota_label: 'stale 90%',
      quota_usage_label: null,
      quota_meta: { primary: { usedPercent: 90, windowDurationMins: 10080 } },
      quota_updated_at: now - 2_000,
    });

    // Gate SQL updates on sessions so we can reproduce A -> B -> A while B write is in-flight
    let releaseFirstBWrite: (() => void) | null = null;
    let gateNextSessionQuotaWrite = false;
    let shouldFailSubQuotaWrite = false;
    const origQuery = ctx.db.query!;
    ctx.db.query = async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
      if (gateNextSessionQuotaWrite && sql.startsWith('UPDATE sessions AS t')) {
        gateNextSessionQuotaWrite = false;
        await new Promise<void>((res) => {
          releaseFirstBWrite = res;
        });
      }
      if (shouldFailSubQuotaWrite && sql.startsWith('UPDATE sub_sessions AS t')) {
        throw new Error('simulated transient PG failure');
      }
      return origQuery<T>(sql, params);
    };

    const conn = await attachMockDaemonBridge(ctx, 'srv-race', tok);
    const bridge = WsBridge.get('srv-race');

    // 1. Cold reconnect with omitted quota fields preserves existing DB quota
    conn.emitRaw({
      type: 'session_list',
      sessions: [{ name: 'deck_race_brain', state: 'idle', project: 'imcodes', agentType: 'codex-sdk' }],
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(ctx.sessions[0]!.quota_label).toBe('stale 90%');

    // 2. Cold reconnect with explicit nulls clears stale DB quota ONCE, and repeating skips extra SQL
    conn.emitRaw({
      type: 'session_list',
      sessions: [{
        name: 'deck_race_brain',
        state: 'idle',
        project: 'imcodes',
        agentType: 'codex-sdk',
        quotaLabel: null,
        quotaUsageLabel: null,
        quotaMeta: null,
      }],
    });
    await vi.waitFor(() => {
      expect(ctx.sessions[0]!.quota_label).toBeNull();
    });
    const clearWriteCount = ctx.quotaDbWrites.filter((w) => w.table === 'sessions').length;
    conn.emitRaw({
      type: 'session_list',
      sessions: [{
        name: 'deck_race_brain',
        state: 'idle',
        project: 'imcodes',
        agentType: 'codex-sdk',
        quotaLabel: null,
        quotaUsageLabel: null,
        quotaMeta: null,
      }],
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(ctx.quotaDbWrites.filter((w) => w.table === 'sessions').length).toBe(clearWriteCount);

    // 3. Establish baseline A (11%), then emit B (55%, paused in-flight), then emit A (11%) BEFORE B resolves
    conn.emitRaw({
      type: 'session_list',
      sessions: [{
        name: 'deck_race_brain',
        state: 'idle',
        project: 'imcodes',
        agentType: 'codex-sdk',
        quotaLabel: '7d 11%',
        quotaMeta: { primary: { usedPercent: 11, windowDurationMins: 10080 } },
      }],
    });
    await vi.waitFor(() => {
      expect(ctx.sessions[0]!.quota_label).toBe('7d 11%');
    });

    gateNextSessionQuotaWrite = true;
    conn.emitRaw({
      type: 'session_list',
      sessions: [{
        name: 'deck_race_brain',
        state: 'idle',
        project: 'imcodes',
        agentType: 'codex-sdk',
        quotaLabel: '7d 55%',
        quotaMeta: { primary: { usedPercent: 55, windowDurationMins: 10080 } },
      }],
    });
    await vi.waitFor(() => expect(releaseFirstBWrite).not.toBeNull());

    // Frame A arrives while B's SQL update is still awaiting PG response
    conn.emitRaw({
      type: 'session_list',
      sessions: [{
        name: 'deck_race_brain',
        state: 'idle',
        project: 'imcodes',
        agentType: 'codex-sdk',
        quotaLabel: '7d 11%',
        quotaMeta: { primary: { usedPercent: 11, windowDurationMins: 10080 } },
      }],
    });
    releaseFirstBWrite!();
    await vi.waitFor(() => {
      expect(ctx.sessions[0]!.quota_label).toBe('7d 11%');
    }, { timeout: 2000 });
    // Ensure it didn't stick on B (55%) even after microtasks settle
    await new Promise((r) => setTimeout(r, 25));
    expect(ctx.sessions[0]!.quota_label).toBe('7d 11%');

    // 4. Provider switch (codex-sdk -> claude-code-sdk) even omitting quota clears old quota
    conn.emitRaw({
      type: 'session_list',
      sessions: [{ name: 'deck_race_brain', state: 'idle', project: 'imcodes', agentType: 'claude-code-sdk' }],
    });
    await vi.waitFor(() => {
      expect(ctx.sessions[0]!.quota_label).toBeNull();
    });

    // 5. Subsession quota SQL error does NOT break subsession.created broadcast, and subsequent retry persists cleanly
    const broadcasts: string[] = [];
    class MockBrowserWs extends EventEmitter {
      readyState = 1;
      send(data: string) {
        broadcasts.push(data);
      }
      close() {
        this.readyState = 3;
        this.emit('close');
      }
      terminate() {
        this.readyState = 3;
        this.emit('close');
      }
    }
    const fakeBrowser = new MockBrowserWs();
    bridge.handleBrowserConnection(fakeBrowser as never, 'user-1', ctx.db);

    shouldFailSubQuotaWrite = true;
    conn.emitRaw({
      type: 'subsession.sync',
      id: 'subfail1',
      sessionType: 'codex-sdk',
      parentSession: 'deck_race_brain',
      cwd: '/home/k1/codedeck',
      quotaLabel: '7d 19%',
      quotaMeta: { primary: { usedPercent: 19, windowDurationMins: 10080 } },
    });
    await vi.waitFor(() => {
      expect(broadcasts.some((b) => b.includes('subsession.created') && b.includes('subfail1'))).toBe(true);
    });
    // Row stayed uncached so recovery retry succeeds once DB recovers
    shouldFailSubQuotaWrite = false;
    conn.emitRaw({
      type: 'subsession.sync',
      id: 'subfail1',
      sessionType: 'codex-sdk',
      parentSession: 'deck_race_brain',
      cwd: '/home/k1/codedeck',
      quotaLabel: '7d 19%',
      quotaMeta: { primary: { usedPercent: 19, windowDurationMins: 10080 } },
    });
    await vi.waitFor(() => {
      expect(ctx.subSessions.find((s) => s.id === 'subfail1')?.quota_label).toBe('7d 19%');
    });

    // 6. Empty initial row receiving explicit null stamps quota_updated_at watermark cleanly (and rejects missing row without caching!)
    ctx.sessions.push({
      server_id: 'srv-race',
      name: 'deck_empty_init',
      project_name: 'imcodes',
      project_dir: '/home/k1/codedeck',
      label: 'EmptyInit',
      role: 'w1',
      agent_type: 'codex-sdk',
      state: 'idle',
      created_at: now - 1_000,
      quota_label: null,
      quota_usage_label: null,
      quota_meta: null,
      quota_updated_at: null,
    });
    // Missing row (`deck_missing_row`) must NOT be cached on empty RETURNING so retrying after row insertion succeeds
    conn.emitRaw({
      type: 'session_list',
      sessions: [
        {
          name: 'deck_empty_init',
          state: 'idle',
          project: 'imcodes',
          agentType: 'codex-sdk',
          quotaLabel: null,
          quotaUsageLabel: null,
          quotaMeta: null,
        },
        {
          name: 'deck_missing_row',
          state: 'idle',
          project: 'imcodes',
          agentType: 'codex-sdk',
          quotaLabel: '7d 15%',
          quotaMeta: { primary: { usedPercent: 15, windowDurationMins: 10080 } },
        },
      ],
    });
    await vi.waitFor(() => {
      expect(ctx.sessions.find((s) => s.name === 'deck_empty_init')?.quota_updated_at).not.toBeNull();
    });
    const emptyStamp = ctx.sessions.find((s) => s.name === 'deck_empty_init')!.quota_updated_at!;
    expect(emptyStamp).toBeGreaterThan(0);

    // Delayed older 77% write fails watermark guard; missing row inserted later retries cleanly on next frame
    const { updateSessionsQuotaBatch } = await import('../src/db/queries.js');
    const rejected = await updateSessionsQuotaBatch(ctx.db, 'srv-race', [{
      key: 'deck_empty_init',
      quotaLabel: '7d 77%',
      quotaUsageLabel: null,
      quotaMeta: { primary: { usedPercent: 77, windowDurationMins: 10080 } },
      quotaUpdatedAt: emptyStamp - 1_000,
      expectedAgentType: 'codex-sdk',
    }]);
    expect(rejected?.size).toBe(0);
    expect(ctx.sessions.find((s) => s.name === 'deck_empty_init')?.quota_label).toBeNull();

    ctx.sessions.push({
      server_id: 'srv-race',
      name: 'deck_missing_row',
      project_name: 'imcodes',
      project_dir: '/home/k1/codedeck',
      label: 'AppearedLater',
      role: 'w2',
      agent_type: 'codex-sdk',
      state: 'idle',
      created_at: now,
    });
    conn.emitRaw({
      type: 'session_list',
      sessions: [
        {
          name: 'deck_missing_row',
          state: 'idle',
          project: 'imcodes',
          agentType: 'codex-sdk',
          quotaLabel: '7d 15%',
          quotaMeta: { primary: { usedPercent: 15, windowDurationMins: 10080 } },
        },
      ],
    });
    await vi.waitFor(() => {
      expect(ctx.sessions.find((s) => s.name === 'deck_missing_row')?.quota_label).toBe('7d 15%');
    });
  });

  it('upgrades GET /api/collab/tasks with self+remote includeSelf, attribution, short single-line summary, blockers, compact audit, checklist items, and 100-task bounds', async () => {
    const ctx = makeCollabTestEnv();
    const now = Date.now();
    const tokSrc = registerServer(ctx, { id: 'srv-src', name: 'laptop', status: 'online', heartbeatAt: now });
    registerServer(ctx, { id: 'srv-macmini', name: 'mac-mini', status: 'online', heartbeatAt: now });

    // Seed self task with 500+ char multiline live_summary, flags, blocked scheduling, audit, and 30 oversized checklist items:
    const longMultilineSummary = `Line one\n\nLine two   ${'a'.repeat(520)}`;
    const manyItems = Array.from({ length: 30 }, (_, idx) => ({
      n: idx + 1,
      text: `Step ${idx + 1} ${'b'.repeat(120)}`,
      impl: idx < 10,
      aud: idx < 4,
    }));
    ctx.tasks.push({
      server_id: 'srv-src',
      task_id: 'tsk_self_rich',
      project_name: 'codedeck',
      brain_session: 'deck_codedeck_brain',
      brain_label: 'Laptop Brain',
      title: 'Fix local bug',
      status: 'rework',
      round: 2,
      flags_json: JSON.stringify(['blocked', 'executor_silent']),
      checklist_total: 30,
      checklist_implemented: 10,
      checklist_audited: 4,
      checklist_items_json: JSON.stringify(manyItems),
      rework_count: 3,
      audit_history_json: JSON.stringify([
        { round: 1, verb: 'REWORK', p0: 6, p1: 1 },
        { round: 2, verb: 'REWORK', p0: 2, p1: 2 },
        { round: 3, verb: 'REWORK', p0: 5, p1: 1 },
      ]),
      executor_label: 'Claude W1',
      auditor_label: 'Codex W2',
      executor_model: 'claude-opus-4-6',
      auditor_model: 'gpt-5.4',
      auditor: 'deck_sub_aud',
      live_summary: longMultilineSummary,
      last_audit_json: JSON.stringify({
        verb: 'REWORK',
        round: 2,
        counts: { p0: 1, p1: 2, p2: 0, p3: 0, p4: 0 },
        blocking: ['P0'],
        blockingCount: 1,
        findingsCount: 3,
        summary: 'Very long audit commentary that must not bloat list response',
      }),
      scheduling_json: JSON.stringify({
        manual: true,
        dependsOn: ['tsk_dep_1'],
        note: 'Waiting on schema migration\n   across servers',
      }),
      is_terminal: false,
      needs_attention: true,
      updated_at: now,
    });

    // Seed 99 extra remote tasks (including a legacy NULL-columns row and a converging 6->2->0 row with 10 rounds) to verify <= 100 list & <= 8 history bounding:
    for (let i = 0; i < 99; i += 1) {
      const isLegacy = i === 0;
      const isConverging = i === 1;
      ctx.tasks.push({
        server_id: 'srv-macmini',
        task_id: `tsk_remote_${i}`,
        project_name: 'codedeck',
        brain_session: 'deck_codedeck_brain',
        brain_label: 'Mini Brain',
        title: `Remote task ${i}`,
        status: isConverging ? 'passed' : 'working',
        round: isConverging ? 10 : 1,
        checklist_total: 1,
        checklist_implemented: 0,
        checklist_audited: 0,
        ...(isConverging ? {
          rework_count: 9,
          audit_history_json: JSON.stringify(
            Array.from({ length: 10 }, (_, idx) => ({
              round: idx + 1,
              verb: idx === 9 ? 'PASS' : 'REWORK',
              p0: idx === 7 ? 6 : idx === 8 ? 2 : idx === 9 ? 0 : 8,
              p1: 1,
            })),
          ),
        } : {}),
        ...(isLegacy ? {
          last_audit_json: JSON.stringify({
            verb: 'REWORK',
            round: 1,
            counts: { p0: 4, p1: 1, p2: 0, p3: 0, p4: 0 },
            blocking: ['P0'],
            blockingCount: 4,
            findingsCount: 5,
          }),
        } : {}),
        live_summary: i === 0 ? null : `Progress\nline ${'c'.repeat(300)}`,
        is_terminal: false,
        needs_attention: false,
        updated_at: now - (i + 1),
      });
    }

    const app = buildApp(ctx.env);

    // 1. Default includeSelf=true returns both self (isSelf=true) and remote (isSelf=false), capped at limit=100:
    const resAll = await app.request('/api/collab/tasks?sameProjectOnly=false&limit=100', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    expect(resAll.status).toBe(200);
    const jsonAll = await resAll.json() as { tasks: Array<Record<string, unknown>> };
    expect(jsonAll.tasks).toHaveLength(100);

    const selfTask = jsonAll.tasks[0] as any;
    expect(selfTask).toMatchObject({
      serverId: 'srv-src',
      serverName: 'laptop',
      online: true,
      isSelf: true,
      taskId: 'tsk_self_rich',
      projectName: 'codedeck',
      brainSession: 'deck_codedeck_brain',
      brainLabel: 'Laptop Brain',
      executorLabel: 'Claude W1',
      auditorLabel: 'Codex W2',
      executorModel: 'claude-opus-4-6',
      auditorModel: 'gpt-5.4',
      status: 'rework',
      round: 2,
      reworkCount: 3,
      flags: ['blocked', 'executor_silent'],
      needsAttention: true,
      lastAudit: { verb: 'REWORK', round: 2, counts: { p0: 1, p1: 2, p2: 0, p3: 0, p4: 0 } },
      p0Trend: {
        current: 5,
        previous: 2,
        delta: 3,
        history: [
          { round: 1, verb: 'REWORK', p0: 6, p1: 1 },
          { round: 2, verb: 'REWORK', p0: 2, p1: 2 },
          { round: 3, verb: 'REWORK', p0: 5, p1: 1 },
        ],
      },
      blockedBy: { manual: true, dependsOn: ['tsk_dep_1'], note: 'Waiting on schema migration across servers' },
    });
    expect(selfTask.lastAudit.summary).toBeUndefined();
    expect(selfTask.summary).toBe('Waiting on schema migration across servers');
    expect(selfTask.summary.length).toBeLessThanOrEqual(140);
    expect(selfTask.summary).not.toMatch(/[\r\n]/);
    expect(selfTask.liveSummary.length).toBeLessThanOrEqual(140);
    expect(selfTask.checklist.total).toBe(30);
    expect(selfTask.checklist.implemented).toBe(10);
    expect(selfTask.checklist.audited).toBe(4);
    expect(selfTask.checklist.items).toHaveLength(20);
    expect(selfTask.checklist.items[0].text.length).toBeLessThanOrEqual(60);

    // Legacy row without rework_count/audit_history_json gracefully infers reworkCount & p0Trend.current from last_audit_json:
    const remoteLegacy = jsonAll.tasks[1] as any;
    expect(remoteLegacy.isSelf).toBe(false);
    expect(remoteLegacy.checklist.items).toEqual([]);
    expect(remoteLegacy.flags).toEqual([]);
    expect(remoteLegacy.blockedBy).toBeNull();
    expect(remoteLegacy.reworkCount).toBe(1);
    expect(remoteLegacy.p0Trend).toEqual({
      current: 4,
      previous: null,
      delta: null,
      history: [{ round: 1, verb: 'REWORK', p0: 4, p1: 1 }],
    });

    // 10-round converging row is bounded to last 8 rounds and shows 6->2->0 delta=-2:
    const remoteConverging = jsonAll.tasks[2] as any;
    expect(remoteConverging.summary.length).toBeLessThanOrEqual(140);
    expect(remoteConverging.summary).not.toMatch(/[\r\n]/);
    expect(remoteConverging.reworkCount).toBe(9);
    expect(remoteConverging.p0Trend.history).toHaveLength(8);
    expect(remoteConverging.p0Trend.current).toBe(0);
    expect(remoteConverging.p0Trend.previous).toBe(2);
    expect(remoteConverging.p0Trend.delta).toBe(-2);

    const remoteTruncated = jsonAll.tasks[3] as any;
    expect(remoteTruncated.reworkCount).toBe(0);
    expect(remoteTruncated.p0Trend).toEqual({ current: null, previous: null, delta: null, history: [] });

    // 2. includeSelf=false omits caller server's own tasks:
    const resRemoteOnly = await app.request('/api/collab/tasks?sameProjectOnly=false&includeSelf=false&limit=100', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    expect(resRemoteOnly.status).toBe(200);
    const jsonRemoteOnly = await resRemoteOnly.json() as { tasks: Array<{ serverId: string; isSelf: boolean }> };
    expect(jsonRemoteOnly.tasks).toHaveLength(99);
    expect(jsonRemoteOnly.tasks.every((t) => t.serverId === 'srv-macmini' && t.isSelf === false)).toBe(true);
  });

  it('serves GET /api/collab/task on-demand brief detail for self/remote, truncates huge briefs, falls back offline, and enforces auth boundaries', async () => {
    const ctx = makeCollabTestEnv();
    const now = Date.now();
    const tokSrc = registerServer(ctx, { id: 'srv-src', name: 'laptop', status: 'online', heartbeatAt: now });
    const tokMini = registerServer(ctx, { id: 'srv-mini', name: 'mac-mini', status: 'online', heartbeatAt: now });
    registerServer(ctx, { id: 'srv-off', name: 'offline-nas', status: 'offline', heartbeatAt: now - 3_600_000 });
    registerServer(ctx, { id: 'srv-shared', name: 'shared-box', status: 'online', heartbeatAt: now });
    ctx.serverShares.push({ server_id: 'srv-shared', expires_at: null });
    registerServer(ctx, { id: 'srv-ctrl', name: 'ctrl-win', nodeRole: NODE_ROLE.CONTROLLED, heartbeatAt: now });
    registerServer(ctx, { id: 'srv-bob', name: 'bob-box', userId: 'user-2', heartbeatAt: now });

    ctx.tasks.push(
      {
        server_id: 'srv-src',
        task_id: 'tsk_local',
        project_name: 'codedeck',
        brain_session: 'deck_codedeck_brain',
        brain_label: 'Laptop',
        title: 'Self task',
        status: 'working',
        round: 1,
        checklist_total: 1,
        checklist_implemented: 1,
        checklist_audited: 0,
        checklist_items_json: JSON.stringify([{ n: 1, text: 'Short', impl: true, aud: false }]),
        live_summary: 'Working locally',
        is_terminal: false,
        needs_attention: false,
        updated_at: now,
      },
      {
        server_id: 'srv-mini',
        task_id: 'tsk_remote',
        project_name: 'codedeck',
        brain_session: 'deck_codedeck_brain',
        brain_label: 'Mini',
        title: 'Remote task',
        status: 'in_audit',
        round: 2,
        checklist_total: 1,
        checklist_implemented: 1,
        checklist_audited: 0,
        live_summary: 'Auditing remotely',
        is_terminal: false,
        needs_attention: false,
        updated_at: now - 5,
      },
      {
        server_id: 'srv-off',
        task_id: 'tsk_offline_only',
        project_name: 'codedeck',
        brain_session: 'deck_codedeck_brain',
        brain_label: 'NAS',
        executor_label: 'W1',
        executor_model: 'codex',
        title: 'Offline task',
        status: 'paused',
        round: 1,
        checklist_total: 2,
        checklist_implemented: 1,
        checklist_audited: 0,
        checklist_items_json: JSON.stringify([{ n: 1, text: 'Offline step 1', impl: true, aud: false }]),
        rework_count: 2,
        audit_history_json: JSON.stringify([
          { round: 1, verb: 'REWORK', p0: 4, p1: 1 },
          { round: 2, verb: 'REWORK', p0: 1, p1: 0 },
        ]),
        scheduling_json: JSON.stringify({ manual: true, note: 'Paused for maintenance' }),
        live_summary: 'Longer DB summary preserved on offline fallback',
        is_terminal: false,
        needs_attention: false,
        updated_at: now - 10,
      },
      {
        server_id: 'srv-shared',
        task_id: 'tsk_secret_shared',
        project_name: 'codedeck',
        brain_session: 'deck_codedeck_brain',
        brain_label: 'Shared',
        title: 'Secret',
        status: 'working',
        round: 1,
        checklist_total: 0,
        checklist_implemented: 0,
        checklist_audited: 0,
        live_summary: null,
        is_terminal: false,
        needs_attention: false,
        updated_at: now,
      },
      {
        server_id: 'srv-bob',
        task_id: 'tsk_secret_bob',
        project_name: 'codedeck',
        brain_session: 'deck_bob_brain',
        brain_label: 'Bob',
        title: 'Bob task',
        status: 'working',
        round: 1,
        checklist_total: 0,
        checklist_implemented: 0,
        checklist_audited: 0,
        live_summary: null,
        is_terminal: false,
        needs_attention: false,
        updated_at: now,
      },
      {
        server_id: 'srv-src',
        task_id: 'tsk_dup_id',
        project_name: 'codedeck',
        brain_session: 'deck_codedeck_brain',
        brain_label: 'Laptop',
        title: 'Dup A',
        status: 'working',
        round: 1,
        checklist_total: 0,
        checklist_implemented: 0,
        checklist_audited: 0,
        live_summary: null,
        is_terminal: false,
        needs_attention: false,
        updated_at: now,
      },
      {
        server_id: 'srv-mini',
        task_id: 'tsk_dup_id',
        project_name: 'codedeck',
        brain_session: 'deck_codedeck_brain',
        brain_label: 'Mini',
        title: 'Dup B',
        status: 'working',
        round: 1,
        checklist_total: 0,
        checklist_implemented: 0,
        checklist_audited: 0,
        live_summary: null,
        is_terminal: false,
        needs_attention: false,
        updated_at: now,
      },
    );

    const app = buildApp(ctx.env);
    const srcConn = await attachMockDaemonBridge(ctx, 'srv-src', tokSrc);
    const miniConn = await attachMockDaemonBridge(ctx, 'srv-mini', tokMini);

    // 1. Live RPC for self without server param (uniquely resolved from summaries):
    const selfPromise = app.request('/api/collab/task?taskId=tsk_local', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    let selfReq: Record<string, unknown> | undefined;
    await vi.waitFor(() => {
      selfReq = srcConn.sent.find((f) => f.type === TASK_PAIR_BRIEF_MSG.REQUEST && f.taskId === 'tsk_local');
      expect(selfReq).toBeDefined();
    }, { timeout: 2_000 });
    const fullChecklistText = `Full detailed item text exceeding sixty chars: ${'x'.repeat(80)}`;
    srcConn.emitRaw({
      type: TASK_PAIR_BRIEF_MSG.RESPONSE,
      requestId: selfReq!.requestId,
      ok: true,
      taskId: 'tsk_local',
      projectName: 'codedeck',
      title: 'Self task',
      status: 'working',
      round: 1,
      brief: '# Full Markdown Brief\n- [x][ ] 1. ' + fullChecklistText,
      briefRevision: 'rev1234',
      checklist: { total: 1, implemented: 1, audited: 0 },
      checklistItems: [{ n: 1, text: fullChecklistText, impl: true, aud: false }],
      reworkCount: 2,
      auditHistory: [
        { round: 1, verb: 'REWORK', p0: 6, p1: 1 },
        { round: 2, verb: 'REWORK', p0: 2, p1: 0 },
        { round: 3, verb: 'PASS', p0: 0, p1: 0 },
      ],
      workspace: { kind: 'worktree', path: '/wt/self', base: 'base1', head: 'head1', branch: 'feat/x' },
      recentEvents: [{ verb: 'STARTED', role: 'executor', writer: 'deck_sub_w1', effect: 'updated', at: now }],
      decisionsSummary: [{ id: 'dec-1', kind: 'decision', round: 1, summary: 'Use option A', conclusion: 'Approved', author: 'deck_codedeck_brain', at: now }],
      updatedAt: now,
    });
    const selfRes = await selfPromise;
    expect(selfRes.status).toBe(200);
    const selfJson = await selfRes.json() as { ok: boolean; task: any };
    expect(selfJson.ok).toBe(true);
    expect(selfJson.task).toMatchObject({
      serverId: 'srv-src',
      isSelf: true,
      offlineFallback: false,
      reworkCount: 2,
      p0Trend: {
        current: 0,
        previous: 2,
        delta: -2,
        history: [
          { round: 1, verb: 'REWORK', p0: 6, p1: 1 },
          { round: 2, verb: 'REWORK', p0: 2, p1: 0 },
          { round: 3, verb: 'PASS', p0: 0, p1: 0 },
        ],
      },
      briefRevision: 'rev1234',
      workspace: { kind: 'worktree', path: '/wt/self', base: 'base1', head: 'head1', branch: 'feat/x' },
      checklist: {
        total: 1,
        implemented: 1,
        audited: 0,
        items: [{ n: 1, text: fullChecklistText, impl: true, aud: false }],
      },
      recentEvents: [{ verb: 'STARTED' }],
      decisionsSummary: [{ id: 'dec-1', conclusion: 'Approved' }],
    });

    // 2. Live RPC for remote server truncates >32000 char briefs cleanly:
    const hugeBrief = `HEAD-${'Z'.repeat(COLLAB_LIMITS.MAX_TASK_DETAIL_BRIEF_CHARS + 500)}`;
    const remotePromise = app.request('/api/collab/task?taskId=tsk_remote&server=mac-mini&serverId=srv-mini', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    let remoteReq: Record<string, unknown> | undefined;
    await vi.waitFor(() => {
      remoteReq = miniConn.sent.find((f) => f.type === TASK_PAIR_BRIEF_MSG.REQUEST && f.taskId === 'tsk_remote');
      expect(remoteReq).toBeDefined();
    }, { timeout: 2_000 });
    miniConn.emitRaw({
      type: TASK_PAIR_BRIEF_MSG.RESPONSE,
      requestId: remoteReq!.requestId,
      ok: true,
      taskId: 'tsk_remote',
      brief: hugeBrief,
      checklist: { total: 1, implemented: 1, audited: 0 },
      updatedAt: now,
    });
    const remoteRes = await remotePromise;
    expect(remoteRes.status).toBe(200);
    const remoteJson = await remoteRes.json() as { task: any };
    expect(remoteJson.task.offlineFallback).toBe(false);
    expect(remoteJson.task.truncated).toBe(true);
    expect(Array.from(remoteJson.task.brief).length).toBeLessThanOrEqual(COLLAB_LIMITS.MAX_TASK_DETAIL_BRIEF_CHARS);

    // 3. Offline server falls back gracefully to DB summary with offlineFallback=true:
    const offRes = await app.request('/api/collab/task?taskId=tsk_offline_only', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    expect(offRes.status).toBe(200);
    expect(await offRes.json()).toMatchObject({
      ok: true,
      task: {
        serverId: 'srv-off',
        online: false,
        offlineFallback: true,
        fallbackReason: 'target_offline',
        brief: null,
        executorLabel: 'W1',
        executorModel: 'codex',
        liveSummary: 'Longer DB summary preserved on offline fallback',
        blockedBy: { manual: true, note: 'Paused for maintenance' },
        reworkCount: 2,
        p0Trend: {
          current: 1,
          previous: 4,
          delta: -3,
          history: [
            { round: 1, verb: 'REWORK', p0: 4, p1: 1 },
            { round: 2, verb: 'REWORK', p0: 1, p1: 0 },
          ],
        },
        checklist: { total: 2, implemented: 1, audited: 0, items: [{ n: 1, text: 'Offline step 1', impl: true, aud: false }] },
      },
    });

    // 4. Online daemon RPC timeout also falls back gracefully to DB summary:
    setCollabTaskDetailTimeoutForTests(25);
    try {
      const timeoutRes = await app.request('/api/collab/task?taskId=tsk_remote&server=mac-mini', {
        headers: daemonHeaders('srv-src', tokSrc),
      });
      expect(timeoutRes.status).toBe(200);
      expect(await timeoutRes.json()).toMatchObject({
        ok: true,
        task: {
          serverId: 'srv-mini',
          offlineFallback: true,
          fallbackReason: 'rpc_timeout',
          liveSummary: 'Auditing remotely',
        },
      });
    } finally {
      setCollabTaskDetailTimeoutForTests(null);
    }

    // 5. Online daemon NOT_FOUND returns 404:
    const notFoundPromise = app.request('/api/collab/task?taskId=tsk_missing&server=mac-mini', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    let nfReq: Record<string, unknown> | undefined;
    await vi.waitFor(() => {
      nfReq = miniConn.sent.find((f) => f.type === TASK_PAIR_BRIEF_MSG.REQUEST && f.taskId === 'tsk_missing');
      expect(nfReq).toBeDefined();
    }, { timeout: 2_000 });
    miniConn.emitRaw({
      type: TASK_PAIR_BRIEF_MSG.RESPONSE,
      requestId: nfReq!.requestId,
      ok: false,
      taskId: 'tsk_missing',
      error: TASK_PAIR_BRIEF_ERROR.NOT_FOUND,
    });
    expect((await notFoundPromise).status).toBe(404);

    // 6. Ambiguous taskId without server returns 409 TARGET_AMBIGUOUS:
    const ambRes = await app.request('/api/collab/task?taskId=tsk_dup_id', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    expect(ambRes.status).toBe(409);
    expect(await ambRes.json()).toMatchObject({ error: COLLAB_ERRORS.TARGET_AMBIGUOUS });

    // 7. Strict authorization: owner may access shared-box, controlled node (403), other user's server (404), and mid-flight participant downgrade fails closed:
    expect((await app.request('/api/collab/task?taskId=tsk_secret_shared&server=shared-box', {
      headers: daemonHeaders('srv-src', tokSrc),
    })).status).toBe(200);
    expect((await app.request('/api/collab/task?taskId=tsk_any&server=ctrl-win', {
      headers: daemonHeaders('srv-src', tokSrc),
    })).status).toBe(403);
    expect((await app.request('/api/collab/task?taskId=tsk_secret_bob&server=bob-box', {
      headers: daemonHeaders('srv-src', tokSrc),
    })).status).toBe(404);
    expect((await app.request('/api/collab/task?taskId=tsk_secret_bob', {
      headers: daemonHeaders('srv-src', tokSrc),
    })).status).toBe(404);

    // Mid-flight participant revocation while awaiting daemon reply must fail closed before releasing brief:
    ctx.sessions.push(
      {
        server_id: 'srv-src',
        name: 'deck_codedeck_brain',
        project_name: 'codedeck',
        project_dir: '/repo/codedeck',
        label: 'Brain',
        role: 'brain',
        agent_type: 'claude-code',
        state: 'idle',
        created_at: 1,
      },
      {
        server_id: 'srv-mini',
        name: 'deck_codedeck_brain',
        project_name: 'codedeck',
        project_dir: '/repo/codedeck',
        label: 'Brain',
        role: 'brain',
        agent_type: 'claude-code',
        state: 'idle',
        created_at: 1,
      },
    );
    ctx.serverShares.push({ server_id: 'srv-src', target_user_id: 'user-2', role: 'participant', expires_at: null });
    ctx.serverShares.push({ server_id: 'srv-mini', target_user_id: 'user-2', role: 'participant', expires_at: null });
    const partTaskAuth = await issueSharedMachineAuthorityForSession(ctx.env.DB, {
      actorUserId: 'user-2',
      sourceServerId: 'srv-src',
      sessionName: 'deck_codedeck_brain',
      shareTarget: { kind: 'server', serverId: 'srv-src' },
      actionId: 'act-task-inflight',
    });
    miniConn.sent.length = 0;
    const midFlightPromise = app.request('/api/collab/task?taskId=tsk_remote&server=mac-mini', {
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: partTaskAuth! },
    });
    let mfReq: Record<string, unknown> | undefined;
    await vi.waitFor(() => {
      mfReq = miniConn.sent.find((f) => f.type === TASK_PAIR_BRIEF_MSG.REQUEST && f.taskId === 'tsk_remote');
      expect(mfReq).toBeDefined();
    }, { timeout: 2_000 });
    ctx.serverShares.splice(0, ctx.serverShares.length, { server_id: 'srv-src', target_user_id: 'user-2', role: 'participant', expires_at: null });
    miniConn.emitRaw({
      type: TASK_PAIR_BRIEF_MSG.RESPONSE,
      requestId: mfReq!.requestId,
      ok: true,
      taskId: 'tsk_remote',
      brainSession: 'deck_codedeck_brain',
      brief: 'SENSITIVE SECRET BRIEF',
      updatedAt: now,
    });
    const mfRes = await midFlightPromise;
    expect(mfRes.status).toBe(404);
    expect(await mfRes.text()).not.toContain('SENSITIVE SECRET BRIEF');
  });

  it('handles 101st task SQL lookup, non-owning pod routingHint vs genuine offline, duplicate server candidates, and full 550-char liveSummary', async () => {
    const ctx = makeCollabTestEnv();
    const now = Date.now();
    const srvSelf = 'srv-pod-a';
    const srvRemoteOnline = 'srv-pod-b';
    const srvDup1 = 'srv-dup-1';
    const srvDup2 = 'srv-dup-2';
    const srvDupShared = 'srv-dup-shared';
    const srvDupPrivate = 'srv-dup-priv';
    const tokSelf = registerServer(ctx, { id: srvSelf, name: 'pod-a', status: 'online', heartbeatAt: now });
    registerServer(ctx, { id: srvRemoteOnline, name: 'pod-b', status: 'online', heartbeatAt: now });
    registerServer(ctx, { id: srvDup1, name: 'worker-dup', status: 'online', heartbeatAt: now });
    registerServer(ctx, { id: srvDup2, name: 'worker-dup', status: 'online', heartbeatAt: now });
    const tokDupShared = registerServer(ctx, { id: srvDupShared, name: 'worker-partial', status: 'online', heartbeatAt: now });
    const tokDupPrivate = registerServer(ctx, { id: srvDupPrivate, name: 'worker-partial', status: 'online', heartbeatAt: now });
    void tokDupShared;
    ctx.serverShares.push({ server_id: srvDupShared, expires_at: null });

    // Seed 105 newer tasks on srvSelf and the 101st+ older task on srvRemoteOnline:
    for (let i = 0; i < 105; i += 1) {
      ctx.tasks.push({
        server_id: srvSelf,
        task_id: `tsk_newer_${i}`,
        project_name: 'proj',
        brain_session: 'deck_a_brain',
        brain_label: 'A',
        title: `Newer ${i}`,
        status: 'working',
        round: 1,
        checklist_total: 0,
        checklist_implemented: 0,
        checklist_audited: 0,
        live_summary: null,
        is_terminal: false,
        needs_attention: false,
        updated_at: now - i,
      });
    }
    ctx.tasks.push({
      server_id: srvRemoteOnline,
      task_id: 'tsk_older_106',
      project_name: 'proj',
      brain_session: 'deck_b_brain',
      brain_label: 'B',
      title: 'Older 106',
      status: 'working',
      round: 1,
      checklist_total: 0,
      checklist_implemented: 0,
      checklist_audited: 0,
      live_summary: 'Offline summary on Pod B',
      is_terminal: false,
      needs_attention: false,
      updated_at: now - 500_000,
    });
    const app = buildApp(ctx.env);

    // 1. 101st+ older task is found directly in SQL and returns routingHint when target is online on another pod:
    const nonOwningRes = await app.request('/api/collab/task?taskId=tsk_older_106', {
      headers: daemonHeaders(srvSelf, tokSelf),
    });
    expect(nonOwningRes.status).toBe(200);
    expect(await nonOwningRes.json()).toMatchObject({
      ok: true,
      routingHint: { serverId: srvRemoteOnline, serverName: 'pod-b' },
      task: {
        serverId: srvRemoteOnline,
        taskId: 'tsk_older_106',
        offlineFallback: true,
        fallbackReason: 'pod_reroute_required',
      },
    });

    // When no snapshot row exists yet on Pod A and server=pod-b is online on another pod without serverId=srv-pod-b,
    // 503 still carries routingHint so the client can retry once with ?serverId=srv-pod-b:
    const noRowRes = await app.request('/api/collab/task?taskId=tsk_live_only&server=pod-b', {
      headers: daemonHeaders(srvSelf, tokSelf),
    });
    expect(noRowRes.status).toBe(503);
    expect(await noRowRes.json()).toMatchObject({
      error: COLLAB_ERRORS.TARGET_OFFLINE,
      routingHint: { serverId: srvRemoteOnline, serverName: 'pod-b' },
    });

    // Once sticky serverId=srv-pod-b IS present and daemon WS is still absent, no routingHint loop is emitted:
    const stickyOfflineRes = await app.request(`/api/collab/task?taskId=tsk_older_106&serverId=${srvRemoteOnline}`, {
      headers: daemonHeaders(srvSelf, tokSelf),
    });
    expect(stickyOfflineRes.status).toBe(200);
    const stickyBody = await stickyOfflineRes.json() as Record<string, unknown>;
    expect(stickyBody.routingHint).toBeUndefined();
    expect(stickyBody.task).toMatchObject({ offlineFallback: true, fallbackReason: 'target_offline' });

    // 2. Duplicate private servers return 409 TARGET_AMBIGUOUS with eligible candidate names & IDs:
    const dupServerRes = await app.request('/api/collab/task?taskId=tsk_any&server=worker-dup', {
      headers: daemonHeaders(srvSelf, tokSelf),
    });
    expect(dupServerRes.status).toBe(409);
    expect(await dupServerRes.json()).toMatchObject({
      error: COLLAB_ERRORS.TARGET_AMBIGUOUS,
      candidates: [
        { name: `worker-dup (${srvDup1})`, serverId: srvDup1, serverName: 'worker-dup' },
        { name: `worker-dup (${srvDup2})`, serverId: srvDup2, serverName: 'worker-dup' },
      ],
    });

    // Owner still sees both worker-partial servers -> 409 TARGET_AMBIGUOUS, while explicit targetServerId resolves full 550-char liveSummary:
    const ambPartialRes = await app.request('/api/collab/task?taskId=tsk_live_full&server=worker-partial', {
      headers: daemonHeaders(srvSelf, tokSelf),
    });
    expect(ambPartialRes.status).toBe(409);

    const partialConn = await attachMockDaemonBridge(ctx, srvDupPrivate, tokDupPrivate);
    const partialPromise = app.request(`/api/collab/task?taskId=tsk_live_full&targetServerId=${srvDupPrivate}&server=worker-partial`, {
      headers: daemonHeaders(srvSelf, tokSelf),
    });
    let partialReq: Record<string, unknown> | undefined;
    await vi.waitFor(() => {
      partialReq = partialConn.sent.find((f) => f.type === TASK_PAIR_BRIEF_MSG.REQUEST && f.taskId === 'tsk_live_full');
      expect(partialReq).toBeDefined();
    }, { timeout: 2_000 });
    const tail550 = 'LIVE_SUMMARY_TAIL_550';
    const fullLiveSummary = `${'S'.repeat(550 - tail550.length)}${tail550}`;
    partialConn.emitRaw({
      type: TASK_PAIR_BRIEF_MSG.RESPONSE,
      requestId: partialReq!.requestId,
      ok: true,
      taskId: 'tsk_live_full',
      title: 'Full Summary Check',
      status: 'working',
      round: 1,
      brief: '# Brief',
      liveSummary: fullLiveSummary,
      checklist: { total: 0, implemented: 0, audited: 0 },
      checklistItems: [],
      updatedAt: now,
    });
    const partialRes = await partialPromise;
    expect(partialRes.status).toBe(200);
    const partialBody = await partialRes.json() as { task: Record<string, unknown> };
    expect(partialBody.task.serverId).toBe(srvDupPrivate);
    expect(partialBody.task.liveSummary).toBe(fullLiveSummary);
    expect(partialBody.task.truncated).toBeUndefined();
  });

  it('defines idempotent 152_cross_server_collab_per_user_idempotency.sql scoping uniqueness by (from_server_id, user_id, idempotency_key)', () => {
    const sqlPath = resolve(__dirname, '../src/db/migrations/152_cross_server_collab_per_user_idempotency.sql');
    const sql = readFileSync(sqlPath, 'utf8');
    expect(sql).toContain('imcodes:no-transaction');
    expect(sql).toContain('idx_collab_messages_user_idempotency');
    expect(sql).toContain('(from_server_id, user_id, idempotency_key)');
    expect(sql).toContain('DROP INDEX CONCURRENTLY IF EXISTS idx_collab_messages_idempotency');
  });

  it('authorizes owner and participant (team member, server_shares, session_shares) across endpoints while isolating single-session shares, viewer downgrades, sub-sessions, disabled users, and org_oversight', async () => {
    const ctx = makeCollabTestEnv();
    const now = Date.now();
    // Alice (user-1) owns shared source srv-src and several targets:
    // - srv-alice-priv: Alice private server (Bob has NO grant, only org_oversight / viewer test must NOT leak)
    // - srv-team: Bob is team 'member'
    // - srv-shr-full: Bob has server_shares(viewer) + session_shares(participant) ONLY on deck_proj_brain
    //   (so deck_secret_brain stays viewer and MUST be excluded from /targets, /tasks, /task, /session-history, /messages, and sub_sessions quota!)
    // - srv-shr-tab: Bob has session_shares(participant) ONLY on deck_shared_brain (sibling deck_private_brain MUST NOT leak!)
    // - srv-bob-own: Bob owns this server himself (Alice must NOT see it)
    const tokSrc = registerServer(ctx, { id: 'srv-src', name: 'shared-src', userId: 'user-1', status: 'online', heartbeatAt: now });
    registerServer(ctx, { id: 'srv-alice-priv', name: 'alice-priv', userId: 'user-1', status: 'online', heartbeatAt: now });
    const tokTeam = registerServer(ctx, { id: 'srv-team', name: 'team-box', userId: 'user-1', status: 'online', heartbeatAt: now });
    const tokShrFull = registerServer(ctx, { id: 'srv-shr-full', name: 'full-shr-box', userId: 'user-1', status: 'online', heartbeatAt: now });
    const tokShrTab = registerServer(ctx, { id: 'srv-shr-tab', name: 'tab-shr-box', userId: 'user-1', status: 'online', heartbeatAt: now });
    registerServer(ctx, { id: 'srv-bob-own', name: 'bob-own', userId: 'user-2', status: 'online', heartbeatAt: now });

    // Bob's account + Alice's account
    ctx.users.set('user-1', { id: 'user-1', status: 'active', display_name: 'Alice', username: 'alice' });
    ctx.users.set('user-2', { id: 'user-2', status: 'active', display_name: 'Bob', username: 'bob' });

    // Sessions across machines
    ctx.sessions.push(
      { server_id: 'srv-src', name: 'deck_proj_brain', project_name: 'proj', project_dir: '/repo/proj', label: 'SrcProj', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 1, quota_label: '5h 10%', quota_meta: { primary: { usedPercent: 10, windowDurationMins: 300 } } },
      { server_id: 'srv-src', name: 'deck_secret_src_brain', project_name: 'secret_src', project_dir: '/repo/secret_src', label: 'SrcSecret', role: 'brain', agent_type: 'codex-sdk', state: 'idle', created_at: 2, quota_label: '7d 88%', quota_meta: { primary: { usedPercent: 88, windowDurationMins: 10080 } } },
      { server_id: 'srv-alice-priv', name: 'deck_proj_brain', project_name: 'proj', project_dir: '/repo/proj', label: 'AlicePriv', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 1 },
      { server_id: 'srv-team', name: 'deck_proj_brain', project_name: 'proj', project_dir: '/repo/proj', label: 'TeamProj', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 1 },
      { server_id: 'srv-shr-full', name: 'deck_proj_brain', project_name: 'proj', project_dir: '/repo/proj', label: 'FullAllowed', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 1, quota_label: '5h 12%', quota_meta: { primary: { usedPercent: 12, windowDurationMins: 300 } } },
      { server_id: 'srv-shr-full', name: 'deck_secret_brain', project_name: 'proj', project_dir: '/repo/proj', label: 'DowngradedViewer', role: 'brain', agent_type: 'codex-sdk', state: 'idle', created_at: 2, quota_label: '7d 91%', quota_meta: { primary: { usedPercent: 91, windowDurationMins: 10080 } } },
      { server_id: 'srv-shr-tab', name: 'deck_shared_brain', project_name: 'proj', project_dir: '/repo/proj', label: 'TabAllowed', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 1, quota_label: '5h 7%', quota_meta: { primary: { usedPercent: 7, windowDurationMins: 300 } } },
      { server_id: 'srv-shr-tab', name: 'deck_private_brain', project_name: 'proj', project_dir: '/repo/proj', label: 'TabSiblingPrivate', role: 'brain', agent_type: 'codex-sdk', state: 'idle', created_at: 2, quota_label: '7d 95%', quota_meta: { primary: { usedPercent: 95, windowDurationMins: 10080 } } },
      { server_id: 'srv-bob-own', name: 'deck_proj_brain', project_name: 'proj', project_dir: '/repo/proj', label: 'BobOwn', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 1 },
    );
    // Add sub-session quotas on srv-src and srv-shr-tab that MUST NOT leak to session_share Bob
    ctx.subSessions.push(
      { id: 'sub-src-sec', server_id: 'srv-src', parent_session: 'deck_secret_src_brain', type: 'gemini', closed_at: null, quota_label: '7d 77%', quota_meta: { primary: { usedPercent: 77, windowDurationMins: 10080 } } },
      { id: 'sub-tab-priv', server_id: 'srv-shr-tab', parent_session: 'deck_private_brain', type: 'codex-sdk', closed_at: null, quota_label: '7d 99%', quota_meta: { primary: { usedPercent: 99, windowDurationMins: 10080 } } },
      { id: 'sub-full-sec', server_id: 'srv-shr-full', parent_session: 'deck_secret_brain', type: 'codex-sdk', closed_at: null, quota_label: '7d 91%', quota_meta: { primary: { usedPercent: 91, windowDurationMins: 10080 } } },
    );

    // Shares and teams for Bob (user-2):
    ctx.sessionShares.push({ server_id: 'srv-src', session_name: 'deck_proj_brain', target_user_id: 'user-2', role: 'participant', expires_at: null });
    ctx.machineGroupTeams.push({ server_id: 'srv-team', team_id: 'team-1', user_id: 'user-2', owner_user_id: 'user-1', role: 'member' });
    ctx.serverShares.push({ server_id: 'srv-shr-full', target_user_id: 'user-2', role: 'viewer', expires_at: null });
    ctx.sessionShares.push({ server_id: 'srv-shr-full', session_name: 'deck_proj_brain', target_user_id: 'user-2', role: 'participant', expires_at: null });
    ctx.sessionShares.push({ server_id: 'srv-shr-full', session_name: 'deck_secret_brain', target_user_id: 'user-2', role: 'viewer', expires_at: null });
    ctx.sessionShares.push({ server_id: 'srv-shr-tab', session_name: 'deck_shared_brain', target_user_id: 'user-2', role: 'participant', expires_at: null });
    ctx.subSessionShares.push({ server_id: 'srv-alice-priv', sub_session_id: 'sub1', target_user_id: 'user-2', role: 'participant', expires_at: null });

    ctx.tasks.push(
      { server_id: 'srv-src', task_id: 'tsk_src_shared', project_name: 'proj', brain_session: 'deck_proj_brain', brain_label: 'SrcProj', title: 'Src Shared', status: 'working', round: 1, checklist_total: 0, checklist_implemented: 0, checklist_audited: 0, live_summary: null, is_terminal: false, needs_attention: false, updated_at: now },
      { server_id: 'srv-src', task_id: 'tsk_src_secret', project_name: 'proj', brain_session: 'deck_secret_src_brain', brain_label: 'SrcSecret', title: 'Src Secret', status: 'working', round: 1, checklist_total: 0, checklist_implemented: 0, checklist_audited: 0, live_summary: null, is_terminal: false, needs_attention: false, updated_at: now },
      { server_id: 'srv-alice-priv', task_id: 'tsk_alice_priv', project_name: 'proj', brain_session: 'deck_proj_brain', brain_label: 'AlicePriv', title: 'Alice Priv', status: 'working', round: 1, checklist_total: 0, checklist_implemented: 0, checklist_audited: 0, live_summary: null, is_terminal: false, needs_attention: false, updated_at: now },
      { server_id: 'srv-shr-full', task_id: 'tsk_full_ok', project_name: 'proj', brain_session: 'deck_proj_brain', brain_label: 'FullAllowed', title: 'Full OK', status: 'working', round: 1, checklist_total: 0, checklist_implemented: 0, checklist_audited: 0, live_summary: null, is_terminal: false, needs_attention: false, updated_at: now },
      { server_id: 'srv-shr-full', task_id: 'tsk_full_downgraded', project_name: 'proj', brain_session: 'deck_secret_brain', brain_label: 'Downgraded', title: 'Downgraded', status: 'working', round: 1, checklist_total: 0, checklist_implemented: 0, checklist_audited: 0, live_summary: null, is_terminal: false, needs_attention: false, updated_at: now },
      { server_id: 'srv-shr-tab', task_id: 'tsk_tab_ok', project_name: 'proj', brain_session: 'deck_shared_brain', brain_label: 'TabAllowed', title: 'Tab OK', status: 'working', round: 1, checklist_total: 0, checklist_implemented: 0, checklist_audited: 0, live_summary: null, is_terminal: false, needs_attention: false, updated_at: now },
      { server_id: 'srv-shr-tab', task_id: 'tsk_tab_sibling', project_name: 'proj', brain_session: 'deck_private_brain', brain_label: 'TabSibling', title: 'Tab Sibling', status: 'working', round: 1, checklist_total: 0, checklist_implemented: 0, checklist_audited: 0, live_summary: null, is_terminal: false, needs_attention: false, updated_at: now },
    );

    const app = buildApp(ctx.env);
    const bobSrcAuth = await issueSharedMachineAuthorityForSession(ctx.env.DB, {
      actorUserId: 'user-2',
      sourceServerId: 'srv-src',
      sessionName: 'deck_proj_brain',
      shareTarget: { kind: 'main', serverId: 'srv-src', sessionName: 'deck_proj_brain' },
      actionId: 'act-bob-src',
    });
    expect(bobSrcAuth).toBeTruthy();

    // 1. /targets under Bob's participant turn returns ONLY Bob's own/team/participant servers and allowed sessions,
    // strictly isolating selfServer quota, downgraded viewer sessions, sibling sessions, sub_session_shares, and org_oversight:
    const bobTargetsRes = await app.request('/api/collab/targets?sameProjectOnly=false', {
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobSrcAuth! },
    });
    expect(bobTargetsRes.status).toBe(200);
    const bobTargets = await bobTargetsRes.json() as {
      selfServer: { quotaSummary: { providers: Array<{ agentType: string }> } | null };
      servers: Array<{
        serverId: string;
        sessions: Array<{ name: string }>;
        quotaSummary: { providers: Array<{ agentType: string }> } | null;
      }>;
    };
    expect(bobTargets.selfServer.quotaSummary?.providers.map((p) => p.agentType)).toEqual(['claude-code-sdk']);
    expect(bobTargets.servers.map((s) => s.serverId).sort()).toEqual(['srv-bob-own', 'srv-shr-full', 'srv-shr-tab', 'srv-team']);
    const shrFullEntry = bobTargets.servers.find((s) => s.serverId === 'srv-shr-full')!;
    expect(shrFullEntry.sessions.map((s) => s.name)).toEqual(['deck_proj_brain']);
    expect(shrFullEntry.quotaSummary?.providers.map((p) => p.agentType)).toEqual(['claude-code-sdk']);
    const shrTabEntry = bobTargets.servers.find((s) => s.serverId === 'srv-shr-tab')!;
    expect(shrTabEntry.sessions.map((s) => s.name)).toEqual(['deck_shared_brain']);
    expect(shrTabEntry.quotaSummary?.providers.map((p) => p.agentType)).toEqual(['claude-code-sdk']);

    // 2. /tasks under Bob's turn returns ONLY tasks tied to allowed main sessions (never tsk_src_secret, tsk_alice_priv, tsk_full_downgraded, tsk_tab_sibling):
    const bobTasksRes = await app.request('/api/collab/tasks?sameProjectOnly=false', {
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobSrcAuth! },
    });
    expect(bobTasksRes.status).toBe(200);
    const bobTasks = await bobTasksRes.json() as { tasks: Array<{ taskId: string }> };
    expect(bobTasks.tasks.map((t) => t.taskId).sort()).toEqual(['tsk_full_ok', 'tsk_src_shared', 'tsk_tab_ok']);

    // /task rejects downgraded, sibling, and unshared tasks as 404 without leaking:
    for (const forbiddenTaskId of ['tsk_src_secret', 'tsk_alice_priv', 'tsk_full_downgraded', 'tsk_tab_sibling']) {
      expect((await app.request(`/api/collab/task?taskId=${forbiddenTaskId}`, {
        headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobSrcAuth! },
      })).status).toBe(404);
    }

    // 3. Auto-Brain resolution on srv-shr-tab resolves unambiguously to deck_shared_brain (NOT 409 from hidden deck_private_brain!)
    // and rejects explicit targetSession=deck_private_brain / deck_secret_brain:
    await attachMockDaemonBridge(ctx, 'srv-shr-tab', tokShrTab, { capabilities: [COLLAB_PARTICIPANT_INBOUND_CAPABILITY_V1] });
    await attachMockDaemonBridge(ctx, 'srv-shr-full', tokShrFull, { capabilities: [COLLAB_PARTICIPANT_INBOUND_CAPABILITY_V1] });
    const teamConn = await attachMockDaemonBridge(ctx, 'srv-team', tokTeam, { capabilities: [COLLAB_PARTICIPANT_INBOUND_CAPABILITY_V1] });

    const tabSendAutoRes = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobSrcAuth! },
      body: JSON.stringify({ targetServer: 'srv-shr-tab', fromSession: 'deck_proj_brain', fromProject: 'proj', message: 'hi tab', idempotencyKey: 'shared-idem-1' }),
    });
    expect(tabSendAutoRes.status).toBe(201);
    expect((await tabSendAutoRes.json() as { toSession: string }).toSession).toBe('deck_shared_brain');

    expect((await app.request('/api/collab/messages', {
      method: 'POST',
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobSrcAuth! },
      body: JSON.stringify({ targetServer: 'srv-shr-tab', targetSession: 'deck_private_brain', message: 'nope' }),
    })).status).toBe(404);
    expect((await app.request('/api/collab/messages', {
      method: 'POST',
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobSrcAuth! },
      body: JSON.stringify({ targetServer: 'srv-shr-full', targetSession: 'deck_secret_brain', message: 'nope' }),
    })).status).toBe(404);
    expect((await app.request('/api/collab/session-history?targetServer=srv-shr-tab&targetSession=deck_private_brain', {
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobSrcAuth! },
    })).status).toBe(404);

    // 4. Per-user idempotency: Alice (owner) sending from the SAME srv-src with the SAME idempotencyKey='shared-idem-1' MUST succeed independently!
    const aliceSrcAuth = await issueOwnerMachineAuthorityForSession(ctx.env.DB, {
      actorUserId: 'user-1',
      sourceServerId: 'srv-src',
      sessionName: 'deck_proj_brain',
      actionId: 'act-alice-src',
    });
    const aliceSendSameIdem = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: aliceSrcAuth! },
      body: JSON.stringify({ targetServer: 'srv-shr-tab', targetSession: 'deck_shared_brain', fromSession: 'deck_proj_brain', fromProject: 'proj', message: 'alice msg', idempotencyKey: 'shared-idem-1' }),
    });
    expect(aliceSendSameIdem.status).toBe(201);
    // Minting Alice's owner turn on the same tree invalidated Bob's older grant (turn-switch boundary):
    const staleBobRes = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobSrcAuth! },
      body: JSON.stringify({ targetServer: 'srv-shr-tab', fromSession: 'deck_proj_brain', fromProject: 'proj', message: 'hi tab', idempotencyKey: 'shared-idem-1' }),
    });
    expect(staleBobRes.status).toBe(403);
    expect(staleBobRes.headers.get(AUTHORITY_DENIAL_HEADER)).toBe(TURN_AUTHORITY_INVALIDATED_REASON);

    // Re-issue Bob's turn authority so Bob replays the same idempotencyKey -> deduplicates cleanly (never collides with Alice's row):
    const bobSrcAuth2 = await issueSharedMachineAuthorityForSession(ctx.env.DB, {
      actorUserId: 'user-2',
      sourceServerId: 'srv-src',
      sessionName: 'deck_proj_brain',
      shareTarget: { kind: 'main', serverId: 'srv-src', sessionName: 'deck_proj_brain' },
      actionId: 'act-bob-src-2',
    });
    const bobSendSameIdemReplay = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobSrcAuth2! },
      body: JSON.stringify({ targetServer: 'srv-shr-tab', fromSession: 'deck_proj_brain', fromProject: 'proj', message: 'hi tab', idempotencyKey: 'shared-idem-1' }),
    });
    expect(bobSendSameIdemReplay.status).toBe(200);
    expect((await bobSendSameIdemReplay.json() as { deduplicated?: boolean }).deduplicated).toBe(true);

    // 5. Cross-account WS delivery to team member target emits requiresParticipantTurn=true + runtime sharedActor (NO pre-minted trg_);
    // target daemon redeems fresh trg_ only when ready to dispatch via POST /api/collab/messages/:id/redeem:
    const teamSendRes = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobSrcAuth2! },
      body: JSON.stringify({ targetServer: 'srv-team', fromSession: 'deck_proj_brain', fromProject: 'proj', message: 'team hello' }),
    });
    expect(teamSendRes.status).toBe(201);
    const teamSendJson = await teamSendRes.json() as { messageId: string };
    const teamFrame = teamConn.sent.find((f) => f.type === COLLAB_WS_MSG.DELIVER) as {
      message: { requiresParticipantTurn?: boolean; sharedActor?: { actorUserId: string; origin: string; effectiveActorRole: string }; [key: string]: unknown };
    } | undefined;
    expect(teamFrame).toBeDefined();
    expect(teamFrame!.message.requiresParticipantTurn).toBe(true);
    expect(teamFrame!.message[SHARED_MACHINE_AUTHORITY_FIELD]).toBeUndefined();
    expect(teamFrame!.message.sharedActor).toMatchObject({
      actorUserId: 'user-2',
      origin: 'server-member',
      effectiveActorRole: 'participant',
    });
    // Redeem endpoint mints runtime trg_ just-in-time before target dispatch:
    const redeemTeamRes = await app.request(`/api/collab/messages/${teamSendJson.messageId}/redeem?serverId=srv-team`, {
      method: 'POST',
      headers: daemonHeaders('srv-team', tokTeam),
    });
    expect(redeemTeamRes.status).toBe(200);
    const redeemTeamJson = await redeemTeamRes.json() as {
      ok: boolean;
      sharedActor: { actorUserId: string; origin: string };
      [key: string]: unknown;
    };
    const mintedToken = redeemTeamJson[SHARED_MACHINE_AUTHORITY_FIELD] as string;
    expect(typeof mintedToken).toBe('string');
    expect(mintedToken.startsWith('trg_')).toBe(true);
    // DB row never stores turn authority token:
    for (const storedRow of ctx.messages.values()) {
      expect((storedRow as unknown as Record<string, unknown>)[SHARED_MACHINE_AUTHORITY_FIELD]).toBeUndefined();
    }
    // Verify minted trg_ re-validates on target daemon via resolveSharedMachineAuthority:
    const verified = await resolveSharedMachineAuthority(ctx.env.DB, {
      token: mintedToken,
      authenticatedSourceServerId: 'srv-team',
      sourceOwnerUserId: 'user-1',
      now,
    });
    expect(verified).toMatchObject({ kind: 'participant', actorUserId: 'user-2' });

    // 6. Legacy daemon WITHOUT COLLAB_PARTICIPANT_INBOUND_CAPABILITY_V1 (even if advertising TURN_AUTHORITY_REVOKE_CAPABILITY_V1) refuses cross-account delivery fail-closed:
    await attachMockDaemonBridge(ctx, 'srv-team', tokTeam, { capabilities: [TURN_AUTHORITY_REVOKE_CAPABILITY_V1] });
    const teamSendLegacyRes = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobSrcAuth2! },
      body: JSON.stringify({ targetServer: 'srv-team', fromSession: 'deck_proj_brain', fromProject: 'proj', message: 'legacy fail closed' }),
    });
    expect(teamSendLegacyRes.status).toBe(201);
    const legacyJson = await teamSendLegacyRes.json() as { status: string; messageId: string };
    expect(legacyJson.status).toBe('queued_offline');
    // Calling GET /messages/pending from old capability daemon also omits pending cross-account row:
    const pendingOldCapRes = await app.request('/api/collab/messages/pending?serverId=srv-team', {
      headers: daemonHeaders('srv-team', tokTeam),
    });
    expect(pendingOldCapRes.status).toBe(200);
    const pendingOldCapJson = await pendingOldCapRes.json() as { messages: Array<{ messageId: string }> };
    expect(pendingOldCapJson.messages.some((m) => m.messageId === legacyJson.messageId)).toBe(false);
    // Reconnect WITH COLLAB_PARTICIPANT_INBOUND_CAPABILITY_V1 -> GET /messages/pending returns deferred-redeem payload + sharedActor, then /redeem mints trg_!
    await attachMockDaemonBridge(ctx, 'srv-team', tokTeam, { capabilities: [COLLAB_PARTICIPANT_INBOUND_CAPABILITY_V1] });
    const pendingCrossRes = await app.request('/api/collab/messages/pending?serverId=srv-team', {
      headers: daemonHeaders('srv-team', tokTeam),
    });
    expect(pendingCrossRes.status).toBe(200);
    const pendingCrossJson = await pendingCrossRes.json() as {
      messages: Array<{ messageId: string; requiresParticipantTurn?: boolean; sharedActor?: { actorUserId: string }; [key: string]: unknown }>;
    };
    const crossPending = pendingCrossJson.messages.find((m) => m.messageId === legacyJson.messageId);
    expect(crossPending?.requiresParticipantTurn).toBe(true);
    expect(crossPending?.sharedActor?.actorUserId).toBe('user-2');
    expect(crossPending?.[SHARED_MACHINE_AUTHORITY_FIELD]).toBeUndefined();
    const redeemPendingRes = await app.request(`/api/collab/messages/${legacyJson.messageId}/redeem?serverId=srv-team`, {
      method: 'POST',
      headers: daemonHeaders('srv-team', tokTeam),
    });
    expect(redeemPendingRes.status).toBe(200);
    const redeemPendingJson = await redeemPendingRes.json() as { [key: string]: unknown };
    expect(typeof redeemPendingJson[SHARED_MACHINE_AUTHORITY_FIELD]).toBe('string');

    // 7. Revoked turn authority -> 403 + AUTHORITY_DENIAL_HEADER: TURN_AUTHORITY_INVALIDATED_REASON:
    revokeTurnAuthorityGrantByToken('srv-src', bobSrcAuth2!);
    const revokedRes = await app.request('/api/collab/targets?sameProjectOnly=false', {
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobSrcAuth2! },
    });
    expect(revokedRes.status).toBe(403);
    expect(revokedRes.headers.get(AUTHORITY_DENIAL_HEADER)).toBe(TURN_AUTHORITY_INVALIDATED_REASON);

    // 8. Host CLI Control enabled allows absent turn authority on shared source host as owner:
    ctx.servers.get('srv-src')!.cli_control_enabled = true;
    const cliCtrlRes = await app.request('/api/collab/targets?sameProjectOnly=false', {
      headers: daemonHeaders('srv-src', tokSrc),
    });
    expect(cliCtrlRes.status).toBe(200);

    // 9. Disabled actor account is rejected even with share/team rows:
    ctx.users.set('user-2', { id: 'user-2', status: 'disabled', display_name: 'Bob', username: 'bob' });
    const bobDisabledAuth = await issueSharedMachineAuthorityForSession(ctx.env.DB, {
      actorUserId: 'user-2',
      sourceServerId: 'srv-src',
      sessionName: 'deck_proj_brain',
      shareTarget: { kind: 'main', serverId: 'srv-src', sessionName: 'deck_proj_brain' },
      actionId: 'act-bob-disabled',
    });
    if (bobDisabledAuth) {
      const disRes = await app.request('/api/collab/targets?sameProjectOnly=false', {
        headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobDisabledAuth },
      });
      expect(disRes.status).toBe(403);
    }
  });

  it('defines idempotent 153_cross_server_collab_rpc.sql, handles overlapping teams + sub_sessions without name, enforces whole-server+viewer downgrades, rejects subsession-only callers, and executes true Two-Pod routing and daemon.hello upgrade drain', async () => {
    const migSql = readFileSync(resolve(__dirname, '../src/db/migrations/153_cross_server_collab_rpc.sql'), 'utf8');
    expect(migSql).toContain('imcodes:no-transaction');
    expect(migSql).toContain('CREATE TABLE IF NOT EXISTS cross_server_collab_rpc');
    expect(migSql).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_collab_rpc_expires');

    const ctx = makeCollabTestEnv();
    const now = Date.now();
    const tokSrc = registerServer(ctx, { id: 'srv-src', name: 'src-box', userId: 'user-1', status: 'online', heartbeatAt: now });
    const tokTeamMulti = registerServer(ctx, { id: 'srv-team-multi', name: 'team-multi', userId: 'user-1', status: 'online', heartbeatAt: now });
    const tokSrvDown = registerServer(ctx, { id: 'srv-down', name: 'srv-down', userId: 'user-1', status: 'online', heartbeatAt: now });
    const tokPodB = registerServer(ctx, { id: 'srv-pod-b', name: 'pod-b-box', userId: 'user-1', status: 'online', heartbeatAt: now });

    ctx.users.set('user-1', { id: 'user-1', status: 'active', display_name: 'Alice', username: 'alice' });
    ctx.users.set('user-2', { id: 'user-2', status: 'active', display_name: 'Bob', username: 'bob' });

    ctx.sessions.push(
      { server_id: 'srv-src', name: 'deck_proj_brain', project_name: 'proj', project_dir: '/repo/proj', label: 'SrcProj', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 1 },
      { server_id: 'srv-team-multi', name: 'deck_proj_brain', project_name: 'proj', project_dir: '/repo/proj', label: 'TeamMulti', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 1 },
      { server_id: 'srv-down', name: 'deck_ok_brain', project_name: 'proj', project_dir: '/repo/proj', label: 'AllowedMain', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 1, quota_label: '5h 15%', quota_meta: { primary: { usedPercent: 15, windowDurationMins: 300 } } },
      { server_id: 'srv-down', name: 'deck_downgraded_brain', project_name: 'proj', project_dir: '/repo/proj', label: 'ViewerMain', role: 'brain', agent_type: 'codex-sdk', state: 'idle', created_at: 2, quota_label: '7d 85%', quota_meta: { primary: { usedPercent: 85, windowDurationMins: 10080 } } },
      { server_id: 'srv-pod-b', name: 'deck_pod_b_brain', project_name: 'proj', project_dir: '/repo/proj', label: 'PodB', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 1 },
    );
    // Real sub_sessions rows have (id, server_id, parent_session) and NO name column:
    ctx.subSessions.push(
      { id: 'worker1', server_id: 'srv-src', parent_session: 'deck_proj_brain', type: 'codex-sdk', closed_at: null },
      { id: 'orphan9', server_id: 'srv-src', parent_session: null, type: 'codex-sdk', closed_at: null },
      { id: 'sub-down-child', server_id: 'srv-down', parent_session: 'deck_downgraded_brain', type: 'codex-sdk', closed_at: null, quota_label: '7d 85%', quota_meta: { primary: { usedPercent: 85, windowDurationMins: 10080 } } },
    );

    // Overlapping two teams on srv-team-multi + whole-server participant with direct viewer downgrade on srv-down + sub_session_shares-only on srv-src:sub-only:
    ctx.machineGroupTeams.push(
      { server_id: 'srv-team-multi', team_id: 'team-a', user_id: 'user-2', owner_user_id: 'user-1', role: 'member' },
      { server_id: 'srv-team-multi', team_id: 'team-b', user_id: 'user-2', owner_user_id: 'user-1', role: 'admin' },
    );
    ctx.serverShares.push(
      { id: 'shr-srv-part', server_id: 'srv-down', target_user_id: 'user-2', role: 'participant', expires_at: null },
      { id: 'shr-srv-podb', server_id: 'srv-pod-b', target_user_id: 'user-2', role: 'participant', expires_at: null },
    );
    ctx.sessionShares.push(
      { id: 'shr-src-main', server_id: 'srv-src', session_name: 'deck_proj_brain', target_user_id: 'user-2', role: 'participant', expires_at: null },
      { id: 'shr-down-viewer', server_id: 'srv-down', session_name: 'deck_downgraded_brain', target_user_id: 'user-2', role: 'viewer', expires_at: null },
    );
    ctx.subSessionShares.push(
      { id: 'shr-sub-only', server_id: 'srv-src', sub_session_id: 'orphan9', target_user_id: 'user-2', role: 'participant', expires_at: null },
    );
    ctx.tasks.push(
      { server_id: 'srv-down', task_id: 'tsk_down_ok', project_name: 'proj', brain_session: 'deck_ok_brain', brain_label: 'AllowedMain', title: 'Down OK', status: 'working', round: 1, checklist_total: 0, checklist_implemented: 0, checklist_audited: 0, live_summary: null, is_terminal: false, needs_attention: false, updated_at: now },
      { server_id: 'srv-down', task_id: 'tsk_down_blocked', project_name: 'proj', brain_session: 'deck_downgraded_brain', brain_label: 'ViewerMain', title: 'Down Blocked', status: 'working', round: 1, checklist_total: 0, checklist_implemented: 0, checklist_audited: 0, live_summary: null, is_terminal: false, needs_attention: false, updated_at: now },
      { server_id: 'srv-pod-b', task_id: 'tsk_pod_b', project_name: 'proj', brain_session: 'deck_pod_b_brain', brain_label: 'PodB', title: 'Pod B Task', status: 'working', round: 1, checklist_total: 0, checklist_implemented: 0, checklist_audited: 0, live_summary: null, is_terminal: false, needs_attention: false, updated_at: now },
    );

    const app = buildApp(ctx.env);

    // A. sub_session_shares-only caller MUST be rejected across all 5 endpoints with zero DB inserts:
    const bobSubOnlyAuth = await issueSharedMachineAuthorityForSession(ctx.env.DB, {
      actorUserId: 'user-2',
      sourceServerId: 'srv-src',
      sessionName: 'deck_sub_orphan9',
      shareTarget: { kind: 'subsession', serverId: 'srv-src', subSessionId: 'orphan9' },
      actionId: 'act-sub-only',
    });
    expect(bobSubOnlyAuth).toBeTruthy();
    expect((await app.request('/api/collab/targets?sameProjectOnly=false', {
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobSubOnlyAuth! },
    })).status).toBe(403);
    expect((await app.request('/api/collab/tasks?includeSelf=true&sameProjectOnly=false', {
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobSubOnlyAuth! },
    })).status).toBe(403);
    expect((await app.request('/api/collab/task?targetServer=srv-down&taskId=tsk_down_ok', {
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobSubOnlyAuth! },
    })).status).toBe(403);
    expect((await app.request('/api/collab/session-history?targetServer=srv-down&targetSession=deck_ok_brain', {
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobSubOnlyAuth! },
    })).status).toBe(403);
    const subOnlyPost = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobSubOnlyAuth! },
      body: JSON.stringify({ targetServer: 'srv-down', targetSession: 'deck_ok_brain', fromSession: 'deck_sub_orphan9', message: 'sub only' }),
    });
    expect(subOnlyPost.status).toBe(403);
    expect(ctx.messages.size).toBe(0);

    // B. Authorized child sub-session (deck_sub_worker1 -> parent deck_proj_brain) succeeds and resolves real sub_sessions.id:
    const bobWorkerAuth = await issueSharedMachineAuthorityForSession(ctx.env.DB, {
      actorUserId: 'user-2',
      sourceServerId: 'srv-src',
      sessionName: 'deck_sub_worker1',
      shareTarget: { kind: 'main', serverId: 'srv-src', sessionName: 'deck_proj_brain' },
      actionId: 'act-worker1',
    });
    expect(bobWorkerAuth).toBeTruthy();

    // Overlapping teams return srv-team-multi cleanly (no 42P10) AND whole-server participant + direct viewer downgrade excludes deck_downgraded_brain:
    const targetsRes = await app.request('/api/collab/targets?sameProjectOnly=false', {
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobWorkerAuth! },
    });
    expect(targetsRes.status).toBe(200);
    const targetsJson = await targetsRes.json() as {
      servers: Array<{ serverId: string; sessions: Array<{ name: string }>; quotaSummary?: { providers: Array<{ primaryUsedPercent?: number }> } | null }>;
    };
    const multiSrv = targetsJson.servers.find((s) => s.serverId === 'srv-team-multi');
    expect(multiSrv).toBeDefined();
    const downSrv = targetsJson.servers.find((s) => s.serverId === 'srv-down');
    expect(downSrv).toBeDefined();
    expect(downSrv!.sessions.map((s) => s.name)).toEqual(['deck_ok_brain']);
    expect(downSrv!.quotaSummary?.providers.map((p) => p.agentType)).toEqual(['claude-code-sdk']);

    const tasksRes = await app.request('/api/collab/tasks?includeSelf=true&sameProjectOnly=false', {
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobWorkerAuth! },
    });
    expect(tasksRes.status).toBe(200);
    const tasksJson = await tasksRes.json() as { tasks: Array<{ taskId: string }> };
    expect(tasksJson.tasks.some((t) => t.taskId === 'tsk_down_ok')).toBe(true);
    expect(tasksJson.tasks.some((t) => t.taskId === 'tsk_down_blocked')).toBe(false);

    // Direct viewer downgraded session blocked on /task, /session-history, and POST /messages (with 0 DB writes):
    expect((await app.request('/api/collab/task?targetServer=srv-down&taskId=tsk_down_blocked', {
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobWorkerAuth! },
    })).status).toBe(404);
    expect((await app.request('/api/collab/session-history?targetServer=srv-down&targetSession=deck_downgraded_brain', {
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobWorkerAuth! },
    })).status).toBe(404);
    expect((await app.request('/api/collab/messages', {
      method: 'POST',
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobWorkerAuth! },
      body: JSON.stringify({ targetServer: 'srv-down', targetSession: 'deck_downgraded_brain', fromSession: 'deck_sub_worker1', fromProject: 'proj', message: 'downgraded' }),
    })).status).toBe(404);
    expect(ctx.messages.size).toBe(0);

    // Revoking ONLY the viewer downgrade immediately restores access to deck_downgraded_brain + tsk_down_blocked:
    ctx.sessionShares.splice(ctx.sessionShares.findIndex((s) => s.id === 'shr-down-viewer'), 1);
    const restoredTargets = await (await app.request('/api/collab/targets?sameProjectOnly=false', {
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobWorkerAuth! },
    })).json() as { servers: Array<{ serverId: string; sessions: Array<{ name: string }> }> };
    expect(restoredTargets.servers.find((s) => s.serverId === 'srv-down')!.sessions.map((s) => s.name)).toEqual(['deck_ok_brain', 'deck_downgraded_brain']);
    // Re-add viewer downgrade after enqueueing a message for deck_downgraded_brain -> post-enqueue pending/redeem refuses it!
    await attachMockDaemonBridge(ctx, 'srv-down', tokSrvDown, { capabilities: [TURN_AUTHORITY_REVOKE_CAPABILITY_V1] });
    const queuedForDown = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobWorkerAuth! },
      body: JSON.stringify({ targetServer: 'srv-down', targetSession: 'deck_downgraded_brain', fromSession: 'deck_sub_worker1', fromProject: 'proj', message: 'before downgrade' }),
    });
    expect(queuedForDown.status).toBe(201);
    const queuedDownJson = await queuedForDown.json() as { status: string; messageId: string };
    // srv-down has only TURN_AUTHORITY_REVOKE_CAPABILITY_V1, so cross-account delivery held offline!
    expect(queuedDownJson.status).toBe('queued_offline');
    // Reconnect srv-down with COLLAB_PARTICIPANT_INBOUND_CAPABILITY_V1 via daemon.hello, AFTER inserting viewer downgrade again -> drain MUST skip downgraded row and /redeem MUST return 403!
    ctx.sessionShares.push({ id: 'shr-down-viewer-2', server_id: 'srv-down', session_name: 'deck_downgraded_brain', target_user_id: 'user-2', role: 'viewer', expires_at: null });
    const downBridgeConn = await attachMockDaemonBridge(ctx, 'srv-down', tokSrvDown, { capabilities: [COLLAB_PARTICIPANT_INBOUND_CAPABILITY_V1] });
    expect(downBridgeConn.sent.some((f) => f.type === COLLAB_WS_MSG.DELIVER && (f.message as { messageId?: string }).messageId === queuedDownJson.messageId)).toBe(false);
    const redeemDowngraded = await app.request(`/api/collab/messages/${queuedDownJson.messageId}/redeem?serverId=srv-down`, {
      method: 'POST',
      headers: daemonHeaders('srv-down', tokSrvDown),
    });
    expect(redeemDowngraded.status).toBe(403);

    // Unauthorized sibling/wrong fromSession on srv-src rejected before DB INSERT:
    const badFrom = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobWorkerAuth! },
      body: JSON.stringify({ targetServer: 'srv-down', targetSession: 'deck_ok_brain', fromSession: 'deck_other_brain', fromProject: 'proj', message: 'spoof source' }),
    });
    expect(badFrom.status).toBe(403);

    // Valid replyToSession from child sub-session (deck_sub_worker1) succeeds without hitting nonexistent sub_sessions.name!
    const validChildPost = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobWorkerAuth! },
      body: JSON.stringify({ targetServer: 'srv-down', targetSession: 'deck_ok_brain', fromSession: 'deck_sub_worker1', fromProject: 'proj', replyToSession: true, message: 'from child subsession' }),
    });
    expect(validChildPost.status).toBe(201);
    const validChildJson = await validChildPost.json() as { messageId: string };
    // Because srv-down connected via daemon.hello with COLLAB_PARTICIPANT_INBOUND_CAPABILITY_V1, verify queued messages drain on upgrade:
    const downDeliver = downBridgeConn.sent.find((f) => f.type === COLLAB_WS_MSG.DELIVER && (f.message as { messageId?: string }).messageId === validChildJson.messageId);
    expect(downDeliver).toBeDefined();

    // Also test non-upgraded -> live daemon.hello upgrade triggers automatic drain on WsBridge:
    const oldHelloConn = await attachMockDaemonBridge(ctx, 'srv-down', tokSrvDown, { capabilities: [TURN_AUTHORITY_REVOKE_CAPABILITY_V1] });
    const queuedForUpgradeRes = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobWorkerAuth! },
      body: JSON.stringify({ targetServer: 'srv-down', targetSession: 'deck_ok_brain', fromSession: 'deck_sub_worker1', fromProject: 'proj', message: 'queued while old cap' }),
    });
    expect(queuedForUpgradeRes.status).toBe(201);
    const queuedForUpgradeJson = await queuedForUpgradeRes.json() as { status: string; messageId: string };
    expect(queuedForUpgradeJson.status).toBe('queued_offline');
    // Upgrade the SAME socket via daemon.hello (without re-authenticating WS):
    oldHelloConn.emitRaw({
      type: 'daemon.hello',
      daemonId: 'srv-down',
      helloEpoch: 2,
      sentAt: Date.now(),
      capabilities: [COLLAB_PARTICIPANT_INBOUND_CAPABILITY_V1],
    });
    for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r));
    expect(oldHelloConn.sent.some((f) => f.type === COLLAB_WS_MSG.DELIVER && (f.message as { messageId?: string }).messageId === queuedForUpgradeJson.messageId)).toBe(true);

    // C. TRUE TWO-POD TEST: Pod A owns srv-src + TurnAuthorityGrantStore A; Pod B owns srv-pod-b + TurnAuthorityGrantStore B.
    const subscribers = new Map<string, Set<(payload: string) => void>>();
    const makeBus = () => ({
      start: async () => {},
      stop: async () => {},
      subscribe: async (channel: string, handler: (payload: string) => void) => {
        let set = subscribers.get(channel);
        if (!set) {
          set = new Set();
          subscribers.set(channel, set);
        }
        set.add(handler);
        return () => { set?.delete(handler); };
      },
      publish: async (channel: string, payload: string) => {
        for (const handler of subscribers.get(channel) ?? []) handler(payload);
      },
    });
    const podAGrants = createTurnAuthorityGrantStoreForTests();
    const podBGrants = createTurnAuthorityGrantStoreForTests();
    const podABridges = new Map<string, WsBridge>();
    const podBBridges = new Map<string, WsBridge>();

    const podABridgeSrc = WsBridge.createIsolatedForTests('srv-src');
    podABridges.set('srv-src', podABridgeSrc);
    const podBBridgeTgt = WsBridge.createIsolatedForTests('srv-pod-b');
    podBBridges.set('srv-pod-b', podBBridgeTgt);

    const podARebalancer = new DaemonPodRebalancer({
      podId: () => 'pod-a',
      clusterPubSubBus: makeBus(),
      findBridge: (serverId) => podABridges.get(serverId),
    });
    const podBRebalancer = new DaemonPodRebalancer({
      podId: () => 'pod-b',
      clusterPubSubBus: makeBus(),
      findBridge: (serverId) => podBBridges.get(serverId),
    });

    const attachOnPodBridge = async (bridge: WsBridge, serverId: string, token: string, capabilities: string[]) => {
      const sent: Array<Record<string, unknown>> = [];
      class PodMockWs extends EventEmitter {
        readyState = 1;
        send(raw: string) { sent.push(JSON.parse(raw)); }
        close() { this.readyState = 3; this.emit('close'); }
        terminate() { this.readyState = 3; this.emit('close'); }
      }
      const ws = new PodMockWs();
      bridge.handleDaemonConnection(ws as never, ctx.db, ctx.env);
      ws.emit('message', JSON.stringify({ type: 'auth', serverId, token }));
      for (let i = 0; i < 6; i += 1) await new Promise((r) => process.nextTick(r));
      ws.emit('message', JSON.stringify({
        type: 'daemon.hello',
        daemonId: serverId,
        helloEpoch: 1,
        sentAt: Date.now(),
        capabilities,
      }));
      await new Promise((r) => setImmediate(r));
      return {
        sent,
        close: () => ws.close(),
        emitRaw: (frame: Record<string, unknown>) => ws.emit('message', JSON.stringify(frame)),
      };
    };

    await podARebalancer.start(undefined, ctx.db);
    await podBRebalancer.start(undefined, ctx.db);
    let podASrcSock: Awaited<ReturnType<typeof attachOnPodBridge>> | null = null;
    let podBTgtSock: Awaited<ReturnType<typeof attachOnPodBridge>> | null = null;
    try {
      podASrcSock = await attachOnPodBridge(podABridgeSrc, 'srv-src', tokSrc, [COLLAB_PARTICIPANT_INBOUND_CAPABILITY_V1]);
      podBTgtSock = await attachOnPodBridge(podBBridgeTgt, 'srv-pod-b', tokPodB, [COLLAB_PARTICIPANT_INBOUND_CAPABILITY_V1]);
      expect(podABridgeSrc.isDaemonConnected()).toBe(true);
      expect(podBBridgeTgt.isDaemonConnected()).toBe(true);

      const makeAskOnPod = (bridges: Map<string, WsBridge>) => async (
        targetServerId: string,
        frame: Record<string, unknown> & { requestId: string },
        timeoutMs: number,
      ): Promise<{ reply: Record<string, unknown> } | { error: string }> => {
        const b = bridges.get(targetServerId);
        if (!b || !b.isDaemonConnected()) return { error: 'daemon_offline' };
        try {
          const reply = await b.sendMachineConfigRequest(frame, timeoutMs);
          // eslint-disable-next-line @typescript-eslint/no-unused-vars
          const { requestId: _r, type: _t, ...rest } = reply;
          return { reply: rest };
        } catch (err) {
          return { error: err instanceof Error ? err.message : 'daemon_offline' };
        }
      };

      // Register Pod B RPC listener via cluster bus -> executes handleCollabRpcOnPod inside Pod B's runtime + grant store!
      const unsubPodBRpc = subscribers.get(COLLAB_RPC_NOTIFY_CHANNEL);
      expect(unsubPodBRpc).toBeDefined();
      const unsubBusRpc = await makeBus().subscribe(COLLAB_RPC_NOTIFY_CHANNEL, (raw) => {
        const note = JSON.parse(raw) as { kind: 'req' | 'res'; requestId: string; targetServerId?: string };
        if (note.kind === 'req' && note.targetServerId === 'srv-pod-b') {
          void withTurnAuthorityGrantStoreForTests(podBGrants, () =>
            withCollabPodRuntimeForTests({
              rebalancer: podBRebalancer,
              getBridge: (sid) => podBBridges.get(sid) ?? WsBridge.createIsolatedForTests(sid),
              askOwnedDaemonFn: makeAskOnPod(podBBridges),
            }, () => handleCollabRpcOnPod(ctx.db, note)));
        }
      });

      const bobPodAAuth = await withTurnAuthorityGrantStoreForTests(podAGrants, () =>
        issueSharedMachineAuthorityForSession(ctx.env.DB, {
          actorUserId: 'user-2',
          sourceServerId: 'srv-src',
          sessionName: 'deck_proj_brain',
          shareTarget: { kind: 'main', serverId: 'srv-src', sessionName: 'deck_proj_brain' },
          actionId: 'act-two-pod',
        }));
      expect(bobPodAAuth).toBeTruthy();

      const runOnPodA = <T,>(fn: () => Promise<T>): Promise<T> => withTurnAuthorityGrantStoreForTests(podAGrants, () =>
        withCollabPodRuntimeForTests({
          rebalancer: podARebalancer,
          getBridge: (sid) => podABridges.get(sid) ?? WsBridge.createIsolatedForTests(sid),
          askOwnedDaemonFn: makeAskOnPod(podABridges),
        }, fn));
      const runOnPodB = <T,>(fn: () => Promise<T>): Promise<T> => withTurnAuthorityGrantStoreForTests(podBGrants, () =>
        withCollabPodRuntimeForTests({
          rebalancer: podBRebalancer,
          getBridge: (sid) => podBBridges.get(sid) ?? WsBridge.createIsolatedForTests(sid),
          askOwnedDaemonFn: makeAskOnPod(podBBridges),
        }, fn));

      // Verify Pod A can hit /task?serverId=srv-src for srv-pod-b (Pod B daemon responds over cross_server_collab_rpc):
      const podBTaskPromise = runOnPodA(() => app.request('/api/collab/task?serverId=srv-src&targetServer=srv-pod-b&taskId=tsk_pod_b', {
        headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobPodAAuth! },
      }));
      // Wait for Pod B daemon task-brief request & respond with large detail:
      let podBTaskReq: { requestId?: string } | undefined;
      for (let i = 0; i < 20; i += 1) {
        podBTaskReq = podBTgtSock.sent.find((f) => f.type === TASK_PAIR_BRIEF_MSG.REQUEST) as { requestId?: string } | undefined;
        if (podBTaskReq) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(podBTaskReq?.requestId).toBeTruthy();
      await runOnPodB(async () => {
        podBTgtSock.emitRaw({
          type: TASK_PAIR_BRIEF_MSG.RESPONSE,
          requestId: podBTaskReq!.requestId,
          ok: true,
          taskId: 'tsk_pod_b',
          brief: 'POD_B_CROSS_RPC_BRIEF',
          checklistItems: [],
        });
      });
      const podBTaskRes = await podBTaskPromise;
      expect(podBTaskRes.status).toBe(200);
      expect((await podBTaskRes.json() as { task: { brief: string } }).task.brief).toBe('POD_B_CROSS_RPC_BRIEF');

      // Verify >8 KiB history payload survives cross_server_collab_rpc via Pod A -> Pod B -> srv-pod-b!
      const hugeHistoryText = 'X'.repeat(12_000);
      const podBHistPromise = runOnPodA(() => app.request('/api/collab/session-history?serverId=srv-src&targetServer=srv-pod-b&targetSession=deck_pod_b_brain', {
        headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobPodAAuth! },
      }));
      let podBHistReq: { correlationId?: string } | undefined;
      for (let i = 0; i < 20; i += 1) {
        podBHistReq = podBTgtSock.sent.find((f) => f.type === COLLAB_WS_MSG.HISTORY_REQUEST) as { correlationId?: string } | undefined;
        if (podBHistReq) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(podBHistReq?.correlationId).toBeTruthy();
      await runOnPodB(async () => {
        podBTgtSock.emitRaw({
          type: COLLAB_WS_MSG.HISTORY_RESPONSE,
          correlationId: podBHistReq!.correlationId,
          ok: true,
          kind: 'text',
          sessionName: 'deck_pod_b_brain',
          messages: [{ role: 'assistant', text: hugeHistoryText, ts: 1 }],
          truncated: false,
        });
      });
      const podBHistRes = await podBHistPromise;
      expect(podBHistRes.status).toBe(200);
      const podBHistJson = await podBHistRes.json() as { messages: Array<{ text: string }> };
      expect(podBHistJson.messages[0]?.text.length).toBe(12_000);

      // Verify Two-Pod POST /messages on Pod A -> PG NOTIFY delivers on Pod B -> /redeem on Pod B mints Pod B trg_!
      const twoPodSendRes = await runOnPodA(() => app.request('/api/collab/messages?serverId=srv-src', {
        method: 'POST',
        headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobPodAAuth! },
        body: JSON.stringify({ targetServer: 'srv-pod-b', fromSession: 'deck_proj_brain', fromProject: 'proj', message: 'hello pod B' }),
      }));
      expect(twoPodSendRes.status).toBe(201);
      const twoPodSendJson = await twoPodSendRes.json() as { messageId: string };
      // Simulate Pod B receiving PG NOTIFY and delivering locally on Pod B:
      await runOnPodB(() => deliverPendingCollabMessageOnPod(ctx.db, twoPodSendJson.messageId, 'srv-pod-b'));
      const podBDeliver = podBTgtSock.sent.find((f) => f.type === COLLAB_WS_MSG.DELIVER && (f.message as { messageId?: string }).messageId === twoPodSendJson.messageId) as {
        message: { requiresParticipantTurn?: boolean; [key: string]: unknown };
      } | undefined;
      expect(podBDeliver?.message.requiresParticipantTurn).toBe(true);
      expect(podBDeliver?.message[SHARED_MACHINE_AUTHORITY_FIELD]).toBeUndefined();
      // Redeem happens on Pod B (routing ?serverId=srv-pod-b) and mints trg_ inside Pod B's grant store!
      const podBRedeemRes = await runOnPodB(() => app.request(`/api/collab/messages/${twoPodSendJson.messageId}/redeem?serverId=srv-pod-b`, {
        method: 'POST',
        headers: daemonHeaders('srv-pod-b', tokPodB),
      }));
      expect(podBRedeemRes.status).toBe(200);
      const podBRedeemJson = await podBRedeemRes.json() as { [key: string]: unknown };
      const podBToken = podBRedeemJson[SHARED_MACHINE_AUTHORITY_FIELD] as string;
      expect(typeof podBToken).toBe('string');
      expect(podBToken.startsWith('trg_')).toBe(true);
      expect(await withTurnAuthorityGrantStoreForTests(podBGrants, () => resolveSharedMachineAuthority(ctx.env.DB, {
        token: podBToken,
        authenticatedSourceServerId: 'srv-pod-b',
        sourceOwnerUserId: 'user-1',
      }))).toMatchObject({ kind: 'participant', actorUserId: 'user-2' });

      // Mid-flight revoke on Pod A after cross-pod RPC starts -> Pod A fails closed 403 even after Pod B responds!
      const midFlightHistPromise = runOnPodA(() => app.request('/api/collab/session-history?serverId=srv-src&targetServer=srv-pod-b&targetSession=deck_pod_b_brain', {
        headers: { ...daemonHeaders('srv-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobPodAAuth! },
      }));
      let hist2Req: { correlationId?: string } | undefined;
      for (let i = 0; i < 20; i += 1) {
        hist2Req = podBTgtSock.sent.filter((f) => f.type === COLLAB_WS_MSG.HISTORY_REQUEST).slice(1)[0] as { correlationId?: string } | undefined;
        if (hist2Req) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(hist2Req?.correlationId).toBeTruthy();
      await withTurnAuthorityGrantStoreForTests(podAGrants, async () => {
        revokeTurnAuthorityGrantByToken('srv-src', bobPodAAuth!);
      });
      await runOnPodB(async () => {
        podBTgtSock.emitRaw({
          type: COLLAB_WS_MSG.HISTORY_RESPONSE,
          correlationId: hist2Req!.correlationId,
          ok: true,
          kind: 'text',
          sessionName: 'deck_pod_b_brain',
          messages: [{ role: 'assistant', text: 'must-not-leak-after-revoke', ts: 2 }],
          truncated: false,
        });
      });
      const midFlightRes = await midFlightHistPromise;
      expect(midFlightRes.status).toBe(403);

      await unsubBusRpc();
    } finally {
      podASrcSock?.close();
      podBTgtSock?.close();
      await podARebalancer.stop();
      await podBRebalancer.stop();
    }
  });

  it('authorizes server_shares(participant) from real subsession shareTarget and re-verifies downgraded server_share source session on deferred delivery (P0 #3 & P0 #4)', async () => {
    const ctx = makeCollabTestEnv();
    const now = Date.now();
    const tokSrc = registerServer(ctx, { id: 'srv-p3-src', name: 'p3-src', userId: 'user-1', status: 'online', heartbeatAt: now });
    // Target starts offline so messages enqueue as pending and require deferred eligibility check on drain/redeem.
    const tokTgt = registerServer(ctx, { id: 'srv-p3-tgt', name: 'p3-tgt', userId: 'user-1', status: 'offline', heartbeatAt: now });

    ctx.users.set('user-1', { id: 'user-1', status: 'active', display_name: 'Alice', username: 'alice' });
    ctx.users.set('user-2', { id: 'user-2', status: 'active', display_name: 'Bob', username: 'bob' });

    ctx.sessions.push(
      { server_id: 'srv-p3-src', name: 'deck_m_main', project_name: 'proj', project_dir: '/repo/proj', label: 'MainM', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 1 },
      { server_id: 'srv-p3-src', name: 'deck_sib_main', project_name: 'proj', project_dir: '/repo/proj', label: 'SiblingMain', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 2 },
      { server_id: 'srv-p3-src', name: 'deck_down_main', project_name: 'proj', project_dir: '/repo/proj', label: 'DownMain', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 3 },
      { server_id: 'srv-p3-tgt', name: 'deck_tgt_brain', project_name: 'proj', project_dir: '/repo/proj', label: 'TargetBrain', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 4 },
    );
    ctx.subSessions.push(
      { id: 'w_ok', server_id: 'srv-p3-src', parent_session: 'deck_m_main', type: 'codex-sdk', closed_at: null },
      { id: 'w_down', server_id: 'srv-p3-src', parent_session: 'deck_down_main', type: 'codex-sdk', closed_at: null },
      { id: 'w_orphan', server_id: 'srv-p3-src', parent_session: null, type: 'codex-sdk', closed_at: null },
    );

    ctx.serverShares.push(
      { id: 'shr-p3-src', server_id: 'srv-p3-src', target_user_id: 'user-2', role: 'participant', expires_at: null },
      { id: 'shr-p3-tgt', server_id: 'srv-p3-tgt', target_user_id: 'user-2', role: 'participant', expires_at: null },
    );
    ctx.sessionShares.push(
      { id: 'shr-p3-down', server_id: 'srv-p3-src', session_name: 'deck_down_main', target_user_id: 'user-2', role: 'viewer', expires_at: null },
    );
    ctx.subSessionShares.push(
      { id: 'shr-p3-orphan', server_id: 'srv-p3-src', sub_session_id: 'w_orphan', target_user_id: 'user-2', role: 'participant', expires_at: null },
    );

    const app = buildApp(ctx.env);

    // P0 #3: Real sub-session token carrying `shareTarget: { kind: 'subsession', ... }` (matching session-mgmt.ts) MUST work under `server_shares(participant)`:
    const bobRealSubAuth = await issueSharedMachineAuthorityForSession(ctx.env.DB, {
      actorUserId: 'user-2',
      sourceServerId: 'srv-p3-src',
      sessionName: 'deck_sub_w_ok',
      shareTarget: { kind: 'subsession', serverId: 'srv-p3-src', subSessionId: 'w_ok' },
      actionId: 'act-real-sub-ok',
    });
    expect(bobRealSubAuth).toBeTruthy();

    const targetsRes = await app.request('/api/collab/targets?sameProjectOnly=false', {
      headers: { ...daemonHeaders('srv-p3-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobRealSubAuth! },
    });
    expect(targetsRes.status).toBe(200);
    const targetsJson = await targetsRes.json() as { servers: Array<{ serverId: string; sessions: Array<{ name: string }> }> };
    expect(targetsJson.servers.some((t) => t.serverId === 'srv-p3-tgt' && t.sessions.some((s) => s.name === 'deck_tgt_brain'))).toBe(true);

    // Sub-session under a downgraded viewer parent OR an orphan sub-session MUST STILL be rejected 403:
    const bobDownSubAuth = await issueSharedMachineAuthorityForSession(ctx.env.DB, {
      actorUserId: 'user-2',
      sourceServerId: 'srv-p3-src',
      sessionName: 'deck_sub_w_down',
      shareTarget: { kind: 'subsession', serverId: 'srv-p3-src', subSessionId: 'w_down' },
      actionId: 'act-real-sub-down',
    });
    expect(bobDownSubAuth).toBeTruthy();
    expect((await app.request('/api/collab/targets?sameProjectOnly=false', {
      headers: { ...daemonHeaders('srv-p3-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobDownSubAuth! },
    })).status).toBe(403);

    const bobOrphanSubAuth = await issueSharedMachineAuthorityForSession(ctx.env.DB, {
      actorUserId: 'user-2',
      sourceServerId: 'srv-p3-src',
      sessionName: 'deck_sub_w_orphan',
      shareTarget: { kind: 'subsession', serverId: 'srv-p3-src', subSessionId: 'w_orphan' },
      actionId: 'act-real-sub-orphan',
    });
    expect(bobOrphanSubAuth).toBeTruthy();
    expect((await app.request('/api/collab/messages', {
      method: 'POST',
      headers: { ...daemonHeaders('srv-p3-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobOrphanSubAuth! },
      body: JSON.stringify({ targetServer: 'srv-p3-tgt', fromSession: 'deck_sub_w_orphan', fromProject: 'proj', message: 'orphan denied' }),
    })).status).toBe(403);

    // P0 #4: Enqueue from `deck_m_main` (via its real subsession) AND from sibling `deck_sib_main` while `srv-p3-tgt` is offline:
    const postFromMRes = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: { ...daemonHeaders('srv-p3-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobRealSubAuth! },
      body: JSON.stringify({
        targetServer: 'srv-p3-tgt',
        targetSession: 'deck_tgt_brain',
        fromSession: 'deck_sub_w_ok',
        fromProject: 'proj',
        message: 'from subsession before parent M downgraded',
      }),
    });
    expect(postFromMRes.status).toBe(201);
    const postFromM = await postFromMRes.json() as { messageId: string; status: string };
    expect(postFromM.status).toBe('queued_offline');

    const bobSibAuth = await issueSharedMachineAuthorityForSession(ctx.env.DB, {
      actorUserId: 'user-2',
      sourceServerId: 'srv-p3-src',
      sessionName: 'deck_sib_main',
      shareTarget: { kind: 'server', serverId: 'srv-p3-src' },
      actionId: 'act-sib-ok',
    });
    expect(bobSibAuth).toBeTruthy();
    const postFromSibRes = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: { ...daemonHeaders('srv-p3-src', tokSrc), [SHARED_MACHINE_AUTHORITY_HEADER]: bobSibAuth! },
      body: JSON.stringify({
        targetServer: 'srv-p3-tgt',
        targetSession: 'deck_tgt_brain',
        fromSession: 'deck_sib_main',
        fromProject: 'proj',
        message: 'sibling stays eligible',
      }),
    });
    expect(postFromSibRes.status).toBe(201);
    const postFromSib = await postFromSibRes.json() as { messageId: string; status: string };

    // Downgrade `deck_m_main` to `viewer` BEFORE `srv-p3-tgt` reconnects:
    ctx.sessionShares.push({
      id: 'shr-p3-m-viewer',
      server_id: 'srv-p3-src',
      session_name: 'deck_m_main',
      target_user_id: 'user-2',
      role: 'viewer',
      expires_at: null,
    });

    const tgtRow = ctx.servers.get('srv-p3-tgt')!;
    tgtRow.status = 'online';
    tgtRow.last_heartbeat_at = Date.now();
    const tgtConn = await attachMockDaemonBridge(ctx, 'srv-p3-tgt', tokTgt, {
      capabilities: [COLLAB_PARTICIPANT_INBOUND_CAPABILITY_V1],
    });

    // /messages/pending drain and deliverPendingCollabMessageOnPod MUST ONLY deliver `postFromSib.messageId`, NOT `postFromM.messageId`:
    const pendingRes = await app.request('/api/collab/messages/pending', {
      headers: daemonHeaders('srv-p3-tgt', tokTgt),
    });
    expect(pendingRes.status).toBe(200);
    const pendingJson = await pendingRes.json() as { messages: Array<{ messageId: string }> };
    expect(pendingJson.messages.map((m) => m.messageId)).toEqual([postFromSib.messageId]);

    expect(await deliverPendingCollabMessageOnPod(ctx.env.DB, postFromM.messageId, 'srv-p3-tgt')).toBe(false);
    expect(await deliverPendingCollabMessageOnPod(ctx.env.DB, postFromSib.messageId, 'srv-p3-tgt')).toBe(true);
    expect(tgtConn.sent.some((f) => f.type === COLLAB_WS_MSG.DELIVER && (f.message as { messageId?: string }).messageId === postFromM.messageId)).toBe(false);
    expect(tgtConn.sent.some((f) => f.type === COLLAB_WS_MSG.DELIVER && (f.message as { messageId?: string }).messageId === postFromSib.messageId)).toBe(true);

    // Direct /redeem for downgraded M's message MUST ALSO fail closed 403 and must NOT mark delivered:
    const redeemMRes = await app.request(`/api/collab/messages/${postFromM.messageId}/redeem`, {
      method: 'POST',
      headers: daemonHeaders('srv-p3-tgt', tokTgt),
    });
    expect(redeemMRes.status).toBe(403);
    expect(ctx.messages.get(postFromM.messageId)?.status).toBe('pending');

    // Sibling message redeems cleanly:
    const redeemSibRes = await app.request(`/api/collab/messages/${postFromSib.messageId}/redeem`, {
      method: 'POST',
      headers: daemonHeaders('srv-p3-tgt', tokTgt),
    });
    expect(redeemSibRes.status).toBe(200);
  });
});
