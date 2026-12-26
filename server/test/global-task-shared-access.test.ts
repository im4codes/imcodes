import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  GLOBAL_TASK_MODE_MSG,
  GLOBAL_TASK_TERMINAL_WINDOW_MS,
  type GlobalTaskServerFrame,
} from '../../shared/global-task-mode.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import type { Database } from '../src/db/client.js';
import {
  getGlobalTaskSummaryForServerTask,
  listGlobalTaskSnapshotForUser,
  resolveGlobalTaskAccessForUser,
  upsertGlobalTaskSummary,
} from '../src/db/global-task-summaries.js';
import type { EnterpriseServerPlugin } from '../src/enterprise-contract.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import { buildApp } from '../src/index.js';
import type { Env } from '../src/env.js';
import { signJwt } from '../src/security/crypto.js';
import { globalTaskHub, GlobalTaskHub } from '../src/services/global-task-hub.js';
import logger from '../src/util/logger.js';
import { handleAccountNotifyPayload, revokeAccountEverywhere } from '../src/ws/account-watch.js';

interface MemUserRow {
  id: string;
  username: string;
  status: string;
  sessions_valid_after: number;
  is_admin?: boolean;
}

interface MemServerRow {
  id: string;
  user_id: string;
  team_id: string | null;
  name: string;
  token_hash: string;
  last_heartbeat_at: number | null;
  status: string;
  daemon_version: string | null;
  bound_with_key_id: string | null;
  created_at: number;
  node_role?: string | null;
  revoked_at?: number | null;
}

interface MemSessionRow {
  id: string;
  server_id: string;
  name: string;
  project_name: string;
  role: string;
  agent_type: string;
  agent_version: string | null;
  project_dir: string;
  state: string;
  label: string | null;
  runtime_type: string | null;
  provider_id: string | null;
  provider_session_id: string | null;
  description: string | null;
  created_at: number;
}

interface MemShareRow {
  id: string;
  server_id: string;
  target_user_id: string;
  role: 'participant' | 'viewer';
  session_name?: string | null;
  exec_granted?: boolean;
  created_by: string;
  created_at: number;
  updated_at?: number;
  expires_at: number | null;
  revoked_at: number | null;
}

interface MemSummaryRow {
  server_id: string;
  task_id: string;
  project_name: string;
  brain_session: string;
  brain_label: string;
  title: string;
  status: string;
  flags_json: string;
  round: number;
  checklist_total: number;
  checklist_implemented: number;
  checklist_audited: number;
  executor_label: string | null;
  auditor_label: string | null;
  executor_model?: string | null;
  auditor_model?: string | null;
  auditor: string | null;
  live_summary: string | null;
  last_audit_json?: string | null;
  scheduling_json?: string | null;
  is_terminal: boolean;
  needs_attention: boolean;
  started_at?: number | null;
  ended_at?: number | null;
  created_at: number;
  updated_at: number;
}

function evaluateSummaryPredicate(normSql: string, params: unknown[], row: MemSummaryRow, offsetParamCount: number): boolean {
  // Parse 1 = 0, server_id IN ($1, ...), (server_id = $k AND brain_session NOT IN ($...)),
  // and (server_id = $k AND brain_session IN ($...)) directly from generated SQL.
  const scopeSection = normSql.slice(normSql.indexOf('where ') + 6);
  if (scopeSection.startsWith('(1 = 0)') || scopeSection.includes('( 1 = 0 )')) {
    return false;
  }
  const fullInMatch = scopeSection.match(/server_id in \(([^)]+)\)/);
  if (fullInMatch) {
    const idxs = fullInMatch[1]!.split(',').map((s) => Number(s.trim().slice(1)) - 1);
    if (idxs.some((i) => String(params[i]) === row.server_id)) return true;
  }

  const excludedRegex = /\(server_id = \$(\d+) and brain_session not in \(([^)]+)\)\)/g;
  for (const m of scopeSection.matchAll(excludedRegex)) {
    const srvParamIdx = Number(m[1]) - 1;
    const sessIdxs = m[2]!.split(',').map((s) => Number(s.trim().slice(1)) - 1);
    if (String(params[srvParamIdx]) === row.server_id) {
      if (!sessIdxs.some((i) => String(params[i]) === row.brain_session)) return true;
    }
  }

  const scopedRegex = /\(server_id = \$(\d+) and brain_session in \(([^)]+)\)\)/g;
  for (const m of scopeSection.matchAll(scopedRegex)) {
    const srvParamIdx = Number(m[1]) - 1;
    const sessIdxs = m[2]!.split(',').map((s) => Number(s.trim().slice(1)) - 1);
    if (String(params[srvParamIdx]) === row.server_id) {
      if (sessIdxs.some((i) => String(params[i]) === row.brain_session)) return true;
    }
  }
  // Suppress unused warning when caller specifies trailing limits/cutoffs.
  void offsetParamCount;
  return false;
}

class InMemorySharedGlobalTaskDb {
  users = new Map<string, MemUserRow>([
    ['admin-1', { id: 'admin-1', username: 'admin', status: 'active', sessions_valid_after: 0, is_admin: true }],
    ['owner-1', { id: 'owner-1', username: 'owner1', status: 'active', sessions_valid_after: 0 }],
    ['member-server-part', { id: 'member-server-part', username: 'srvpart', status: 'active', sessions_valid_after: 0 }],
    ['member-server-view', { id: 'member-server-view', username: 'srvview', status: 'active', sessions_valid_after: 0 }],
    ['member-proj-part', { id: 'member-proj-part', username: 'projpart', status: 'active', sessions_valid_after: 0 }],
    ['member-proj-view', { id: 'member-proj-view', username: 'projview', status: 'active', sessions_valid_after: 0 }],
    ['outsider-1', { id: 'outsider-1', username: 'outsider1', status: 'active', sessions_valid_after: 0 }],
  ]);
  servers = new Map<string, MemServerRow>();
  machineGroups: Array<{ server_id: string; team_id: string }> = [];
  teamMembers: Array<{ team_id: string; user_id: string; role: string }> = [];
  serverShares: MemShareRow[] = [];
  sessionShares: MemShareRow[] = [];
  sessions: MemSessionRow[] = [];
  summaries = new Map<string, MemSummaryRow>();
  auditRows: Array<unknown> = [];

  private summaryKey(serverId: string, taskId: string): string {
    return `${serverId}\u0000${taskId}`;
  }

  insertSummaryDirectly(row: MemSummaryRow): void {
    this.summaries.set(this.summaryKey(row.server_id, row.task_id), row);
  }

  asDatabase(): Database {
    const db: Database = {
      query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
        const norm = sql.toLowerCase().replace(/\s+/g, ' ').trim();

        if (norm.startsWith('select * from servers where user_id = $1')) {
          const userId = String(params[0]);
          return [...this.servers.values()]
            .filter((s) => s.user_id === userId)
            .sort((a, b) => b.created_at - a.created_at) as unknown as T[];
        }

        if (norm.startsWith('select * from servers where id = any')) {
          const ids = new Set((Array.isArray(params[0]) ? params[0] : []).map(String));
          return [...this.servers.values()]
            .filter((s) => ids.has(s.id))
            .sort((a, b) => b.created_at - a.created_at) as unknown as T[];
        }

        if (norm.includes('from servers s join machine_groups mg') && norm.includes('join team_members tm')) {
          const userId = String(params[0]);
          const excludeOwner = String(params[1]);
          const teamIds = new Set(this.teamMembers.filter((tm) => tm.user_id === userId).map((tm) => tm.team_id));
          const serverIds = new Set(this.machineGroups.filter((mg) => teamIds.has(mg.team_id)).map((mg) => mg.server_id));
          return [...this.servers.values()]
            .filter((s) => serverIds.has(s.id) && s.user_id !== excludeOwner)
            .sort((a, b) => b.created_at - a.created_at) as unknown as T[];
        }

        if (norm.startsWith('select u.id from users u where u.id = any')) {
          const ids = Array.isArray(params[0]) ? params[0].map(String) : [];
          return ids
            .map((id) => this.users.get(id))
            .filter((u): u is MemUserRow => Boolean(u && u.status === 'active'))
            .map((u) => ({ id: u.id })) as unknown as T[];
        }

        if (norm.includes('from server_shares') && norm.includes('from session_shares') && norm.includes(') shares')) {
          const toRow = (s: MemShareRow, kind: 'server' | 'main') => ({
            target_kind: kind,
            id: s.id,
            server_id: s.server_id,
            session_name: kind === 'main' ? (s.session_name ?? null) : null,
            sub_session_id: null,
            target_user_id: s.target_user_id,
            role: s.role,
            created_by: s.created_by,
            created_at: s.created_at,
            updated_at: s.updated_at ?? s.created_at,
            expires_at: s.expires_at,
            revoked_at: s.revoked_at,
          });
          const all = [
            ...this.serverShares.map((s) => toRow(s, 'server')),
            ...this.sessionShares.map((s) => toRow(s, 'main')),
          ];
          if (norm.includes('where target_user_id = $2')) {
            const now = Number(params[0]);
            const userId = String(params[1]);
            return all
              .filter((r) => r.target_user_id === userId && r.revoked_at === null && (r.expires_at === null || r.expires_at > now))
              .sort((a, b) => a.created_at - b.created_at) as unknown as T[];
          }
          if (norm.includes('where server_id = $1 and id = $2')) {
            const [serverId, shareId] = params.map(String);
            return all.filter((r) => r.server_id === serverId && r.id === shareId).slice(0, 1) as unknown as T[];
          }
          return [] as T[];
        }

        if (norm.includes('from sessions where server_id in')) {
          const serverIds = new Set(params.map(String));
          return this.sessions
            .filter((s) => serverIds.has(s.server_id))
            .sort((a, b) => a.created_at - b.created_at) as unknown as T[];
        }

        if (norm.includes('from global_task_pair_summaries') && norm.includes('is_terminal = false')) {
          return [...this.summaries.values()]
            .filter((r) => !r.is_terminal && evaluateSummaryPredicate(norm, params, r, 0))
            .sort((a, b) => b.updated_at - a.updated_at) as unknown as T[];
        }

        if (norm.includes('select server_id, task_id, status') && norm.includes('from global_task_pair_summaries')) {
          const inMatches = [...norm.matchAll(/in \(([^)]+)\)/g)];
          const srvArgCount = inMatches[0]?.[1]?.split(',').length ?? 0;
          const serverIds = new Set(params.slice(0, srvArgCount).map(String));
          const taskIds = new Set(params.slice(srvArgCount).map(String));
          return [...this.summaries.values()]
            .filter((r) => serverIds.has(r.server_id) && taskIds.has(r.task_id))
            .map((r) => ({
              server_id: r.server_id,
              task_id: r.task_id,
              status: r.status,
              brain_session: r.brain_session,
            })) as unknown as T[];
        }

        if (norm.includes('from global_task_pair_summaries') && norm.includes("status = 'done'")) {
          const cutoff = Number(params.at(-1) ?? 0);
          return [...this.summaries.values()]
            .filter((r) => r.status === 'done' && r.updated_at >= cutoff && evaluateSummaryPredicate(norm, params, r, 1)) as unknown as T[];
        }

        if (norm.includes('from global_task_pair_summaries') && norm.includes('is_terminal = true')) {
          const limit = Number(params.at(-1) ?? 50);
          const hasCutoff = norm.includes('updated_at >=');
          const cutoff = hasCutoff ? Number(params.at(-2) ?? 0) : 0;
          return [...this.summaries.values()]
            .filter((r) => r.is_terminal && (!hasCutoff || r.updated_at >= cutoff) && evaluateSummaryPredicate(norm, params, r, hasCutoff ? 2 : 1))
            .sort((a, b) => b.updated_at - a.updated_at)
            .slice(0, limit) as unknown as T[];
        }

        return [] as T[];
      },

      queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
        const norm = sql.toLowerCase().replace(/\s+/g, ' ').trim();

        if (norm.includes('from users where id = $1') || norm.includes('from users where lower(username) = lower($1)')) {
          const needle = String(params[0]).toLowerCase();
          const byId = this.users.get(String(params[0]));
          if (byId) return byId as unknown as T;
          for (const u of this.users.values()) {
            if (u.username.toLowerCase() === needle) return u as unknown as T;
          }
          return null;
        }

        if (norm.startsWith('select sessions_valid_after from users where id = $1')) {
          const u = this.users.get(String(params[0]));
          return (u ? { sessions_valid_after: u.sessions_valid_after } : null) as unknown as T | null;
        }

        if (norm.startsWith('select count(*)')) {
          if (norm.includes('from users') && norm.includes('is_admin = true')) {
            const c = [...this.users.values()].filter((u) => u.is_admin && u.status === 'active').length;
            return { c } as unknown as T;
          }
        }

        if (norm.includes('select id, status, sessions_valid_after from users where id = $1')) {
          return (this.users.get(String(params[0])) ?? null) as unknown as T | null;
        }

        if (norm.includes('as owner_status') && norm.includes('from servers where id = $1')) {
          const serverId = String(params[0]);
          const actorId = String(params[1] ?? '');
          const s = this.servers.get(serverId);
          if (!s) return null;
          const owner = this.users.get(s.user_id);
          const actor = this.users.get(actorId);
          return {
            ...s,
            owner_status: owner?.status ?? null,
            actor_status: actor?.status ?? null,
          } as unknown as T;
        }

        if (
          norm.startsWith('select * from servers where id = $1')
          || norm.startsWith('select id, name, status, node_role, revoked_at from servers where id = $1')
          || norm.startsWith('select user_id, node_role from servers where id = $1')
        ) {
          const row = this.servers.get(String(params[0])) ?? null;
          if (!row || (norm.includes('revoked_at is null') && row.revoked_at != null)) return null;
          return row as unknown as T | null;
        }

        if (norm.startsWith('select role from team_members')) {
          const [teamId, userId] = params.map(String);
          return (this.teamMembers.find((tm) => tm.team_id === teamId && tm.user_id === userId) ?? null) as unknown as T | null;
        }

        if (norm.startsWith('select server_id from machine_groups where server_id = $1 and team_id = $2')) {
          const [serverId, teamId] = params.map(String);
          return (this.machineGroups.find((mg) => mg.server_id === serverId && mg.team_id === teamId) ?? null) as unknown as T | null;
        }

        if (norm.startsWith('select * from sessions where server_id = $1 and name = $2')) {
          const [serverId, name] = params.map(String);
          return (this.sessions.find((s) => s.server_id === serverId && s.name === name) ?? null) as unknown as T | null;
        }

        if (norm.startsWith('select label, project_name from sessions where server_id = $1 and name = $2')
          || norm.startsWith('select label from sessions where server_id = $1 and name = $2')) {
          const found = this.sessions.find((s) => s.server_id === String(params[0]) && s.name === String(params[1]));
          return (found ? { label: found.label, project_name: found.project_name } : null) as unknown as T | null;
        }

        if (norm.startsWith('select * from global_task_pair_summaries where server_id = $1 and task_id = $2')) {
          return (this.summaries.get(this.summaryKey(String(params[0]), String(params[1]))) ?? null) as unknown as T | null;
        }

        if (norm.startsWith('select id, server_id, target_user_id') && norm.includes('from server_shares where id = $1 and server_id = $2')) {
          const [shareId, serverId] = params.map(String);
          const found = this.serverShares.find((s) => s.id === shareId && s.server_id === serverId);
          return (found ? { ...found, kind: 'server', session_name: null, sub_session_id: null } : null) as unknown as T | null;
        }

        if (norm.startsWith('select id, server_id, session_name, target_user_id') && norm.includes('from session_shares where id = $1 and server_id = $2')) {
          const [shareId, serverId] = params.map(String);
          const found = this.sessionShares.find((s) => s.id === shareId && s.server_id === serverId);
          return (found ? { ...found, kind: 'session', exec_granted: false, sub_session_id: null } : null) as unknown as T | null;
        }

        if (norm.startsWith('insert into session_shares')) {
          const [id, serverId, sessionName, targetUserId, role, createdBy, createdAt, expiresAt] = params;
          const existing = this.sessionShares.find(
            (s) => s.server_id === String(serverId) && s.session_name === String(sessionName) && s.target_user_id === String(targetUserId),
          );
          if (existing) {
            existing.role = role as 'participant' | 'viewer';
            existing.expires_at = expiresAt == null ? null : Number(expiresAt);
            existing.revoked_at = null;
            existing.updated_at = Number(createdAt);
            return { ...existing, kind: 'session', exec_granted: false, sub_session_id: null } as unknown as T;
          }
          const created: MemShareRow = {
            id: String(id),
            server_id: String(serverId),
            session_name: String(sessionName),
            target_user_id: String(targetUserId),
            role: role as 'participant' | 'viewer',
            created_by: String(createdBy),
            created_at: Number(createdAt),
            updated_at: Number(createdAt),
            expires_at: expiresAt == null ? null : Number(expiresAt),
            revoked_at: null,
          };
          this.sessionShares.push(created);
          return { ...created, kind: 'session', exec_granted: false, sub_session_id: null } as unknown as T;
        }

        if (norm.startsWith('update session_shares set')) {
          // Handle revoke or update by id & server_id.
          const shareId = String(params.at(-2) ?? '');
          const serverId = String(params.at(-1) ?? '');
          const found = this.sessionShares.find((s) => s.id === shareId && s.server_id === serverId);
          if (!found) return null;
          if (norm.includes('revoked_at = $1')) {
            found.revoked_at = Number(params[0]);
            found.updated_at = Number(params[0]);
          } else {
            found.role = String(params[0]) as 'participant' | 'viewer';
            found.expires_at = params[1] == null ? null : Number(params[1]);
            found.updated_at = Number(params[2] ?? Date.now());
          }
          return { ...found, kind: 'session', exec_granted: false, sub_session_id: null } as unknown as T;
        }

        return null;
      },

      execute: async (sql: string, params: unknown[] = []) => {
        const norm = sql.toLowerCase().replace(/\s+/g, ' ').trim();
        if (norm.startsWith('insert into global_task_pair_summaries')) {
          const [
            serverId,
            taskId,
            projectName,
            brainSession,
            brainLabel,
            title,
            status,
            flagsJson,
            round,
            checklistTotal,
            checklistImplemented,
            checklistAudited,
            executorLabel,
            auditorLabel,
            auditor,
            liveSummary,
            isTerminal,
            needsAttention,
            createdAt,
            updatedAt,
            startedAt,
            endedAt,
            executorModel,
            auditorModel,
            lastAuditParam,
            schedulingParam,
          ] = params;
          const key = this.summaryKey(String(serverId), String(taskId));
          const existing = this.summaries.get(key);
          const sTitle = String(title ?? '');
          const sAuditor = String(auditor ?? '') || null;
          const sExecModel = String(executorModel ?? '') || null;
          const sAuditModel = (sAuditor === 'none' || sAuditor === '__none__') ? null : (String(auditorModel ?? '') || null);
          this.summaries.set(key, {
            server_id: String(serverId),
            task_id: String(taskId),
            project_name: String(projectName ?? ''),
            brain_session: String(brainSession ?? ''),
            brain_label: String(brainLabel ?? ''),
            title: (sTitle && sTitle !== String(taskId)) ? sTitle : (existing?.title || sTitle),
            status: String(status ?? ''),
            flags_json: String(flagsJson ?? '') || existing?.flags_json || '[]',
            round: Number(round ?? 0),
            checklist_total: Number(checklistTotal ?? 0),
            checklist_implemented: Number(checklistImplemented ?? 0),
            checklist_audited: Number(checklistAudited ?? 0),
            executor_label: String(executorLabel ?? '') || null,
            auditor_label: String(auditorLabel ?? '') || null,
            auditor: sAuditor,
            executor_model: sExecModel || existing?.executor_model || null,
            auditor_model: (sAuditor === 'none' || sAuditor === '__none__') ? null : (sAuditModel || existing?.auditor_model || null),
            live_summary: String(liveSummary ?? '') || null,
            last_audit_json: lastAuditParam === '__clear__' ? null : (typeof lastAuditParam === 'string' && lastAuditParam ? lastAuditParam : existing?.last_audit_json ?? null),
            scheduling_json: schedulingParam === '__clear__' ? null : (typeof schedulingParam === 'string' && schedulingParam ? schedulingParam : existing?.scheduling_json ?? null),
            is_terminal: Boolean(isTerminal),
            needs_attention: Boolean(needsAttention),
            started_at: startedAt == null ? (existing?.started_at ?? null) : Number(startedAt),
            ended_at: endedAt == null ? (existing?.ended_at ?? null) : Number(endedAt),
            created_at: existing?.created_at ?? Number(createdAt ?? 0),
            updated_at: Number(updatedAt ?? 0),
          });
          return { changes: 1 };
        }
        if (norm.startsWith('insert into audit_logs') || norm.startsWith('insert into share_audit_logs')) {
          this.auditRows.push(params);
          return { changes: 1 };
        }
        if (norm.startsWith('update session_shares set revoked_at = $1')) {
          const [nowTs, shareId, serverId] = params;
          const found = this.sessionShares.find((s) => s.id === String(shareId) && s.server_id === String(serverId));
          if (found) {
            found.revoked_at = Number(nowTs);
            found.updated_at = Number(nowTs);
          }
          return { changes: found ? 1 : 0 };
        }
        if (norm.startsWith('update users set status')) {
          const userId = String(params.at(-1) ?? '');
          const u = this.users.get(userId);
          if (u) u.status = 'disabled';
          return { changes: u ? 1 : 0 };
        }
        return { changes: 0 };
      },

      transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(db),
      close: async () => {},
    };
    return db;
  }
}

function makeMockSocket(frames: GlobalTaskServerFrame[]): WebSocket {
  return {
    readyState: WebSocket.OPEN,
    send: vi.fn((data: string) => {
      frames.push(JSON.parse(data) as GlobalTaskServerFrame);
    }),
    on: vi.fn(),
    once: vi.fn(),
    close: vi.fn(),
  } as unknown as WebSocket;
}

describe('global-task-mode shared participant/viewer & enterprise plugin seam', () => {
  let memDb: InMemorySharedGlobalTaskDb;
  let db: Database;

  beforeEach(() => {
    memDb = new InMemorySharedGlobalTaskDb();
    db = memDb.asDatabase();
    const now = Date.now();
    memDb.servers.set('srv-full', {
      id: 'srv-full',
      user_id: 'owner-1',
      team_id: null,
      name: 'Host Full',
      token_hash: 'tok-full',
      last_heartbeat_at: now,
      status: 'online',
      daemon_version: '1.0.0',
      bound_with_key_id: null,
      created_at: 200,
      node_role: 'full',
      revoked_at: null,
    });
    memDb.servers.set('srv-ctrl', {
      id: 'srv-ctrl',
      user_id: 'owner-1',
      team_id: null,
      name: 'Host Controlled',
      token_hash: 'tok-ctrl',
      last_heartbeat_at: now,
      status: 'online',
      daemon_version: '1.0.0',
      bound_with_key_id: null,
      created_at: 100,
      node_role: 'controlled',
      revoked_at: null,
    });
    memDb.sessions.push(
      {
        id: 'sess-a',
        server_id: 'srv-full',
        name: 'deck_projA_brain',
        project_name: 'project-alpha',
        role: 'brain',
        agent_type: 'claude-code',
        agent_version: null,
        project_dir: '/repo-a',
        state: 'idle',
        label: 'Alpha Brain',
        runtime_type: 'transport',
        provider_id: null,
        provider_session_id: null,
        description: null,
        created_at: 10,
      },
      {
        id: 'sess-b',
        server_id: 'srv-full',
        name: 'deck_projB_brain',
        project_name: 'project-beta',
        role: 'brain',
        agent_type: 'codex-sdk',
        agent_version: null,
        project_dir: '/repo-b',
        state: 'running',
        label: 'Beta Secret Brain',
        runtime_type: 'transport',
        provider_id: null,
        provider_session_id: null,
        description: null,
        created_at: 20,
      },
      {
        id: 'sess-c',
        server_id: 'srv-full',
        name: 'deck_projC_brain',
        project_name: 'project-gamma',
        role: 'brain',
        agent_type: 'claude-code',
        agent_version: null,
        project_dir: '/repo-c',
        state: 'idle',
        label: 'Gamma Brain',
        runtime_type: 'transport',
        provider_id: null,
        provider_session_id: null,
        description: null,
        created_at: 30,
      },
      {
        id: 'sess-sub',
        server_id: 'srv-full',
        name: 'deck_sub_w1',
        project_name: 'project-alpha',
        role: 'worker',
        agent_type: 'codex-sdk',
        agent_version: null,
        project_dir: '/repo-a',
        state: 'idle',
        label: 'Worker 1',
        runtime_type: 'transport',
        provider_id: null,
        provider_session_id: null,
        description: null,
        created_at: 40,
      },
    );
  });

  afterEach(async () => {
    __setLoadedEnterpriseServerPluginForTests(null);
    await globalTaskHub.stop();
  });

  it('exposes full server tasks, brains, stats, and live WS frames to active server_shares participants & viewers while dropping controlled/expired shares', async () => {
    const now = Date.now();
    memDb.serverShares.push(
      {
        id: 'shr-srv-part',
        server_id: 'srv-full',
        target_user_id: 'member-server-part',
        role: 'participant',
        exec_granted: true,
        created_by: 'owner-1',
        created_at: now - 1000,
        expires_at: now + 60_000,
        revoked_at: null,
      },
      {
        id: 'shr-srv-ctrl',
        server_id: 'srv-ctrl',
        target_user_id: 'member-server-part',
        role: 'participant',
        exec_granted: true,
        created_by: 'owner-1',
        created_at: now - 1000,
        expires_at: null,
        revoked_at: null,
      },
      {
        id: 'shr-srv-view',
        server_id: 'srv-full',
        target_user_id: 'member-server-view',
        role: 'viewer',
        exec_granted: false,
        created_by: 'owner-1',
        created_at: now - 1000,
        expires_at: null,
        revoked_at: null,
      },
      {
        id: 'shr-expired',
        server_id: 'srv-full',
        target_user_id: 'outsider-1',
        role: 'participant',
        exec_granted: false,
        created_by: 'owner-1',
        created_at: now - 2000,
        expires_at: now - 1,
        revoked_at: null,
      },
    );

    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-full',
      taskId: 'tsk_alpha_1',
      projectName: 'project-alpha',
      brainSession: 'deck_projA_brain',
      brainLabel: 'Alpha Brain',
      title: 'Alpha live task',
      status: 'working',
      createdAt: now - 5_000,
      updatedAt: now - 1_000,
    });
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-full',
      taskId: 'tsk_beta_done',
      projectName: 'project-beta',
      brainSession: 'deck_projB_brain',
      brainLabel: 'Beta Secret Brain',
      title: 'Beta finished task',
      status: 'done',
      startedAt: now - 40_000,
      endedAt: now - 10_000,
      createdAt: now - 40_000,
      updatedAt: now - 10_000,
    });

    const partSnap = await listGlobalTaskSnapshotForUser(db, 'member-server-part');
    expect(partSnap.servers).toEqual([
      expect.objectContaining({
        id: 'srv-full',
        accessScope: 'server_share',
        shareRole: 'participant',
      }),
    ]);
    expect(partSnap.brains.map((b) => b.sessionName)).toEqual(['deck_projA_brain', 'deck_projB_brain', 'deck_projC_brain']);
    expect(partSnap.brains.every((b) => b.accessScope === 'server_share' && b.shareRole === 'participant')).toBe(true);
    expect(partSnap.tasks.map((t) => t.taskId).sort()).toEqual(['tsk_alpha_1', 'tsk_beta_done']);
    expect(partSnap.tasks.every((t) => t.accessScope === 'server_share' && t.shareRole === 'participant')).toBe(true);
    expect(partSnap.stats.h24.completedCount).toBe(1);

    const viewSnap = await listGlobalTaskSnapshotForUser(db, 'member-server-view');
    expect(viewSnap.servers[0]).toMatchObject({ id: 'srv-full', accessScope: 'server_share', shareRole: 'viewer' });
    expect(viewSnap.tasks[0]).toMatchObject({ accessScope: 'server_share', shareRole: 'viewer' });

    const outsiderSnap = await listGlobalTaskSnapshotForUser(db, 'outsider-1');
    expect(outsiderSnap.servers).toEqual([]);
    expect(outsiderSnap.tasks).toEqual([]);

    // Live WS upsert + brain_text delivery for server_shares participant
    const hub = new GlobalTaskHub();
    const partFrames: GlobalTaskServerFrame[] = [];
    await hub.handleConnection(makeMockSocket(partFrames), 'member-server-part', db);
    const liveTask = await getGlobalTaskSummaryForServerTask(db, 'srv-full', 'tsk_alpha_1');
    expect(liveTask).toBeTruthy();
    await hub.broadcastTaskUpsert(liveTask!);
    await hub.broadcastBrainText({
      serverId: 'srv-full',
      serverName: 'Host Full',
      sessionName: 'deck_projB_brain',
      projectName: 'project-beta',
      eventId: 'ev-srv-1',
      text: 'Beta update',
      ts: now,
    });

    const upsert = partFrames.find((f) => f.type === GLOBAL_TASK_MODE_MSG.UPSERT);
    expect(upsert && upsert.type === GLOBAL_TASK_MODE_MSG.UPSERT ? upsert.task : null).toMatchObject({
      taskId: 'tsk_alpha_1',
      accessScope: 'server_share',
      shareRole: 'participant',
    });
    expect(partFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.BRAIN_TEXT && f.event.eventId === 'ev-srv-1')).toBe(true);
    await hub.stop();
  });

  it('isolates session_shares users to strictly shared brainSession(s) across snapshot, >50 terminal LIMIT, completion stats, scheduling dep enrichment, and live WS broadcasts with ZERO sibling leakage', async () => {
    const now = Date.now();
    memDb.sessionShares.push(
      {
        id: 'shr-sess-a',
        server_id: 'srv-full',
        session_name: 'deck_projA_brain',
        target_user_id: 'member-proj-part',
        role: 'participant',
        created_by: 'owner-1',
        created_at: now - 1000,
        expires_at: null,
        revoked_at: null,
      },
      {
        id: 'shr-sess-view',
        server_id: 'srv-full',
        session_name: 'deck_projA_brain',
        target_user_id: 'member-proj-view',
        role: 'viewer',
        created_by: 'owner-1',
        created_at: now - 1000,
        expires_at: null,
        revoked_at: null,
      },
    );

    // Aged done task in sibling UNSHARED project B + child in project A claiming dep on BOTH A and B.
    const agedUpdated = now - GLOBAL_TASK_TERMINAL_WINDOW_MS - 10_000;
    memDb.insertSummaryDirectly({
      server_id: 'srv-full',
      task_id: 'tsk_projA_aged_done',
      project_name: 'project-alpha',
      brain_session: 'deck_projA_brain',
      brain_label: 'Alpha Brain',
      title: 'Alpha aged done',
      status: 'done',
      flags_json: '[]',
      round: 1,
      checklist_total: 1,
      checklist_implemented: 1,
      checklist_audited: 1,
      executor_label: null,
      auditor_label: null,
      auditor: null,
      live_summary: null,
      is_terminal: true,
      needs_attention: false,
      started_at: agedUpdated - 1000,
      ended_at: agedUpdated,
      created_at: agedUpdated - 1000,
      updated_at: agedUpdated,
    });
    memDb.insertSummaryDirectly({
      server_id: 'srv-full',
      task_id: 'tsk_projB_aged_done',
      project_name: 'project-beta',
      brain_session: 'deck_projB_brain',
      brain_label: 'Beta Secret Brain',
      title: 'Beta secret aged done',
      status: 'done',
      flags_json: '[]',
      round: 1,
      checklist_total: 1,
      checklist_implemented: 1,
      checklist_audited: 1,
      executor_label: null,
      auditor_label: null,
      auditor: null,
      live_summary: null,
      is_terminal: true,
      needs_attention: false,
      started_at: agedUpdated - 1000,
      ended_at: agedUpdated,
      created_at: agedUpdated - 1000,
      updated_at: agedUpdated,
    });

    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-full',
      taskId: 'tsk_projA_active',
      projectName: 'project-alpha',
      brainSession: 'deck_projA_brain',
      brainLabel: 'Alpha Brain',
      title: 'Alpha active task',
      status: 'queued',
      scheduling: {
        dependsOn: ['tsk_projA_aged_done', 'tsk_projB_aged_done'],
        dependencyTitles: {
          tsk_projA_aged_done: 'Alpha aged done',
        },
      },
      createdAt: now - 5_000,
      updatedAt: now - 100,
    });

    // 1 done task in shared project A (older than all 55 sibling tasks below)
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-full',
      taskId: 'tsk_projA_done_1',
      projectName: 'project-alpha',
      brainSession: 'deck_projA_brain',
      brainLabel: 'Alpha Brain',
      title: 'Alpha recent done',
      status: 'done',
      startedAt: now - 200_000,
      endedAt: now - 150_000,
      createdAt: now - 200_000,
      updatedAt: now - 150_000,
    });

    // Insert 55 newer done tasks in UNSHARED sibling project B to test SQL LIMIT 50 starvation / leakage!
    for (let i = 0; i < 55; i += 1) {
      await upsertGlobalTaskSummary(db, {
        serverId: 'srv-full',
        taskId: `tsk_projB_spam_${i}`,
        projectName: 'project-beta',
        brainSession: 'deck_projB_brain',
        brainLabel: 'Beta Secret Brain',
        title: `Beta secret task ${i}`,
        status: 'done',
        startedAt: now - 10_000 + i,
        endedAt: now - 5_000 + i,
        createdAt: now - 10_000 + i,
        updatedAt: now - 5_000 + i,
      });
    }
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-full',
      taskId: 'tsk_projB_active',
      projectName: 'project-beta',
      brainSession: 'deck_projB_brain',
      brainLabel: 'Beta Secret Brain',
      title: 'Beta secret active',
      status: 'working',
      createdAt: now - 1_000,
      updatedAt: now,
    });

    const snap = await listGlobalTaskSnapshotForUser(db, 'member-proj-part');
    expect(snap.servers).toEqual([
      expect.objectContaining({
        id: 'srv-full',
        accessScope: 'session_share',
        shareRole: 'participant',
      }),
    ]);
    // Only shared brain A visible — zero sibling brains
    expect(snap.brains.map((b) => b.sessionName)).toEqual(['deck_projA_brain']);
    // Only project A tasks returned (never starved by 55 newer project B rows, zero project B tasks leaked!)
    expect(snap.tasks.map((t) => t.taskId).sort()).toEqual(['tsk_projA_active', 'tsk_projA_done_1']);
    expect(snap.tasks.every((t) => t.brainSession === 'deck_projA_brain')).toBe(true);
    // Stats count ONLY project A's 1 completed task (NOT project B's 55!)
    expect(snap.stats.h24.completedCount).toBe(1);
    // Dependency enrichment resolved ONLY project A's dep, NOT unshared project B's dep!
    const child = snap.tasks.find((t) => t.taskId === 'tsk_projA_active');
    expect(child?.scheduling?.completedDepIds).toEqual(['tsk_projA_aged_done']);

    // Viewer check
    const viewerSnap = await listGlobalTaskSnapshotForUser(db, 'member-proj-view');
    expect(viewerSnap.servers[0]).toMatchObject({ accessScope: 'session_share', shareRole: 'viewer' });
    expect(viewerSnap.brains[0]).toMatchObject({ sessionName: 'deck_projA_brain', shareRole: 'viewer' });

    // Live WS routing: project A delivered, sibling project B dropped completely!
    const hub = new GlobalTaskHub();
    const partFrames: GlobalTaskServerFrame[] = [];
    await hub.handleConnection(makeMockSocket(partFrames), 'member-proj-part', db);

    const rowA = await getGlobalTaskSummaryForServerTask(db, 'srv-full', 'tsk_projA_active');
    const rowB = await getGlobalTaskSummaryForServerTask(db, 'srv-full', 'tsk_projB_active');
    await hub.broadcastTaskUpsert(rowB!);
    await hub.broadcastTaskUpsert(rowA!);
    await hub.broadcastBrainText({
      serverId: 'srv-full',
      serverName: 'Host Full',
      sessionName: 'deck_projB_brain',
      projectName: 'project-beta',
      eventId: 'ev-leak-b',
      text: 'Secret B message',
      ts: now,
    });
    await hub.broadcastBrainText({
      serverId: 'srv-full',
      serverName: 'Host Full',
      sessionName: 'deck_projA_brain',
      projectName: 'project-alpha',
      eventId: 'ev-ok-a',
      text: 'Shared A message',
      ts: now,
    });

    const deliveredTaskIds = partFrames
      .filter((f): f is Extract<GlobalTaskServerFrame, { type: typeof GLOBAL_TASK_MODE_MSG.UPSERT }> => f.type === GLOBAL_TASK_MODE_MSG.UPSERT)
      .map((f) => f.task.taskId);
    expect(deliveredTaskIds).toEqual(['tsk_projA_active']);

    const deliveredTextIds = partFrames
      .filter((f): f is Extract<GlobalTaskServerFrame, { type: typeof GLOBAL_TASK_MODE_MSG.BRAIN_TEXT }> => f.type === GLOBAL_TASK_MODE_MSG.BRAIN_TEXT)
      .map((f) => f.event.eventId);
    expect(deliveredTextIds).toEqual(['ev-ok-a']);
    await hub.stop();
  });

  it('projects optional group parents for owners and direct shares, and refreshes after a parent-only change', async () => {
    const now = Date.now();
    memDb.serverShares.push({
      id: 'group-test-share',
      server_id: 'srv-full',
      target_user_id: 'member-server-part',
      role: 'participant',
      exec_granted: false,
      created_by: 'owner-1',
      created_at: now - 1_000,
      expires_at: null,
      revoked_at: null,
    });
    let parentGroupId: string | undefined = 'group-parent';
    let parentGroupName: string | undefined = 'Parent Group';
    __setLoadedEnterpriseServerPluginForTests({
      name: 'group-test',
      schemaCompat: { pluginName: 'group-test', expectedSchemaVersion: 1 },
      resolveGlobalTaskExtraAccess: async () => [{
        serverId: 'srv-full',
        scope: 'full',
        groupId: 'group-child',
        groupName: 'Child Group',
        parentGroupId,
        parentGroupName,
      }],
    });
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-full', taskId: 'tsk_group_test', brainSession: 'deck_projA_brain',
      title: 'Test group metadata', status: 'working', createdAt: now, updatedAt: now,
    });
    const hub = new GlobalTaskHub();
    try {
      const owner = await listGlobalTaskSnapshotForUser(db, 'owner-1');
      const shared = await listGlobalTaskSnapshotForUser(db, 'member-server-part');
      const expectedParent = { parentGroupId, parentGroupName };
      for (const snapshot of [owner, shared]) {
        expect(snapshot.servers[0]).toMatchObject(expectedParent);
        expect(snapshot.brains[0]).toMatchObject(expectedParent);
        expect(snapshot.tasks[0]).toMatchObject(expectedParent);
      }
      expect(shared.servers[0]?.shareRole).toBe('participant');

      const frames: GlobalTaskServerFrame[] = [];
      await hub.handleConnection(makeMockSocket(frames), 'member-server-part', db);
      const task = (await getGlobalTaskSummaryForServerTask(db, 'srv-full', 'tsk_group_test'))!;
      await hub.broadcastTaskUpsert(task);
      expect(frames.find((f) => f.type === GLOBAL_TASK_MODE_MSG.UPSERT)).toMatchObject({ task: expectedParent });

      // Same access and group membership, only the parent label changes.
      frames.length = 0;
      parentGroupName = 'Renamed Parent';
      await hub.notifyAccessChanged(db, { userId: 'member-server-part', serverId: 'srv-full' });
      expect(frames.find((f) => f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT)).toMatchObject({
        servers: [expect.objectContaining({ parentGroupId, parentGroupName })],
      });

      // Treat hierarchy as metadata. A cycle can be forwarded and an older
      // plugin returning only the original group fields is still supported.
      frames.length = 0;
      parentGroupId = 'group-child';
      await hub.notifyAccessChanged(db, { userId: 'member-server-part', serverId: 'srv-full' });
      expect(frames.find((f) => f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT)).toMatchObject({
        servers: [expect.objectContaining({ parentGroupId })],
      });
      frames.length = 0;
      parentGroupId = parentGroupName = undefined;
      await hub.notifyAccessChanged(db, { userId: 'member-server-part', serverId: 'srv-full' });
      const legacy = frames.find((f) => f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT);
      expect(legacy?.servers[0]?.groupId).toBe('group-child');
      expect(legacy?.servers[0]).not.toHaveProperty('parentGroupId');
      expect(legacy?.tasks[0]).not.toHaveProperty('parentGroupName');
    } finally {
      await hub.stop();
    }
  });

  it('supports optional EnterpriseServerPlugin.resolveGlobalTaskExtraAccess strictly read-only, preserves per-session share precedence, and revokes live access on share delete or account disable', async () => {
    const now = Date.now();
    // Grant member-proj-part a direct session_share (participant) on projA AND plugin viewer oversight on projA + projC.
    memDb.sessionShares.push({
      id: 'shr-pA',
      server_id: 'srv-full',
      session_name: 'deck_projA_brain',
      target_user_id: 'member-proj-part',
      role: 'participant',
      created_by: 'owner-1',
      created_at: now - 1000,
      expires_at: null,
      revoked_at: null,
    });

    const stubPlugin: EnterpriseServerPlugin = {
      name: 'enterprise-stub',
      schemaCompat: { pluginName: 'enterprise-stub', expectedSchemaVersion: 1 },
      resolveGlobalTaskExtraAccess: async (_db, userId) => {
        if (userId === 'outsider-1' || userId === 'member-proj-part') {
          return [
            {
              serverId: 'srv-full',
              scope: 'sessions',
              allowedBrainSessions: ['deck_projA_brain', 'deck_projC_brain'],
              role: 'viewer',
              groupId: 'dept-platform',
              groupName: 'Platform Dept',
            },
          ];
        }
        return [];
      },
    };
    __setLoadedEnterpriseServerPluginForTests(stubPlugin);

    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-full',
      taskId: 'tsk_a',
      projectName: 'project-alpha',
      brainSession: 'deck_projA_brain',
      brainLabel: 'Alpha Brain',
      title: 'Task A',
      status: 'working',
      createdAt: now - 2000,
      updatedAt: now - 500,
    });
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-full',
      taskId: 'tsk_b',
      projectName: 'project-beta',
      brainSession: 'deck_projB_brain',
      brainLabel: 'Beta Secret Brain',
      title: 'Secret B',
      status: 'working',
      createdAt: now - 2000,
      updatedAt: now - 500,
    });
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-full',
      taskId: 'tsk_c',
      projectName: 'project-gamma',
      brainSession: 'deck_projC_brain',
      brainLabel: 'Gamma Brain',
      title: 'Task C',
      status: 'working',
      createdAt: now - 2000,
      updatedAt: now - 500,
    });

    // Outsider receives ONLY plugin sessions as strictly viewer + group metadata (zero projB leakage)
    const outsiderSnap = await listGlobalTaskSnapshotForUser(db, 'outsider-1');
    expect(outsiderSnap.servers[0]).toMatchObject({
      id: 'srv-full',
      scope: 'sessions',
      accessScope: 'org_oversight',
      shareRole: 'viewer',
      groupId: 'dept-platform',
      groupName: 'Platform Dept',
    });
    expect(outsiderSnap.brains.map((b) => b.sessionName)).toEqual(['deck_projA_brain', 'deck_projC_brain']);
    expect(outsiderSnap.tasks.map((t) => t.taskId).sort()).toEqual(['tsk_a', 'tsk_c']);
    expect(outsiderSnap.tasks.every((t) => t.shareRole === 'viewer' && t.groupId === 'dept-platform')).toBe(true);

    // Hybrid user keeps participant ONLY on projA while projC remains viewer (never elevated!).
    const hybridSnap = await listGlobalTaskSnapshotForUser(db, 'member-proj-part');
    const brainA = hybridSnap.brains.find((b) => b.sessionName === 'deck_projA_brain');
    const brainC = hybridSnap.brains.find((b) => b.sessionName === 'deck_projC_brain');
    expect(brainA?.shareRole).toBe('participant');
    expect(brainC?.shareRole).toBe('viewer');
    const taskA = hybridSnap.tasks.find((t) => t.taskId === 'tsk_a');
    const taskC = hybridSnap.tasks.find((t) => t.taskId === 'tsk_c');
    expect(taskA?.shareRole).toBe('participant');
    expect(taskC?.shareRole).toBe('viewer');

    // Revoke session share via HTTP route -> notifyAccessChanged refreshes live socket immediately!
    __setLoadedEnterpriseServerPluginForTests(null);
    const liveFrames: GlobalTaskServerFrame[] = [];
    await globalTaskHub.handleConnection(makeMockSocket(liveFrames), 'member-proj-part', db);

    const env = {
      DB: db,
      JWT_SIGNING_KEY: 'test-secret-0123456789abcdef012345',
      BOT_ENCRYPTION_KEY: 'bot-encryption-key-0123456789abcdef',
      SERVER_URL: 'http://localhost',
      ALLOWED_ORIGINS: '',
      TRUSTED_PROXIES: '',
      BIND_HOST: '127.0.0.1',
      PORT: '3000',
      NODE_ENV: 'development',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
    } as unknown as Env;
    const app = buildApp(env);
    const ownerJwt = await signJwt({ sub: 'owner-1', role: 'member' }, env.JWT_SIGNING_KEY, 3600);
    const delRes = await app.request('/api/server/srv-full/shares/shr-pA', {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${ownerJwt}`,
      },
    }, env);
    expect(delRes.status).toBe(200);

    // Owner-only task-pair brief & close routes still reject shared participants & viewers.
    const partJwt = await signJwt({ sub: 'member-proj-part', role: 'member' }, env.JWT_SIGNING_KEY, 3600);
    const viewJwt = await signJwt({ sub: 'member-server-view', role: 'member' }, env.JWT_SIGNING_KEY, 3600);
    const closeByPartRes = await app.request('/api/server/srv-full/task-pairs/tsk_a/close', {
      method: 'POST',
      headers: { Authorization: `Bearer ${partJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'cancel' }),
    }, env);
    expect(closeByPartRes.status).toBe(403);
    const closeByViewRes = await app.request('/api/server/srv-full/task-pairs/tsk_a/close', {
      method: 'POST',
      headers: { Authorization: `Bearer ${viewJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'cancel' }),
    }, env);
    expect(closeByViewRes.status).toBe(403);
    const briefByPartRes = await app.request('/api/server/srv-full/task-pairs/tsk_a/brief', {
      headers: { Authorization: `Bearer ${partJwt}` },
    }, env);
    expect(briefByPartRes.status).toBe(403);

    // Wait microtask for fire-and-forget notifyAccessChanged
    await new Promise((r) => setTimeout(r, 20));
    const latestSnap = [...liveFrames].reverse().find((f) => f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT);
    expect(latestSnap && latestSnap.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT ? latestSnap.servers : null).toEqual([]);
    expect(latestSnap && latestSnap.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT ? latestSnap.tasks : null).toEqual([]);

    // Future live push after revocation must NOT be delivered
    const beforeCount = liveFrames.length;
    await globalTaskHub.broadcastTaskUpsert((await getGlobalTaskSummaryForServerTask(db, 'srv-full', 'tsk_a'))!);
    expect(liveFrames.length).toBe(beforeCount);

    // Disabling server owner immediately drops access for active server_shares users!
    memDb.serverShares.push({
      id: 'shr-srv-active',
      server_id: 'srv-full',
      target_user_id: 'member-server-part',
      role: 'participant',
      exec_granted: false,
      created_by: 'owner-1',
      created_at: now,
      expires_at: null,
      revoked_at: null,
    });
    expect((await resolveGlobalTaskAccessForUser(db, 'member-server-part')).length).toBe(1);
    memDb.users.get('owner-1')!.status = 'disabled';
    await revokeAccountEverywhere(db, 'owner-1', { kind: 'disable' });
    expect(await resolveGlobalTaskAccessForUser(db, 'member-server-part')).toEqual([]);
  });

  it('strips unshared/unknown dependency IDs & titles while preserving waiting state across snapshot and live UPSERT (P0-1)', async () => {
    const now = Date.now();
    memDb.sessionShares.push({
      id: 'shr-p1-projA',
      server_id: 'srv-full',
      session_name: 'deck_projA_brain',
      target_user_id: 'member-proj-part',
      role: 'participant',
      created_by: 'owner-1',
      created_at: now - 10_000,
      expires_at: null,
      revoked_at: null,
    });
    const depSecret = {
      serverId: 'srv-full',
      taskId: 'tsk_dep_secret_b',
      projectName: 'projB',
      brainSession: 'deck_projB_brain',
      brainLabel: 'Project B',
      title: 'Secret Upstream Task B',
      status: 'done',
      flags: [] as string[],
      round: 1,
      checklist: { total: 1, implemented: 1, audited: 1 },
      isTerminal: true,
      needsAttention: false,
      createdAt: now - 10_000,
      updatedAt: now - 5_000,
    };
    const depAllowed = {
      serverId: 'srv-full',
      taskId: 'tsk_dep_allowed_a',
      projectName: 'projA',
      brainSession: 'deck_projA_brain',
      brainLabel: 'Project A',
      title: 'Allowed Upstream Task A',
      status: 'working',
      flags: [] as string[],
      round: 1,
      checklist: { total: 1, implemented: 0, audited: 0 },
      isTerminal: false,
      needsAttention: false,
      createdAt: now - 9_000,
      updatedAt: now - 4_000,
    };
    const waitingMixed = {
      serverId: 'srv-full',
      taskId: 'tsk_wait_mixed',
      projectName: 'projA',
      brainSession: 'deck_projA_brain',
      brainLabel: 'Project A',
      title: 'Waiting Mixed Deps',
      status: 'queued',
      flags: [] as string[],
      round: 1,
      checklist: { total: 1, implemented: 0, audited: 0 },
      isTerminal: false,
      needsAttention: false,
      scheduling: {
        dependsOn: ['tsk_dep_allowed_a', 'tsk_dep_secret_b', 'tsk_dep_missing'],
        dependencyTitles: {
          tsk_dep_allowed_a: 'Allowed Upstream Task A',
          tsk_dep_secret_b: 'Secret Upstream Task B',
          tsk_dep_missing: 'Deleted Secret Task',
        },
        completedDepIds: ['tsk_dep_secret_b', 'tsk_dep_missing'],
      },
      createdAt: now - 8_000,
      updatedAt: now - 2_000,
    };
    const waitingOnlySecret = {
      serverId: 'srv-full',
      taskId: 'tsk_wait_only_secret',
      projectName: 'projA',
      brainSession: 'deck_projA_brain',
      brainLabel: 'Project A',
      title: 'Waiting Secret Only',
      status: 'queued',
      flags: [] as string[],
      round: 1,
      checklist: { total: 1, implemented: 0, audited: 0 },
      isTerminal: false,
      needsAttention: false,
      scheduling: {
        dependsOn: ['tsk_dep_secret_b'],
        dependencyTitles: { tsk_dep_secret_b: 'Secret Upstream Task B' },
        completedDepIds: ['tsk_dep_secret_b'],
      },
      createdAt: now - 7_000,
      updatedAt: now - 1_000,
    };

    await upsertGlobalTaskSummary(db, depSecret);
    await upsertGlobalTaskSummary(db, depAllowed);
    await upsertGlobalTaskSummary(db, waitingMixed);
    await upsertGlobalTaskSummary(db, waitingOnlySecret);

    // Owner still receives full unredacted dependency graph
    const ownerSnap = await listGlobalTaskSnapshotForUser(db, 'owner-1');
    const ownerMixed = ownerSnap.tasks.find((t) => t.taskId === 'tsk_wait_mixed');
    expect(ownerMixed?.scheduling?.dependsOn).toEqual(['tsk_dep_allowed_a', 'tsk_dep_secret_b', 'tsk_dep_missing']);
    expect(ownerMixed?.scheduling?.dependencyTitles).toEqual({
      tsk_dep_allowed_a: 'Allowed Upstream Task A',
      tsk_dep_secret_b: 'Secret Upstream Task B',
      tsk_dep_missing: 'Deleted Secret Task',
    });
    expect(ownerMixed?.scheduling?.completedDepIds).toEqual(['tsk_dep_secret_b', 'tsk_dep_missing']);
    expect(ownerMixed?.scheduling?.hiddenDependencyCount).toBeUndefined();

    // Scoped session_share user receives ONLY tsk_dep_allowed_a + hiddenDependencyCount preserving waiting state
    const scopedSnap = await listGlobalTaskSnapshotForUser(db, 'member-proj-part');
    const scopedMixed = scopedSnap.tasks.find((t) => t.taskId === 'tsk_wait_mixed');
    expect(scopedMixed?.scheduling).toEqual({
      dependsOn: ['tsk_dep_allowed_a'],
      dependencyTitles: { tsk_dep_allowed_a: 'Allowed Upstream Task A' },
      hiddenDependencyCount: 2,
    });
    const scopedOnlySecret = scopedSnap.tasks.find((t) => t.taskId === 'tsk_wait_only_secret');
    expect(scopedOnlySecret?.status).toBe('queued');
    expect(scopedOnlySecret?.scheduling).toEqual({ hiddenDependencyCount: 1 });
    expect(JSON.stringify(scopedSnap)).not.toContain('Secret Upstream Task B');
    expect(JSON.stringify(scopedSnap)).not.toContain('tsk_dep_secret_b');
    expect(JSON.stringify(scopedSnap)).not.toContain('Deleted Secret Task');

    // Live UPSERT via GlobalTaskHub must project the same dep stripping per recipient!
    const hub = new GlobalTaskHub();
    const ownerFrames: GlobalTaskServerFrame[] = [];
    const scopedFrames: GlobalTaskServerFrame[] = [];
    await hub.handleConnection(makeMockSocket(ownerFrames), 'owner-1', db);
    await hub.handleConnection(makeMockSocket(scopedFrames), 'member-proj-part', db);
    ownerFrames.length = 0;
    scopedFrames.length = 0;

    await hub.broadcastTaskUpsert((await getGlobalTaskSummaryForServerTask(db, 'srv-full', 'tsk_wait_mixed'))!);
    const ownerUpsert = ownerFrames.find((f) => f.type === GLOBAL_TASK_MODE_MSG.UPSERT);
    const scopedUpsert = scopedFrames.find((f) => f.type === GLOBAL_TASK_MODE_MSG.UPSERT);
    expect(ownerUpsert && ownerUpsert.type === GLOBAL_TASK_MODE_MSG.UPSERT ? ownerUpsert.task.scheduling?.dependsOn : null)
      .toEqual(['tsk_dep_allowed_a', 'tsk_dep_secret_b', 'tsk_dep_missing']);
    expect(scopedUpsert && scopedUpsert.type === GLOBAL_TASK_MODE_MSG.UPSERT ? scopedUpsert.task.scheduling : null)
      .toEqual({
        dependsOn: ['tsk_dep_allowed_a'],
        dependencyTitles: { tsk_dep_allowed_a: 'Allowed Upstream Task A' },
        hiddenDependencyCount: 2,
      });
    expect(JSON.stringify(scopedUpsert)).not.toContain('Secret Upstream Task B');
    hub.stop();
  });

  it('evicts idle subscribers on share TTL expiry, OSS admin disable of offline owner, cross-replica notify, and drops stale in-flight snapshots (P0-2)', async () => {
    const baseNow = 1_750_000_000_000;
    vi.useFakeTimers({ now: baseNow });
    try {
      // Case A: TTL expiry on idle WebSocket with zero PINGs
      memDb.sessionShares = [
        {
          id: 'shr-ttl',
          server_id: 'srv-full',
          session_name: 'deck_projA_brain',
          target_user_id: 'member-proj-part',
          role: 'participant',
          created_by: 'owner-1',
          created_at: baseNow,
          expires_at: baseNow + 5_000,
          revoked_at: null,
        },
      ];
      const hub = new GlobalTaskHub();
      const ttlFrames: GlobalTaskServerFrame[] = [];
      await hub.handleConnection(makeMockSocket(ttlFrames), 'member-proj-part', db);
      const initialSnap = ttlFrames[0]!;
      expect(initialSnap.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT && initialSnap.servers.map((s) => s.id)).toEqual(['srv-full']);
      ttlFrames.length = 0;

      // Advance fake clock cleanly to expiry with NO client PINGs
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => expect(ttlFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT)).toBe(true));
      const expiredSnap = ttlFrames.find((f) => f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT);
      expect(expiredSnap && expiredSnap.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT ? expiredSnap.servers : null).toEqual([]);
      expect(expiredSnap && expiredSnap.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT ? expiredSnap.tasks : null).toEqual([]);
      await hub.stop();
    } finally {
      vi.useRealTimers();
    }

    // Case B: OSS POST /api/admin/users/:id/disable disabling an offline owner immediately notifies GlobalTaskHub!
    // AND Case C: Cross-replica handleAccountNotifyPayload refreshes live subscriptions cleanly.
    const now = Date.now();
    memDb.serverShares.push({
      id: 'shr-srv-admin',
      server_id: 'srv-full',
      target_user_id: 'member-server-part',
      role: 'participant',
      exec_granted: false,
      created_by: 'owner-1',
      created_at: now,
      expires_at: null,
      revoked_at: null,
    });
    const framesAdmin: GlobalTaskServerFrame[] = [];
    await globalTaskHub.handleConnection(makeMockSocket(framesAdmin), 'member-server-part', db);
    framesAdmin.length = 0;

    // Cross-replica notify payload when owner-1 disabled remotely
    memDb.users.get('owner-1')!.status = 'disabled';
    handleAccountNotifyPayload(db, JSON.stringify({ userId: 'owner-1', kind: 'disable' }));
    await vi.waitFor(() => expect(framesAdmin.some((f) => f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT)).toBe(true));
    const afterNotifySnap = framesAdmin.find((f) => f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT);
    expect(afterNotifySnap && afterNotifySnap.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT ? afterNotifySnap.servers : null).toEqual([]);

    // Re-enable owner-1 and test OSS admin disable route directly
    memDb.users.get('owner-1')!.status = 'active';
    await globalTaskHub.refreshLiveSubscriptions(db);
    await vi.waitFor(() => {
      const snaps = framesAdmin.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT);
      const last = snaps.at(-1);
      expect(last && last.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT ? last.servers.map((s) => s.id) : []).toEqual(['srv-full']);
    });
    framesAdmin.length = 0;

    const env = {
      JWT_SIGNING_KEY: 'shared-access-secret-key-at-least-32b',
      BOT_ENCRYPTION_KEY: 'bot-encryption-key-0123456789abcdef',
      SERVER_URL: 'http://localhost',
      ALLOWED_ORIGINS: '',
      TRUSTED_PROXIES: '',
      DB: db,
      BIND_HOST: '127.0.0.1',
      PORT: '3000',
      NODE_ENV: 'development',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
    } as unknown as Env;
    const app = buildApp(env);
    const adminJwt = await signJwt({ sub: 'admin-1', role: 'admin' }, env.JWT_SIGNING_KEY, 3600);
    const disableRes = await app.request('/api/admin/users/owner-1/disable', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminJwt}` },
    }, env);
    expect(disableRes.status).toBe(200);
    const afterAdminSnap = framesAdmin.find((f) => f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT);
    expect(afterAdminSnap && afterAdminSnap.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT ? afterAdminSnap.servers : null).toEqual([]);

    // Case D: Slow in-flight initial snapshot resolved AFTER revocation must be discarded via shared accessRevision!
    memDb.users.get('owner-1')!.status = 'active';
    let releaseSlowQuery!: () => void;
    let stallSummaryQueries = true;
    const baseQuery = db.query.bind(db);
    const racingDb: Database = {
      ...db,
      query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
        if (stallSummaryQueries && sql.toLowerCase().includes('from global_task_pair_summaries') && sql.toLowerCase().includes('is_terminal = false')) {
          await new Promise<void>((resolve) => { releaseSlowQuery = resolve; });
        }
        return baseQuery<T>(sql, params);
      },
    };
    const raceHub = new GlobalTaskHub();
    const raceFrames: GlobalTaskServerFrame[] = [];
    const pendingConn = raceHub.handleConnection(makeMockSocket(raceFrames), 'member-server-part', racingDb);
    await vi.waitFor(() => expect(typeof releaseSlowQuery).toBe('function'));
    // Revoke share while initial snapshot query is suspended mid-flight
    stallSummaryQueries = false;
    memDb.serverShares = [];
    await raceHub.notifyAccessChanged(racingDb, { userId: 'member-server-part', serverId: 'srv-full' });
    // Now unblock the stale pre-revocation query
    releaseSlowQuery();
    await pendingConn;
    const snaps = raceFrames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT);
    // Only the post-revocation empty snapshot may land; stale pre-revocation snapshot MUST be dropped!
    expect(snaps).toHaveLength(1);
    expect(snaps[0] && snaps[0].type === GLOBAL_TASK_MODE_MSG.SNAPSHOT ? snaps[0].servers : null).toEqual([]);
    await raceHub.stop();
  });

  it('merges overlapping server/session/plugin roles order-independently and notifies full->full override downgrades (P0-3)', async () => {
    const now = Date.now();
    // Scenario 1: server_share(viewer) BEFORE session_share(participant on projA)
    memDb.serverShares = [
      {
        id: 'shr-srv-v',
        server_id: 'srv-full',
        target_user_id: 'member-server-view',
        role: 'viewer',
        exec_granted: false,
        created_by: 'owner-1',
        created_at: now - 10_000,
        expires_at: null,
        revoked_at: null,
      },
    ];
    memDb.sessionShares = [
      {
        id: 'shr-sess-p',
        server_id: 'srv-full',
        session_name: 'deck_projA_brain',
        target_user_id: 'member-server-view',
        role: 'participant',
        created_by: 'owner-1',
        created_at: now - 5_000,
        expires_at: null,
        revoked_at: null,
      },
    ];
    const orderA = await resolveGlobalTaskAccessForUser(db, 'member-server-view');

    // Scenario 2: session_share(participant on projA) BEFORE server_share(viewer) + plugin full(viewer)
    memDb.serverShares = [
      {
        id: 'shr-srv-v-late',
        server_id: 'srv-full',
        target_user_id: 'member-server-view',
        role: 'viewer',
        exec_granted: false,
        created_by: 'owner-1',
        created_at: now - 1_000,
        expires_at: null,
        revoked_at: null,
      },
    ];
    const orderB = await resolveGlobalTaskAccessForUser(db, 'member-server-view');
    expect(orderA).toEqual(orderB);
    expect(orderA[0]).toMatchObject({
      server: expect.objectContaining({ id: 'srv-full' }),
      scope: 'full',
      shareRole: 'viewer',
      sessionRoles: new Map([['deck_projA_brain', 'participant']]),
    });

    // Live full->full override downgrade: subscribe while projA is participant on viewer server, then revoke session_share
    const hub = new GlobalTaskHub();
    const frames: GlobalTaskServerFrame[] = [];
    await hub.handleConnection(makeMockSocket(frames), 'member-server-view', db);
    const firstSnap = frames.find((f) => f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT)!;
    expect(firstSnap.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT ? firstSnap.brains.find((b) => b.sessionName === 'deck_projA_brain')?.shareRole : null).toBe('participant');
    frames.length = 0;

    // Revoke only the session_share: user keeps full access via server_share(viewer), so server transition is full -> full!
    memDb.sessionShares[0]!.revoked_at = Date.now();
    await hub.notifyAccessChanged(db, { userId: 'member-server-view', serverId: 'srv-full' });
    await vi.waitFor(() => expect(frames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT)).toBe(true));
    const afterDowngrade = frames.find((f) => f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT)!;
    expect(afterDowngrade.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT ? afterDowngrade.brains.find((b) => b.sessionName === 'deck_projA_brain')?.shareRole : null).toBe('viewer');
    await hub.stop();
  });

  it('computes accurate 24h/48h/1w/1m completion stats across >55 done tasks with mutedProjectKeys filtering while keeping muted brains visible (P0-5)', async () => {
    const now = Date.now();
    // Insert 56 done tasks in Project A directly into summary rows across 24h / 7d / 30d buckets
    // (5 within 24h, 10 at 4d [in w1], 41 at 20d [in m1] -> cumulative 5 / 5 / 15 / 56, exceeding the 50-row UI cap!)
    for (let i = 0; i < 56; i += 1) {
      const ageMs = i < 5
        ? 60_000
        : i < 15
          ? 4 * 24 * 60 * 60_000
          : 20 * 24 * 60 * 60_000;
      const endedAt = now - ageMs;
      memDb.insertSummaryDirectly({
        server_id: 'srv-full',
        task_id: `tsk_stat_a_${i}`,
        project_name: 'project-alpha',
        brain_session: 'deck_projA_brain',
        brain_label: 'Alpha Brain',
        title: `Done A ${i}`,
        status: 'done',
        flags_json: '[]',
        round: 1,
        checklist_total: 1,
        checklist_implemented: 1,
        checklist_audited: 1,
        executor_label: null,
        auditor_label: null,
        auditor: null,
        executor_model: null,
        auditor_model: null,
        live_summary: null,
        last_audit_json: null,
        scheduling_json: null,
        is_terminal: true,
        needs_attention: false,
        started_at: endedAt - 10_000,
        ended_at: endedAt,
        created_at: endedAt - 10_000,
        updated_at: endedAt,
      });
    }
    // Insert 10 recent 24h done tasks in Project B that MUST be excluded when projB is muted
    for (let i = 0; i < 10; i += 1) {
      await upsertGlobalTaskSummary(db, {
        serverId: 'srv-full',
        taskId: `tsk_stat_b_${i}`,
        projectName: 'project-beta',
        brainSession: 'deck_projB_brain',
        brainLabel: 'Beta Secret Brain',
        title: `Done B ${i}`,
        status: 'done',
        flags: [],
        round: 1,
        checklist: { total: 1, implemented: 1, audited: 1 },
        isTerminal: true,
        needsAttention: false,
        startedAt: now - 30_000,
        endedAt: now - 5_000,
        createdAt: now - 30_000,
        updatedAt: now - 5_000,
      });
    }

    const mutedProjectKey = 'srv-full\u0000deck_projB_brain';
    const filteredSnap = await listGlobalTaskSnapshotForUser(db, 'owner-1', [], [mutedProjectKey]);
    // All brains stay present so the muted project checkbox remains visible & re-toggleable
    expect(filteredSnap.brains.map((b) => b.sessionName).sort()).toEqual(['deck_projA_brain', 'deck_projB_brain', 'deck_projC_brain']);
    expect(filteredSnap.tasks.every((t) => t.brainSession === 'deck_projA_brain')).toBe(true);
    expect(filteredSnap.stats).toEqual({
      h24: { completedCount: 5, avgDurationMs: 10_000 },
      h48: { completedCount: 5, avgDurationMs: 10_000 },
      w1: { completedCount: 15, avgDurationMs: 10_000 },
      m1: { completedCount: 56, avgDurationMs: 10_000 },
    });

    // Verify HTTP route /api/global-tasks?mutedProjectKeys=... returns the exact filtered stats
    const env = {
      JWT_SIGNING_KEY: 'shared-access-secret-key-at-least-32b',
      BOT_ENCRYPTION_KEY: 'bot-encryption-key-0123456789abcdef',
      SERVER_URL: 'http://localhost',
      ALLOWED_ORIGINS: '',
      TRUSTED_PROXIES: '',
      DB: db,
      BIND_HOST: '127.0.0.1',
      PORT: '3000',
      NODE_ENV: 'development',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
    } as unknown as Env;
    const app = buildApp(env);
    const ownerJwt = await signJwt({ sub: 'owner-1', role: 'member' }, env.JWT_SIGNING_KEY, 3600);
    const httpRes = await app.request(
      `/api/global-tasks?mutedProjectKeys=${encodeURIComponent(JSON.stringify([mutedProjectKey]))}`,
      { headers: { Authorization: `Bearer ${ownerJwt}` } },
      env,
    );
    expect(httpRes.status).toBe(200);
    const httpSnap = await httpRes.json() as {
      stats?: { h24: { completedCount: number }; m1: { completedCount: number } };
      brains: Array<{ sessionName: string }>;
    };
    expect(httpSnap.stats?.h24.completedCount).toBe(5);
    expect(httpSnap.stats?.m1.completedCount).toBe(56);
    expect(httpSnap.brains.map((b) => b.sessionName).sort()).toEqual(['deck_projA_brain', 'deck_projB_brain', 'deck_projC_brain']);
  });

  it('guards final snapshot & UPSERT sends with expiry/generation fences without cancelling in-flight filter/revocation snapshots (R3 P0-1)', async () => {
    const baseNow = 1_760_000_000_000;
    vi.useFakeTimers({ now: baseNow });
    try {
      // Part A: Initial snapshot whose DB query crosses natural TTL expiry MUST be rejected (not committed) even without an expiry timer!
      memDb.sessionShares = [
        {
          id: 'shr-exp-inflight',
          server_id: 'srv-full',
          session_name: 'deck_projA_brain',
          target_user_id: 'member-proj-part',
          role: 'participant',
          created_by: 'owner-1',
          created_at: baseNow - 1_000,
          expires_at: baseNow + 2_000,
          revoked_at: null,
        },
      ];
      let releaseSlowSnap!: () => void;
      let holdFirstSummary = true;
      const baseQuery = db.query.bind(db);
      const expiringDb: Database = {
        ...db,
        query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
          if (holdFirstSummary && sql.toLowerCase().includes('from global_task_pair_summaries') && sql.toLowerCase().includes('is_terminal = false')) {
            holdFirstSummary = false;
            await new Promise<void>((resolve) => { releaseSlowSnap = resolve; });
          }
          return baseQuery<T>(sql, params);
        },
      };
      const expHub = new GlobalTaskHub();
      const expFrames: GlobalTaskServerFrame[] = [];
      const pendingInit = expHub.handleConnection(makeMockSocket(expFrames), 'member-proj-part', expiringDb);
      await vi.waitFor(() => expect(typeof releaseSlowSnap).toBe('function'));
      // Advance clock past TTL BEFORE slow initial snapshot query returns
      vi.setSystemTime(baseNow + 2_500);
      releaseSlowSnap();
      await pendingInit;
      await vi.waitFor(() => expect(expFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT)).toBe(true));
      // Stale expired snapshot was discarded; only post-expiry empty snapshot committed!
      expect(expFrames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT)).toHaveLength(1);
      const latestExpSnap = expFrames.find((f) => f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT)!;
      expect(latestExpSnap.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT ? latestExpSnap.servers : null).toEqual([]);
      await expHub.stop();
    } finally {
      vi.useRealTimers();
    }

    // Part B: Pending SET_FILTER / revocation snapshot is NOT swallowed by concurrent broadcastTaskUpsert,
    // AND broadcastTaskUpsert drops stale frames when access changes OR dependency projection completes after revocation!
    const now = Date.now();
    memDb.sessionShares = [
      {
        id: 'shr-pA-live',
        server_id: 'srv-full',
        session_name: 'deck_projA_brain',
        target_user_id: 'member-proj-part',
        role: 'participant',
        created_by: 'owner-1',
        created_at: now - 5_000,
        expires_at: null,
        revoked_at: null,
      },
      {
        id: 'shr-srv-part-live',
        server_id: 'srv-full',
        target_user_id: 'member-server-part',
        role: 'participant',
        created_by: 'owner-1',
        created_at: now - 5_000,
        expires_at: null,
        revoked_at: null,
      } as unknown as never,
    ];
    memDb.serverShares = [
      {
        id: 'shr-srv-part-live',
        server_id: 'srv-full',
        target_user_id: 'member-server-part',
        role: 'participant',
        exec_granted: false,
        created_by: 'owner-1',
        created_at: now - 5_000,
        expires_at: null,
        revoked_at: null,
      },
    ];
    memDb.sessionShares = [
      {
        id: 'shr-pA-live',
        server_id: 'srv-full',
        session_name: 'deck_projA_brain',
        target_user_id: 'member-proj-part',
        role: 'participant',
        created_by: 'owner-1',
        created_at: now - 5_000,
        expires_at: null,
        revoked_at: null,
      },
    ];
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-full',
      taskId: 'tsk_dep_hidden',
      projectName: 'project-beta',
      brainSession: 'deck_projB_brain',
      brainLabel: 'Beta',
      title: 'Hidden Dep',
      status: 'working',
      createdAt: now - 2_000,
      updatedAt: now - 1_000,
    });
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-full',
      taskId: 'tsk_broadcast_dep',
      projectName: 'project-alpha',
      brainSession: 'deck_projA_brain',
      brainLabel: 'Alpha',
      title: 'Waiting Task',
      status: 'queued',
      scheduling: { dependsOn: ['tsk_dep_hidden'] },
      createdAt: now - 2_000,
      updatedAt: now - 500,
    });

    // Gate SET_FILTER snapshot mid-query while broadcastTaskUpsert triggers concurrent verify + dep projection!
    let releaseFilterSnap: (() => void) | null = null;
    let releaseDepQuery: (() => void) | null = null;
    let stallFilterQuery = false;
    let stallDepQuery = false;
    const baseQuery2 = db.query.bind(db);
    const stagedDb: Database = {
      ...db,
      query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
        const norm = sql.toLowerCase().replace(/\s+/g, ' ').trim();
        if (stallFilterQuery && norm.includes('from sessions where server_id in')) {
          stallFilterQuery = false;
          await new Promise<void>((resolve) => { releaseFilterSnap = resolve; });
        }
        if (stallDepQuery && norm.includes('select server_id, task_id, status') && norm.includes('from global_task_pair_summaries')) {
          stallDepQuery = false;
          await new Promise<void>((resolve) => { releaseDepQuery = resolve; });
        }
        return baseQuery2<T>(sql, params);
      },
    };
    const hub = new GlobalTaskHub();
    const msgHandlers = new Map<WebSocket, (raw: string) => void>();
    const makeTrackingSocket = (frames: GlobalTaskServerFrame[]) => {
      const ws = {
        readyState: WebSocket.OPEN,
        send: vi.fn((data: string) => { frames.push(JSON.parse(data) as GlobalTaskServerFrame); }),
        on: vi.fn((ev: string, cb: (raw: string) => void) => {
          if (ev === 'message') msgHandlers.set(ws as unknown as WebSocket, cb);
        }),
        once: vi.fn(),
        close: vi.fn(),
      } as unknown as WebSocket;
      return ws;
    };
    const scopedFrames: GlobalTaskServerFrame[] = [];
    const ownerFrames: GlobalTaskServerFrame[] = [];
    const scopedWs = makeTrackingSocket(scopedFrames);
    await hub.handleConnection(scopedWs, 'member-proj-part', stagedDb);
    await hub.handleConnection(makeTrackingSocket(ownerFrames), 'owner-1', stagedDb);
    scopedFrames.length = 0;
    ownerFrames.length = 0;

    // 1) Owner sends SET_FILTER -> pending filtered snapshot is held in-flight
    stallFilterQuery = true;
    msgHandlers.get(makeTrackingSocket([]))?.('');
    // Trigger SET_FILTER via scopedWs too!
    msgHandlers.get(scopedWs)!(JSON.stringify({
      type: GLOBAL_TASK_MODE_MSG.SET_FILTER,
      mutedServerIds: [],
      mutedProjectKeys: ['srv-full\u0000deck_projB_brain'],
    }));
    await vi.waitFor(() => expect(typeof releaseFilterSnap).toBe('function'));

    // 2) While SET_FILTER snapshot is loading AND dep projection for UPSERT stalls, broadcastTaskUpsert runs:
    //    - broadcast re-verify MUST NOT cancel the pending SET_FILTER snapshot!
    //    - Then revoke member-proj-part's share DURING dep projection await -> scoped user MUST NOT receive stale UPSERT, while allowed owner STILL receives UPSERT!
    const rowToSend = (await getGlobalTaskSummaryForServerTask(stagedDb, 'srv-full', 'tsk_broadcast_dep'))!;
    stallDepQuery = true;
    const pendingUpsert = hub.broadcastTaskUpsert(rowToSend);
    await vi.waitFor(() => expect(typeof releaseDepQuery).toBe('function'));

    // Revoke scoped user while dep projection for broadcastTaskUpsert is still awaiting!
    memDb.sessionShares = [];
    await hub.notifyAccessChanged(stagedDb, { userId: 'member-proj-part', serverId: 'srv-full' });

    // Unblock both the delayed dep projection and the delayed filter snapshot
    releaseDepQuery!();
    await pendingUpsert;
    releaseFilterSnap!();
    await new Promise((r) => setTimeout(r, 20));

    // Scoped user did NOT receive the stale pre-revocation UPSERT (only post-revocation empty SNAPSHOT)!
    expect(scopedFrames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.UPSERT)).toHaveLength(0);
    // Allowed owner DID receive the UPSERT (positive control)
    expect(ownerFrames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.UPSERT)).toHaveLength(1);

    // 3) Re-grant share, initiate SET_FILTER snapshot while ANOTHER non-revocation broadcastTaskUpsert completes concurrently -> SET_FILTER snapshot STILL completes and sends!
    memDb.sessionShares = [
      {
        id: 'shr-pA-2',
        server_id: 'srv-full',
        session_name: 'deck_projA_brain',
        target_user_id: 'member-proj-part',
        role: 'participant',
        created_by: 'owner-1',
        created_at: Date.now(),
        expires_at: null,
        revoked_at: null,
      },
    ];
    await hub.notifyAccessChanged(stagedDb, { userId: 'member-proj-part', serverId: 'srv-full' });
    scopedFrames.length = 0;

    releaseFilterSnap = null;
    stallFilterQuery = true;
    msgHandlers.get(scopedWs)!(JSON.stringify({
      type: GLOBAL_TASK_MODE_MSG.SET_FILTER,
      mutedServerIds: [],
      mutedProjectKeys: ['srv-full\u0000deck_projA_brain'],
    }));
    await vi.waitFor(() => expect(typeof releaseFilterSnap).toBe('function'));
    await hub.broadcastTaskUpsert(rowToSend);
    releaseFilterSnap!();
    await vi.waitFor(() => expect(scopedFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT)).toBe(true));
    const deliveredFilterSnap = scopedFrames.find((f) => f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT)!;
    // Project A was muted by SET_FILTER, so the pending SET_FILTER snapshot wasn't swallowed and excludes Project A tasks!
    expect(deliveredFilterSnap.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT ? deliveredFilterSnap.tasks : null).toEqual([]);
    await hub.stop();
  });

  it('delivers all concurrent distinct events using shared ACL lookup and discards stale projections and slow snapshots on narrowing (R4 P0-1 & P0-2)', async () => {
    const now = Date.now();
    memDb.users.set('member-shared', {
      id: 'member-shared',
      username: 'member-shared',
      status: 'active',
      sessions_valid_after: 0,
    });
    memDb.users.set('oversight-full-user', {
      id: 'oversight-full-user',
      username: 'oversight-full',
      status: 'active',
      sessions_valid_after: 0,
    });
    memDb.sessionShares = [
      {
        id: 'shr-r4-a',
        server_id: 'srv-full',
        session_name: 'deck_projA_brain',
        target_user_id: 'member-shared',
        role: 'participant',
        created_by: 'owner-1',
        created_at: now - 10_000,
        expires_at: null,
        revoked_at: null,
      },
      {
        id: 'shr-r4-b',
        server_id: 'srv-full',
        session_name: 'deck_projB_brain',
        target_user_id: 'member-shared',
        role: 'participant',
        created_by: 'owner-1',
        created_at: now - 10_000,
        expires_at: null,
        revoked_at: null,
      },
    ];

    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-full',
      taskId: 'tsk_dep_b',
      projectName: 'project-beta',
      brainSession: 'deck_projB_brain',
      brainLabel: 'Beta Secret Brain',
      title: 'Beta secret dependency',
      status: 'working',
      createdAt: now - 5_000,
      updatedAt: now - 2_000,
    });
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-full',
      taskId: 'tsk_wait_a',
      projectName: 'project-alpha',
      brainSession: 'deck_projA_brain',
      brainLabel: 'Alpha Brain',
      title: 'Alpha waits on Beta',
      status: 'awaiting_dependencies',
      scheduling: {
        dependsOn: ['tsk_dep_b'],
        dependencyTitles: { tsk_dep_b: 'Beta secret dependency' },
      },
      createdAt: now - 4_000,
      updatedAt: now - 1_000,
    });

    // Verify plugin full oversight emits explicit scope: 'full' with viewer role
    const fullPluginStub: EnterpriseServerPlugin = {
      name: 'test-r4-plugin',
      schemaCompat: { pluginName: 'test-r4-plugin', expectedSchemaVersion: 1 },
      resolveGlobalTaskExtraAccess: async (_db, userId) => (userId === 'oversight-full-user'
        ? [{ serverId: 'srv-full', scope: 'full', role: 'viewer', groupId: 'dept-1', groupName: 'Engineering' }]
        : []),
    };
    __setLoadedEnterpriseServerPluginForTests(fullPluginStub);
    try {
      const fullOversightSnap = await listGlobalTaskSnapshotForUser(db, 'oversight-full-user');
      expect(fullOversightSnap.servers[0]).toMatchObject({
        id: 'srv-full',
        scope: 'full',
        accessScope: 'org_oversight',
        shareRole: 'viewer',
      });
    } finally {
      __setLoadedEnterpriseServerPluginForTests(null);
    }

    let aclQueryCount = 0;
    let holdNextAclQuery = false;
    let releaseAclQuery: (() => void) | null = null;
    let holdDepProjection = false;
    let releaseDepProjection: (() => void) | null = null;
    let holdSlowSnapshotSessions = false;
    let releaseSlowSnapshotSessions: (() => void) | null = null;

    const origQuery = db.query.bind(db);
    const stagedDb: Database = {
      ...db,
      query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
        const norm = sql.toLowerCase().replace(/\s+/g, ' ').trim();
        if (norm.includes('from server_shares') && norm.includes('from session_shares')) {
          aclQueryCount += 1;
          if (holdNextAclQuery) {
            holdNextAclQuery = false;
            await new Promise<void>((resolve) => { releaseAclQuery = resolve; });
          }
        }
        if (holdDepProjection && norm.includes('select server_id, task_id, status') && norm.includes('from global_task_pair_summaries')) {
          holdDepProjection = false;
          await new Promise<void>((resolve) => { releaseDepProjection = resolve; });
        }
        if (holdSlowSnapshotSessions && norm.includes('from sessions where server_id in')) {
          holdSlowSnapshotSessions = false;
          await new Promise<void>((resolve) => { releaseSlowSnapshotSessions = resolve; });
        }
        return origQuery<T>(sql, params);
      },
    };

    const hub = new GlobalTaskHub();
    const frames: GlobalTaskServerFrame[] = [];
    const ws = makeMockSocket(frames);
    await hub.handleConnection(ws, 'member-shared', stagedDb);
    frames.length = 0;

    // 1) Concurrent distinct broadcasts under unchanged ACL share 1 ACL check and ALL deliver without dropping!
    aclQueryCount = 0;
    holdNextAclQuery = true;
    const p1 = hub.notifyBrainText(stagedDb, {
      serverId: 'srv-full',
      sessionName: 'deck_projA_brain',
      eventId: 'evt-conc-1',
      text: 'Concurrent line 1',
      ts: now + 100,
    });
    const p2 = hub.notifyBrainText(stagedDb, {
      serverId: 'srv-full',
      sessionName: 'deck_projA_brain',
      eventId: 'evt-conc-2',
      text: 'Concurrent line 2',
      ts: now + 200,
    });
    await vi.waitFor(() => expect(typeof releaseAclQuery).toBe('function'));
    releaseAclQuery!();
    await Promise.all([p1, p2]);
    expect(aclQueryCount).toBe(1);
    const deliveredTexts = frames
      .filter((f): f is Extract<GlobalTaskServerFrame, { type: typeof GLOBAL_TASK_MODE_MSG.BRAIN_TEXT }> => f.type === GLOBAL_TASK_MODE_MSG.BRAIN_TEXT)
      .map((f) => f.event.eventId);
    expect(deliveredTexts).toEqual(['evt-conc-1', 'evt-conc-2']);

    // 2) Narrowing during in-flight dep projection discards old unredacted projection and delivers narrowed view only
    frames.length = 0;
    const rawWaitTask = (await getGlobalTaskSummaryForServerTask(stagedDb, 'srv-full', 'tsk_wait_a'))!;
    holdDepProjection = true;
    const pendingUpsert = hub.broadcastTaskUpsert(rawWaitTask);
    await vi.waitFor(() => expect(typeof releaseDepProjection).toBe('function'));

    // Revoke Beta share while Alpha task dep projection is awaiting!
    memDb.sessionShares = memDb.sessionShares.filter((s) => s.id !== 'shr-r4-b');
    await hub.notifyAccessChanged(stagedDb, { userId: 'member-shared', serverId: 'srv-full' });
    releaseDepProjection!();
    await pendingUpsert;

    const leakedDepUpsert = frames.some(
      (f) => f.type === GLOBAL_TASK_MODE_MSG.UPSERT
        && f.task.taskId === 'tsk_wait_a'
        && ((f.task.scheduling?.dependsOn?.includes('tsk_dep_b') ?? false)
          || Boolean(f.task.scheduling?.dependencyTitles?.tsk_dep_b)),
    );
    expect(leakedDepUpsert).toBe(false);
    const narrowedUpsert = frames.find(
      (f): f is Extract<GlobalTaskServerFrame, { type: typeof GLOBAL_TASK_MODE_MSG.UPSERT }> =>
        f.type === GLOBAL_TASK_MODE_MSG.UPSERT && f.task.taskId === 'tsk_wait_a',
    );
    const narrowedSnap = frames.find(
      (f): f is Extract<GlobalTaskServerFrame, { type: typeof GLOBAL_TASK_MODE_MSG.SNAPSHOT }> =>
        f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT,
    );
    const latestWaitTask = narrowedUpsert?.task ?? narrowedSnap?.tasks.find((t) => t.taskId === 'tsk_wait_a');
    expect(latestWaitTask?.scheduling?.hiddenDependencyCount).toBe(1);
    expect(latestWaitTask?.scheduling?.dependsOn).toBeUndefined();

    // 3) Slow in-flight REFRESH snapshot with broader ACL vs concurrent live recheck discovering narrowed ACL
    memDb.serverShares.push({
      id: 'srv-shr-temp',
      server_id: 'srv-full',
      target_user_id: 'member-shared',
      role: 'participant',
      created_by: 'owner-1',
      created_at: now - 10_000,
      expires_at: null,
      revoked_at: null,
    });
    const frames2: GlobalTaskServerFrame[] = [];
    let onMsg2: ((raw: string) => void) | null = null;
    const ws2 = {
      readyState: WebSocket.OPEN,
      send: vi.fn((data: string) => { frames2.push(JSON.parse(data) as GlobalTaskServerFrame); }),
      on: vi.fn((ev: string, cb: (raw: string) => void) => {
        if (ev === 'message') onMsg2 = cb;
      }),
      once: vi.fn(),
      close: vi.fn(),
    } as unknown as WebSocket;
    await hub.handleConnection(ws2, 'member-shared', stagedDb);
    frames2.length = 0;

    holdSlowSnapshotSessions = true;
    onMsg2!(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.REFRESH }));
    await vi.waitFor(() => expect(typeof releaseSlowSnapshotSessions).toBe('function'));

    // Before slow full-scope REFRESH finishes, revoke server share (leaving only deck_projA_brain) and run live recheck!
    memDb.serverShares = [];
    await hub.notifyBrainText(stagedDb, {
      serverId: 'srv-full',
      sessionName: 'deck_projA_brain',
      eventId: 'evt-narrow-recheck',
      text: 'Alpha update after narrowing',
      ts: now + 300,
    });
    releaseSlowSnapshotSessions!();
    await new Promise((r) => setTimeout(r, 20));

    const ws2Snaps = frames2.filter(
      (f): f is Extract<GlobalTaskServerFrame, { type: typeof GLOBAL_TASK_MODE_MSG.SNAPSHOT }> =>
        f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT,
    );
    // Slow full-scope REFRESH snapshot MUST NOT be sent! Only the narrowed snapshot appears.
    expect(ws2Snaps.length).toBeGreaterThanOrEqual(1);
    expect(ws2Snaps.every((s) => s.servers[0]?.scope === 'sessions' && s.brains.every((b) => b.sessionName === 'deck_projA_brain'))).toBe(true);

    // Confirm narrowed ACL stays enforced for subsequent events: Beta rejected, Alpha allowed
    frames2.length = 0;
    await hub.notifyBrainText(stagedDb, {
      serverId: 'srv-full',
      sessionName: 'deck_projB_brain',
      eventId: 'evt-beta-blocked',
      text: 'Secret Beta text',
      ts: now + 400,
    });
    await hub.notifyBrainText(stagedDb, {
      serverId: 'srv-full',
      sessionName: 'deck_projA_brain',
      eventId: 'evt-alpha-allowed',
      text: 'Allowed Alpha text',
      ts: now + 500,
    });
    const finalTexts2 = frames2
      .filter((f): f is Extract<GlobalTaskServerFrame, { type: typeof GLOBAL_TASK_MODE_MSG.BRAIN_TEXT }> => f.type === GLOBAL_TASK_MODE_MSG.BRAIN_TEXT)
      .map((f) => f.event.eventId);
    expect(finalTexts2).toEqual(['evt-alpha-allowed']);

    // 4) Narrowing FIRST discovered by sendSnapshotToClient invalidates concurrent broadcastTaskUpsert projection,
    //    AND a rejected active SET_FILTER snapshot releases inFlightSnapshot and cleanly reschedules!
    memDb.sessionShares = [
      {
        id: 'shr-r5-a',
        server_id: 'srv-full',
        session_name: 'deck_projA_brain',
        target_user_id: 'member-shared',
        role: 'participant',
        created_by: 'owner-1',
        created_at: now - 10_000,
        expires_at: null,
        revoked_at: null,
      },
      {
        id: 'shr-r5-b',
        server_id: 'srv-full',
        session_name: 'deck_projB_brain',
        target_user_id: 'member-shared',
        role: 'participant',
        created_by: 'owner-1',
        created_at: now - 10_000,
        expires_at: null,
        revoked_at: null,
      },
    ];
    const frames4: GlobalTaskServerFrame[] = [];
    let onMsg4: ((raw: string) => void) | null = null;
    const ws4 = {
      readyState: WebSocket.OPEN,
      send: vi.fn((data: string) => { frames4.push(JSON.parse(data) as GlobalTaskServerFrame); }),
      on: vi.fn((ev: string, cb: (raw: string) => void) => {
        if (ev === 'message') onMsg4 = cb;
      }),
      once: vi.fn(),
      close: vi.fn(),
    } as unknown as WebSocket;
    await hub.handleConnection(ws4, 'member-shared', stagedDb);
    frames4.length = 0;

    // 4a) Start broadcastTaskUpsert(tsk_wait_a) -> stall dep projection -> revoke shr-r5-b -> REFRESH snapshot discovers narrowing FIRST!
    const waitTaskR5 = (await getGlobalTaskSummaryForServerTask(stagedDb, 'srv-full', 'tsk_wait_a'))!;
    holdDepProjection = true;
    const pendingUpsertR5 = hub.broadcastTaskUpsert(waitTaskR5);
    await vi.waitFor(() => expect(typeof releaseDepProjection).toBe('function'));

    memDb.sessionShares = memDb.sessionShares.filter((s) => s.id !== 'shr-r5-b');
    onMsg4!(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.REFRESH }));
    await vi.waitFor(() => expect(frames4.some((f) => f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT)).toBe(true));

    releaseDepProjection!();
    await pendingUpsertR5;

    const leakedAfterSnap = frames4.some(
      (f) => f.type === GLOBAL_TASK_MODE_MSG.UPSERT
        && f.task.taskId === 'tsk_wait_a'
        && ((f.task.scheduling?.dependsOn?.includes('tsk_dep_b') ?? false)
          || Boolean(f.task.scheduling?.dependencyTitles?.tsk_dep_b)),
    );
    expect(leakedAfterSnap).toBe(false);

    // 4b) Rejected active SET_FILTER snapshot reschedules reachably under updated ACL!
    memDb.sessionShares.push({
      id: 'shr-r5-b-2',
      server_id: 'srv-full',
      session_name: 'deck_projB_brain',
      target_user_id: 'member-shared',
      role: 'participant',
      created_by: 'owner-1',
      created_at: now - 10_000,
      expires_at: null,
      revoked_at: null,
    });
    await hub.notifyAccessChanged(stagedDb, { userId: 'member-shared', serverId: 'srv-full' });
    frames4.length = 0;

    holdSlowSnapshotSessions = true;
    onMsg4!(JSON.stringify({
      type: GLOBAL_TASK_MODE_MSG.SET_FILTER,
      mutedServerIds: [],
      mutedProjectKeys: ['srv-full\u0000deck_projA_brain'],
    }));
    await vi.waitFor(() => expect(typeof releaseSlowSnapshotSessions).toBe('function'));

    // Revoke Beta share & bump epoch WITHOUT calling pushSnapshot (pushSnapshotIfChanged=false):
    // stalled SET_FILTER snapshot sees invalidated epoch & reschedules itself!
    memDb.sessionShares = memDb.sessionShares.filter((s) => s.id !== 'shr-r5-b-2');
    await hub.refreshUserAuthorization('member-shared', false);
    releaseSlowSnapshotSessions!();

    await vi.waitFor(() => {
      const snaps = frames4.filter(
        (f): f is Extract<GlobalTaskServerFrame, { type: typeof GLOBAL_TASK_MODE_MSG.SNAPSHOT }> =>
          f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT && f.filterConfirmed === true,
      );
      return expect(snaps.length).toBeGreaterThanOrEqual(1);
    });
    const finalFilterSnaps = frames4.filter(
      (f): f is Extract<GlobalTaskServerFrame, { type: typeof GLOBAL_TASK_MODE_MSG.SNAPSHOT }> =>
        f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT,
    );
    expect(finalFilterSnaps).toHaveLength(1);
    expect(finalFilterSnaps[0]!.appliedFilter).toEqual({
      mutedServerIds: [],
      mutedProjectKeys: ['srv-full\u0000deck_projA_brain'],
    });
    expect(finalFilterSnaps[0]!.servers[0]?.allowedBrainSessions).toEqual(['deck_projA_brain']);
    expect(finalFilterSnaps[0]!.tasks).toEqual([]);

    await hub.stop();
  });

  it('preserves hasDirectShare on full org_oversight combined with participant or equal viewer session shares without elevating sibling projects (P0-1)', async () => {
    const now = Date.now();
    const memDb = new InMemorySharedGlobalTaskDb();
    memDb.servers.set('srv-mixed-part', {
      id: 'srv-mixed-part',
      user_id: 'owner-1',
      team_id: null,
      name: 'Mixed Part Server',
      token_hash: 'h1',
      last_heartbeat_at: now,
      status: 'online',
      daemon_version: '0.1.2',
      bound_with_key_id: null,
      created_at: now - 10_000,
    });
    memDb.servers.set('srv-mixed-view', {
      id: 'srv-mixed-view',
      user_id: 'owner-1',
      team_id: null,
      name: 'Mixed View Server',
      token_hash: 'h2',
      last_heartbeat_at: now,
      status: 'online',
      daemon_version: '0.1.2',
      bound_with_key_id: null,
      created_at: now - 10_000,
    });
    memDb.servers.set('srv-org-only', {
      id: 'srv-org-only',
      user_id: 'owner-1',
      team_id: null,
      name: 'Pure Org Server',
      token_hash: 'h3',
      last_heartbeat_at: now,
      status: 'online',
      daemon_version: '0.1.2',
      bound_with_key_id: null,
      created_at: now - 10_000,
    });
    memDb.sessions.push(
      {
        id: 'ses-mp-a',
        server_id: 'srv-mixed-part',
        name: 'deck_projA_brain',
        project_name: 'projA',
        role: 'brain',
        agent_type: 'claude-code',
        agent_version: null,
        project_dir: '/tmp/a',
        state: 'idle',
        label: 'Proj A',
        runtime_type: 'transport',
        provider_id: null,
        provider_session_id: null,
        description: null,
        created_at: now - 10_000,
      },
      {
        id: 'ses-mp-b',
        server_id: 'srv-mixed-part',
        name: 'deck_projB_brain',
        project_name: 'projB',
        role: 'brain',
        agent_type: 'claude-code',
        agent_version: null,
        project_dir: '/tmp/b',
        state: 'idle',
        label: 'Proj B',
        runtime_type: 'transport',
        provider_id: null,
        provider_session_id: null,
        description: null,
        created_at: now - 10_000,
      },
      {
        id: 'ses-mv-a',
        server_id: 'srv-mixed-view',
        name: 'deck_viewA_brain',
        project_name: 'viewA',
        role: 'brain',
        agent_type: 'claude-code',
        agent_version: null,
        project_dir: '/tmp/va',
        state: 'idle',
        label: 'View A',
        runtime_type: 'transport',
        provider_id: null,
        provider_session_id: null,
        description: null,
        created_at: now - 10_000,
      },
    );
    const db = memDb.asDatabase();
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-mixed-part',
      taskId: 'tsk_mp_shared',
      projectName: 'projA',
      brainSession: 'deck_projA_brain',
      title: 'Shared participant task',
      status: 'working',
      round: 1,
      updatedAt: now,
    });
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-mixed-part',
      taskId: 'tsk_mp_sibling',
      projectName: 'projB',
      brainSession: 'deck_projB_brain',
      title: 'Sibling oversight task',
      status: 'working',
      round: 1,
      updatedAt: now,
    });
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-mixed-view',
      taskId: 'tsk_mv_shared',
      projectName: 'viewA',
      brainSession: 'deck_viewA_brain',
      title: 'Shared viewer task',
      status: 'working',
      round: 1,
      updatedAt: now,
    });

    memDb.sessionShares.push(
      {
        id: 'sh-mp-part',
        server_id: 'srv-mixed-part',
        session_name: 'deck_projA_brain',
        target_user_id: 'member-proj-part',
        role: 'participant',
        created_by: 'owner-1',
        created_at: now - 5_000,
        expires_at: null,
        revoked_at: null,
      },
      {
        id: 'sh-mv-view',
        server_id: 'srv-mixed-view',
        session_name: 'deck_viewA_brain',
        target_user_id: 'member-proj-part',
        role: 'viewer',
        created_by: 'owner-1',
        created_at: now - 5_000,
        expires_at: null,
        revoked_at: null,
      },
    );

    const mockPlugin = {
      resolveGlobalTaskExtraAccess: vi.fn(async (_db: Database, userId: string) => {
        if (userId !== 'member-proj-part') return [];
        return [
          { serverId: 'srv-mixed-part', scope: 'full', groupId: 'grp-1', groupName: 'Dept A' },
          { serverId: 'srv-mixed-view', scope: 'full', groupId: 'grp-1', groupName: 'Dept A' },
          { serverId: 'srv-org-only', scope: 'full', groupId: 'grp-1', groupName: 'Dept A' },
        ];
      }),
    } as unknown as EnterpriseServerPlugin;
    __setLoadedEnterpriseServerPluginForTests(mockPlugin);

    const snap = await listGlobalTaskSnapshotForUser(db, 'member-proj-part');
    const byId = new Map(snap.servers.map((s) => [s.id, s]));

    // 1. Full org_oversight + participant session_share: keeps scope=full, accessScope=org_oversight, shareRole=viewer, per-session role, and sets hasDirectShare=true + provenance
    expect(byId.get('srv-mixed-part')).toMatchObject({
      id: 'srv-mixed-part',
      scope: 'full',
      accessScope: 'org_oversight',
      shareRole: 'viewer',
      hasDirectShare: true,
      hasOrgOversight: true,
      directSharedBrainSessions: ['deck_projA_brain'],
      sessionRoles: { deck_projA_brain: 'participant' },
    });
    expect(byId.get('srv-mixed-part')?.allowedBrainSessions).toBeUndefined();

    // 2. Full org_oversight + equal-level viewer session_share: preserves hasDirectShare=true and directSharedBrainSessions without changing scope/shareRole
    expect(byId.get('srv-mixed-view')).toMatchObject({
      id: 'srv-mixed-view',
      scope: 'full',
      accessScope: 'org_oversight',
      shareRole: 'viewer',
      hasDirectShare: true,
      hasOrgOversight: true,
      directSharedBrainSessions: ['deck_viewA_brain'],
    });
    expect(byId.get('srv-mixed-view')?.sessionRoles).toBeUndefined();

    // 3. Pure org_oversight: hasDirectShare remains absent, hasOrgOversight=true
    expect(byId.get('srv-org-only')).toMatchObject({
      id: 'srv-org-only',
      scope: 'full',
      accessScope: 'org_oversight',
      shareRole: 'viewer',
      hasOrgOversight: true,
    });
    expect(byId.get('srv-org-only')?.hasDirectShare).toBeUndefined();
    expect(byId.get('srv-org-only')?.directSharedBrainSessions).toBeUndefined();

    // Sibling project on srv-mixed-part MUST NOT be elevated to participant
    const tasksById = new Map(snap.tasks.map((t) => [t.taskId, t]));
    expect(tasksById.get('tsk_mp_shared')).toMatchObject({ accessScope: 'org_oversight', shareRole: 'participant' });
    expect(tasksById.get('tsk_mp_sibling')).toMatchObject({ accessScope: 'org_oversight', shareRole: 'viewer' });
    const brainsBySession = new Map(snap.brains.map((b) => [b.sessionName, b]));
    expect(brainsBySession.get('deck_projA_brain')).toMatchObject({ accessScope: 'org_oversight', shareRole: 'participant' });
    expect(brainsBySession.get('deck_projB_brain')).toMatchObject({ accessScope: 'org_oversight', shareRole: 'viewer' });
  });

  it('logs SQL column/function errors carrying "does not exist" (42703/42883) while keeping fail-closed zero grant in both catch blocks (P0-2)', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    const makeSqlErr = (code: string | undefined, message: string) => {
      const err = new Error(message) as Error & { code?: string };
      if (code !== undefined) err.code = code;
      return err;
    };

    try {
      // Case A: listActiveSharesForUser fails with PG 42703 undefined_column ("does not exist")
      const memDb = new InMemorySharedGlobalTaskDb();
      const baseDb = memDb.asDatabase();
      const failingSharesDb: Database = {
        ...baseDb,
        query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
          if (sql.includes('server_shares') && sql.includes('session_shares')) {
            throw makeSqlErr('42703', 'column "updated_at" does not exist');
          }
          return baseDb.query<T>(sql, params);
        },
      };

      const accessA = await resolveGlobalTaskAccessForUser(failingSharesDb, 'member-server-part');
      expect(accessA).toEqual([]);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[1]).toContain('Failed to list active shares');

      // Case B: listActiveSharesForUser fails with PG 42883 undefined_function ("does not exist")
      warnSpy.mockClear();
      const failingFuncDb: Database = {
        ...baseDb,
        query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
          if (sql.includes('server_shares') && sql.includes('session_shares')) {
            throw makeSqlErr('42883', 'function bad_helper(text) does not exist');
          }
          return baseDb.query<T>(sql, params);
        },
      };
      expect(await resolveGlobalTaskAccessForUser(failingFuncDb, 'member-server-part')).toEqual([]);
      expect(warnSpy).toHaveBeenCalledTimes(1);

      // Case C: plugin.resolveGlobalTaskExtraAccess fails with PG 42703 ("does not exist")
      warnSpy.mockClear();
      const mockPlugin = {
        resolveGlobalTaskExtraAccess: vi.fn(async () => {
          throw makeSqlErr('42703', 'column "dept_scope" does not exist');
        }),
      } as unknown as EnterpriseServerPlugin;
      __setLoadedEnterpriseServerPluginForTests(mockPlugin);
      const snapC = await listGlobalTaskSnapshotForUser(baseDb, 'outsider-1');
      expect(snapC.servers).toEqual([]);
      expect(snapC.tasks).toEqual([]);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[1]).toContain('Failed to resolve plugin extra access');

      // Case D: explicit PG 42P01 undefined_table degrades silently without spurious warning
      warnSpy.mockClear();
      const missingTableDb: Database = {
        ...baseDb,
        query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
          if (sql.includes('server_shares') && sql.includes('session_shares')) {
            throw makeSqlErr('42P01', 'relation "server_shares" does not exist');
          }
          return baseDb.query<T>(sql, params);
        },
      };
      __setLoadedEnterpriseServerPluginForTests({
        resolveGlobalTaskExtraAccess: vi.fn(async () => {
          throw makeSqlErr('42P01', 'relation "department_members" does not exist');
        }),
      } as unknown as EnterpriseServerPlugin);
      expect(await resolveGlobalTaskAccessForUser(missingTableDb, 'member-server-part')).toEqual([]);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('delivers BRAIN_STATE to owner, server_share, and granted session_share while blocking org_oversight, ungranted sibling sessions, and revoked shares', async () => {
    const now = Date.now();
    memDb.servers.set('srv-full', {
      id: 'srv-full',
      user_id: 'owner-1',
      team_id: null,
      name: 'Alpha Box',
      token_hash: 'h',
      last_heartbeat_at: now,
      status: 'online',
      daemon_version: '1.0.0',
      bound_with_key_id: null,
      created_at: 1,
      node_role: 'full',
      revoked_at: null,
    });
    memDb.sessions.push(
      {
        id: 'sess-a',
        server_id: 'srv-full',
        name: 'deck_projA_brain',
        project_name: 'projA',
        role: 'brain',
        agent_type: 'claude-code',
        agent_version: null,
        project_dir: '/a',
        state: 'running',
        label: 'Proj A',
        runtime_type: 'transport',
        provider_id: null,
        provider_session_id: null,
        description: null,
        created_at: 1,
      },
      {
        id: 'sess-b',
        server_id: 'srv-full',
        name: 'deck_projB_brain',
        project_name: 'projB',
        role: 'brain',
        agent_type: 'claude-code',
        agent_version: null,
        project_dir: '/b',
        state: 'running',
        label: 'Proj B',
        runtime_type: 'transport',
        provider_id: null,
        provider_session_id: null,
        description: null,
        created_at: 2,
      },
    );
    memDb.serverShares.push({
      id: 'shr-srv-part',
      server_id: 'srv-full',
      target_user_id: 'member-server-part',
      role: 'participant',
      created_by: 'owner-1',
      created_at: now - 1000,
      expires_at: null,
      revoked_at: null,
    });
    memDb.sessionShares.push(
      {
        id: 'shr-sess-a',
        server_id: 'srv-full',
        session_name: 'deck_projA_brain',
        target_user_id: 'member-proj-part',
        role: 'participant',
        created_by: 'owner-1',
        created_at: now - 1000,
        expires_at: null,
        revoked_at: null,
      },
      {
        id: 'shr-sess-revoked',
        server_id: 'srv-full',
        session_name: 'deck_projA_brain',
        target_user_id: 'member-proj-view',
        role: 'viewer',
        created_by: 'owner-1',
        created_at: now - 1000,
        expires_at: null,
        revoked_at: now - 10,
      },
    );
    // admin-1 gets org_oversight via enterprise plugin seam (NO direct server_share/session_share)
    __setLoadedEnterpriseServerPluginForTests({
      resolveGlobalTaskExtraAccess: vi.fn(async (input) => {
        if (input.userId !== 'admin-1') return [];
        return [{
          serverId: 'srv-full',
          accessScope: 'org_oversight' as const,
          shareRole: 'viewer' as const,
        }];
      }),
    } as unknown as EnterpriseServerPlugin);

    const hub = new GlobalTaskHub();
    const sentFrames = new Map<string, GlobalTaskServerFrame[]>();
    const makeClient = (userId: string) => {
      sentFrames.set(userId, []);
      return {
        readyState: WebSocket.OPEN,
        send: vi.fn((raw: string) => {
          sentFrames.get(userId)!.push(JSON.parse(raw) as GlobalTaskServerFrame);
        }),
        close: vi.fn(),
        on: vi.fn(),
      } as unknown as WebSocket;
    };

    try {
      await hub.handleConnection(makeClient('owner-1'), 'owner-1', db);
      await hub.handleConnection(makeClient('member-server-part'), 'member-server-part', db);
      await hub.handleConnection(makeClient('member-proj-part'), 'member-proj-part', db);
      await hub.handleConnection(makeClient('member-proj-view'), 'member-proj-view', db);
      await hub.handleConnection(makeClient('admin-1'), 'admin-1', db);
      await hub.handleConnection(makeClient('outsider-1'), 'outsider-1', db);

      for (const frames of sentFrames.values()) frames.length = 0;

      // 1) Shared session deck_projA_brain updates -> owner, server_share, and session_share receive it; org_oversight, revoked, outsider do NOT
      await hub.notifyBrainState(db, {
        serverId: 'srv-full',
        sessionName: 'deck_projA_brain',
        state: 'idle',
        ts: now,
      });

      expect(sentFrames.get('owner-1')).toHaveLength(1);
      expect(sentFrames.get('member-server-part')).toHaveLength(1);
      expect(sentFrames.get('member-proj-part')).toHaveLength(1);
      expect(sentFrames.get('member-proj-view')).toHaveLength(0);
      expect(sentFrames.get('admin-1')).toHaveLength(0);
      expect(sentFrames.get('outsider-1')).toHaveLength(0);

      for (const frames of sentFrames.values()) frames.length = 0;

      // 2) Unshared sibling session deck_projB_brain updates -> owner and server_share receive it; session_share (granted only projA), org_oversight, outsider do NOT
      await hub.notifyBrainState(db, {
        serverId: 'srv-full',
        sessionName: 'deck_projB_brain',
        state: 'idle',
        ts: now + 1,
      });

      expect(sentFrames.get('owner-1')).toHaveLength(1);
      expect(sentFrames.get('member-server-part')).toHaveLength(1);
      expect(sentFrames.get('member-proj-part')).toHaveLength(0);
      expect(sentFrames.get('admin-1')).toHaveLength(0);
      expect(sentFrames.get('outsider-1')).toHaveLength(0);
    } finally {
      __setLoadedEnterpriseServerPluginForTests(null);
      await hub.stop();
    }
  });

  it('sanitizes groupAncestors, tags owner servers without ownerLabel, resolves users fallback ownerLabel, and propagates metadata via hub', async () => {
    const now = Date.now();
    const servers = new Map([
      ['srv-own', { id: 'srv-own', name: 'Own Host', user_id: 'viewer-1', status: 'online', node_role: NODE_ROLE.FULL, revoked_at: null }],
      ['srv-other', { id: 'srv-other', name: 'Other Host', user_id: 'owner-2', status: 'online', node_role: NODE_ROLE.FULL, revoked_at: null }],
      ['srv-plugin-owner', { id: 'srv-plugin-owner', name: 'Plugin Host', user_id: 'owner-3', status: 'online', node_role: NODE_ROLE.FULL, revoked_at: null }],
    ]);
    const users = new Map([
      ['viewer-1', { id: 'viewer-1', status: 'active', display_name: 'Viewer Self', username: 'viewer1' }],
      ['owner-2', { id: 'owner-2', status: 'active', display_name: 'Alice Chen', username: 'alice' }],
      ['owner-3', { id: 'owner-3', status: 'active', display_name: 'Bob DB', username: 'bob' }],
    ]);
    const db = {
      query: async <T = unknown>(sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM servers WHERE user_id = $1')) {
          return [...servers.values()].filter((s) => s.user_id === String(params[0])) as T[];
        }
        if (sql.includes('FROM servers WHERE id = ANY($1::text[])')) {
          const ids = Array.isArray(params[0]) ? params[0].map(String) : [];
          return ids.map((id) => servers.get(id)).filter(Boolean) as T[];
        }
        if (sql.includes('FROM users') && sql.includes('ANY($1::text[])')) {
          const ids = Array.isArray(params[0]) ? params[0].map(String) : [];
          return ids.map((id) => users.get(id)).filter(Boolean) as T[];
        }
        return [] as T[];
      },
      queryOne: async <T = unknown>(sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM users WHERE id = $1')) {
          return (users.get(String(params[0])) ?? null) as T | null;
        }
        return null as T | null;
      },
      execute: async () => ({ changes: 0 }),
    } as unknown as Database;

    const manyAncestors = [
      { id: ' root ', name: ' Company ' },
      { id: 'root', name: 'Dup Root' },
      { id: 'grp-pay', name: 'Self Skip' },
      ...Array.from({ length: 20 }, (_, i) => ({ id: `lvl-${i}`, name: i === 0 ? '  ' : `Level ${i}` })),
    ];

    __setLoadedEnterpriseServerPluginForTests({
      id: 'test-meta',
      resolveGlobalTaskExtraAccess: async () => [
        {
          serverId: 'srv-own',
          scope: 'full',
          groupId: 'grp-own',
          groupName: 'Personal',
          ownerLabel: 'Should Not Appear',
        },
        {
          serverId: 'srv-other',
          scope: 'full',
          groupId: 'grp-pay',
          groupName: 'Payments',
          groupAncestors: manyAncestors,
        },
        {
          serverId: 'srv-plugin-owner',
          scope: 'full',
          groupId: 'grp-ops',
          groupName: 'Ops',
          ownerLabel: 'Plugin Owner',
        },
      ],
    } as never);

    try {
      const snap = await listGlobalTaskSnapshotForUser(db, 'viewer-1');
      const byId = new Map(snap.servers.map((s) => [s.id, s]));

      expect(byId.get('srv-own')?.groupId).toBe('grp-own');
      expect(byId.get('srv-own')?.groupName).toBe('Personal');
      expect(byId.get('srv-own')?.ownerLabel).toBeUndefined();

      const other = byId.get('srv-other')!;
      expect(other.ownerLabel).toBe('Alice Chen');
      expect(other.groupAncestors).toHaveLength(16);
      expect(other.groupAncestors?.[0]).toEqual({ id: 'root', name: 'Company' });
      expect(other.groupAncestors?.[1]).toEqual({ id: 'lvl-0', name: 'lvl-0' });
      expect(other.groupAncestors?.some((a) => a.id === 'grp-pay')).toBe(false);

      expect(byId.get('srv-plugin-owner')?.ownerLabel).toBe('Plugin Owner');

      const hub = new GlobalTaskHub();
      const sent: Array<Record<string, unknown>> = [];
      const ws = {
        readyState: 1,
        bufferedAmount: 0,
        send: (raw: string) => { sent.push(JSON.parse(raw)); },
        close: vi.fn(),
        on: vi.fn(),
      } as unknown as WebSocket;
      try {
        await hub.handleConnection(ws, 'viewer-1', db);
        sent.length = 0;
        await hub.notifyTaskUpdated(db, 'srv-other', 'tsk_meta_1', {
          serverId: 'srv-other',
          serverName: 'Other Host',
          serverOnline: true,
          projectName: 'pay',
          brainSession: 'deck_pay_brain',
          brainLabel: 'Pay',
          taskId: 'tsk_meta_1',
          title: 'Meta propagation',
          status: 'working',
          flags: [],
          round: 0,
          checklist: { total: 0, implemented: 0, audited: 0 },
          createdAt: now,
          updatedAt: now,
          isTerminal: false,
          needsAttention: false,
        });
        expect(sent).toHaveLength(1);
        expect((sent[0] as { task?: { ownerLabel?: string; groupAncestors?: Array<{ id: string }> } }).task?.ownerLabel).toBe('Alice Chen');
        expect((sent[0] as { task?: { groupAncestors?: Array<{ id: string }> } }).task?.groupAncestors).toHaveLength(16);
      } finally {
        await hub.stop();
      }
    } finally {
      __setLoadedEnterpriseServerPluginForTests(null);
    }
  });

  it('enforces per-session direct-share provenance on BRAIN_STATE and ASK_ANSWER_RESOLVED for mixed, scoped-oversight, and equal-role viewer shares', async () => {
    const now = Date.now();
    memDb.servers.set('srv-live-mix', {
      id: 'srv-live-mix',
      user_id: 'owner-1',
      team_id: null,
      name: 'Live Mix Box',
      token_hash: 'h',
      last_heartbeat_at: now,
      status: 'online',
      daemon_version: '1.0.0',
      bound_with_key_id: null,
      created_at: 1,
      node_role: 'full',
      revoked_at: null,
    });
    memDb.sessions.push(
      {
        id: 'lm-a',
        server_id: 'srv-live-mix',
        name: 'deck_projA_brain',
        project_name: 'projA',
        role: 'brain',
        agent_type: 'claude-code',
        agent_version: null,
        project_dir: '/a',
        state: 'running',
        label: 'Proj A',
        runtime_type: 'transport',
        provider_id: null,
        provider_session_id: null,
        description: null,
        created_at: 1,
      },
      {
        id: 'lm-b',
        server_id: 'srv-live-mix',
        name: 'deck_projB_brain',
        project_name: 'projB',
        role: 'brain',
        agent_type: 'claude-code',
        agent_version: null,
        project_dir: '/b',
        state: 'running',
        label: 'Proj B',
        runtime_type: 'transport',
        provider_id: null,
        provider_session_id: null,
        description: null,
        created_at: 2,
      },
    );
    memDb.users.set('srv-share-user', { id: 'srv-share-user', username: 'srvshare', status: 'active', sessions_valid_after: 0 });
    memDb.users.set('ovs-scoped-only', { id: 'ovs-scoped-only', username: 'ovsscoped', status: 'active', sessions_valid_after: 0 });
    memDb.users.set('mixed-scoped', { id: 'mixed-scoped', username: 'mixscoped', status: 'active', sessions_valid_after: 0 });
    memDb.users.set('mixed-full-view', { id: 'mixed-full-view', username: 'mixfullview', status: 'active', sessions_valid_after: 0 });

    memDb.serverShares.push({
      id: 'lm-shr-srv',
      server_id: 'srv-live-mix',
      target_user_id: 'srv-share-user',
      role: 'viewer',
      created_by: 'owner-1',
      created_at: now - 1000,
      expires_at: null,
      revoked_at: null,
    });
    memDb.sessionShares.push(
      {
        id: 'lm-shr-mix-a',
        server_id: 'srv-live-mix',
        session_name: 'deck_projA_brain',
        target_user_id: 'mixed-scoped',
        role: 'participant',
        created_by: 'owner-1',
        created_at: now - 1000,
        expires_at: null,
        revoked_at: null,
      },
      {
        id: 'lm-shr-fv-a',
        server_id: 'srv-live-mix',
        session_name: 'deck_projA_brain',
        target_user_id: 'mixed-full-view',
        role: 'viewer',
        created_by: 'owner-1',
        created_at: now - 1000,
        expires_at: null,
        revoked_at: null,
      },
    );

    __setLoadedEnterpriseServerPluginForTests({
      id: 'test-live-provenance',
      resolveGlobalTaskExtraAccess: async (_db, userId) => {
        if (userId === 'ovs-scoped-only' || userId === 'mixed-scoped') {
          return [{ serverId: 'srv-live-mix', scope: 'sessions', allowedBrainSessions: ['deck_projB_brain'] }];
        }
        if (userId === 'mixed-full-view') {
          return [{ serverId: 'srv-live-mix', scope: 'full' }];
        }
        return [];
      },
    } as never);

    const hub = new GlobalTaskHub();
    const sentFrames = new Map<string, Array<Record<string, unknown>>>();
    const makeClient = (userId: string) => {
      const frames: Array<Record<string, unknown>> = [];
      sentFrames.set(userId, frames);
      return {
        readyState: 1,
        bufferedAmount: 0,
        send: (raw: string) => { frames.push(JSON.parse(raw)); },
        close: vi.fn(),
        on: vi.fn(),
      } as unknown as WebSocket;
    };

    const userIds = ['owner-1', 'srv-share-user', 'ovs-scoped-only', 'mixed-scoped', 'mixed-full-view'];
    try {
      for (const uid of userIds) {
        await hub.handleConnection(makeClient(uid), uid, db);
      }

      const reset = () => { for (const f of sentFrames.values()) f.length = 0; };
      const countFor = (uid: string, type: string) => (sentFrames.get(uid) ?? []).filter((f) => f.type === type).length;

      // 1) Session A (direct share for mixed-scoped AND equal-level viewer direct share for mixed-full-view)
      reset();
      await hub.notifyBrainState(db, { serverId: 'srv-live-mix', sessionName: 'deck_projA_brain', state: 'idle', ts: now });
      await hub.notifyAskAnswerResolved(db, {
        serverId: 'srv-live-mix',
        item: { sessionName: 'deck_projA_brain', toolUseId: 'tu-a', eventId: 'ev-a', disposition: 'answered', resolvedAt: now },
      });

      expect(countFor('owner-1', GLOBAL_TASK_MODE_MSG.BRAIN_STATE)).toBe(1);
      expect(countFor('srv-share-user', GLOBAL_TASK_MODE_MSG.BRAIN_STATE)).toBe(1);
      expect(countFor('ovs-scoped-only', GLOBAL_TASK_MODE_MSG.BRAIN_STATE)).toBe(0);
      expect(countFor('mixed-scoped', GLOBAL_TASK_MODE_MSG.BRAIN_STATE)).toBe(1);
      expect(countFor('mixed-full-view', GLOBAL_TASK_MODE_MSG.BRAIN_STATE)).toBe(1);

      expect(countFor('owner-1', GLOBAL_TASK_MODE_MSG.ASK_ANSWER_RESOLVED)).toBe(1);
      expect(countFor('srv-share-user', GLOBAL_TASK_MODE_MSG.ASK_ANSWER_RESOLVED)).toBe(1);
      expect(countFor('ovs-scoped-only', GLOBAL_TASK_MODE_MSG.ASK_ANSWER_RESOLVED)).toBe(0);
      expect(countFor('mixed-scoped', GLOBAL_TASK_MODE_MSG.ASK_ANSWER_RESOLVED)).toBe(1);
      expect(countFor('mixed-full-view', GLOBAL_TASK_MODE_MSG.ASK_ANSWER_RESOLVED)).toBe(1);

      // 2) Session B (oversight-only for ovs-scoped-only, mixed-scoped, and mixed-full-view)
      reset();
      await hub.notifyBrainState(db, { serverId: 'srv-live-mix', sessionName: 'deck_projB_brain', state: 'idle', ts: now + 1 });
      await hub.notifyAskAnswerResolved(db, {
        serverId: 'srv-live-mix',
        item: { sessionName: 'deck_projB_brain', toolUseId: 'tu-b', eventId: 'ev-b', disposition: 'answered', resolvedAt: now + 1 },
      });

      expect(countFor('owner-1', GLOBAL_TASK_MODE_MSG.BRAIN_STATE)).toBe(1);
      expect(countFor('srv-share-user', GLOBAL_TASK_MODE_MSG.BRAIN_STATE)).toBe(1);
      expect(countFor('ovs-scoped-only', GLOBAL_TASK_MODE_MSG.BRAIN_STATE)).toBe(0);
      expect(countFor('mixed-scoped', GLOBAL_TASK_MODE_MSG.BRAIN_STATE)).toBe(0);
      expect(countFor('mixed-full-view', GLOBAL_TASK_MODE_MSG.BRAIN_STATE)).toBe(0);

      expect(countFor('owner-1', GLOBAL_TASK_MODE_MSG.ASK_ANSWER_RESOLVED)).toBe(1);
      expect(countFor('srv-share-user', GLOBAL_TASK_MODE_MSG.ASK_ANSWER_RESOLVED)).toBe(1);
      expect(countFor('ovs-scoped-only', GLOBAL_TASK_MODE_MSG.ASK_ANSWER_RESOLVED)).toBe(0);
      expect(countFor('mixed-scoped', GLOBAL_TASK_MODE_MSG.ASK_ANSWER_RESOLVED)).toBe(0);
      expect(countFor('mixed-full-view', GLOBAL_TASK_MODE_MSG.ASK_ANSWER_RESOLVED)).toBe(0);
    } finally {
      __setLoadedEnterpriseServerPluginForTests(null);
      await hub.stop();
    }
  });
});
