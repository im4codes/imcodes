import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  GLOBAL_TASK_FLEET_SNAPSHOT_MSG,
  GLOBAL_TASK_MODE_MSG,
  GLOBAL_TASK_NOTIFY_CHANNEL,
  GLOBAL_TASK_PG_NOTIFY_MAX_BYTES,
  GLOBAL_TASK_SNAPSHOT_PATH,
  GLOBAL_TASK_TERMINAL_WINDOW_MS,
  GLOBAL_TASK_TICKET_PATH,
  GLOBAL_TASK_WS_PATH,
  type GlobalTaskServerFrame,
} from '../../shared/global-task-mode.js';
import { COOKIE_CSRF, COOKIE_SESSION, HEADER_CSRF } from '../../shared/cookie-names.js';
import { ASK_ANSWER_RESOLVED_MSG, matchesAskQuestionIdentity } from '../../shared/ask-answer.js';
import { ACCOUNT_SESSION_JWT_TYPE } from '../../shared/auth-token-types.js';
import { TIMELINE_MESSAGES } from '../../shared/timeline-protocol.js';
import type { Database } from '../src/db/client.js';
import {
  getGlobalTaskSummaryForServerTask,
  listGlobalTaskSnapshotForUser,
  upsertGlobalTaskSummariesBatch,
  upsertGlobalTaskSummary,
} from '../src/db/global-task-summaries.js';
import { updateSessionState, updateSessionStatesBatch } from '../src/db/queries.js';
import type { Env } from '../src/env.js';
import { buildApp, setupWebSocketUpgrade } from '../src/index.js';
import { signJwt } from '../src/security/crypto.js';
import { globalTaskHub, GlobalTaskHub } from '../src/services/global-task-hub.js';
import { closeConnectionsOfInactiveUsers } from '../src/ws/account-watch.js';
import { WsBridge } from '../src/ws/bridge.js';
import { applyMachineGroupInvalidation } from '../src/ws/machine-group-revalidation.js';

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
  checklist_items_json?: string | null;
  rework_count?: number;
  audit_history_json?: string | null;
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

class InMemoryGlobalTaskDb {
  users = new Map<string, { id: string; status: string; sessions_valid_after: number }>([
    ['user-a', { id: 'user-a', status: 'active', sessions_valid_after: 0 }],
    ['user-b', { id: 'user-b', status: 'active', sessions_valid_after: 0 }],
    ['user-c', { id: 'user-c', status: 'active', sessions_valid_after: 0 }],
  ]);
  servers = new Map<string, MemServerRow>();
  machineGroups: Array<{ server_id: string; team_id: string }> = [];
  teamMembers: Array<{ team_id: string; user_id: string; role: string }> = [];
  sessions: MemSessionRow[] = [];
  summaries = new Map<string, MemSummaryRow>();
  pgNotifies: Array<{ channel: string; payload: string }> = [];
  throwOnPgNotify = false;

  private summaryKey(serverId: string, taskId: string): string {
    return `${serverId}\u0000${taskId}`;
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

        if (norm.includes('from servers s join machine_groups mg') && norm.includes('join team_members tm')) {
          const userId = String(params[0]);
          const excludeOwner = String(params[1]);
          const teamIds = new Set(this.teamMembers.filter((tm) => tm.user_id === userId).map((tm) => tm.team_id));
          const serverIds = new Set(this.machineGroups.filter((mg) => teamIds.has(mg.team_id)).map((mg) => mg.server_id));
          return [...this.servers.values()]
            .filter((s) => serverIds.has(s.id) && s.user_id !== excludeOwner)
            .sort((a, b) => b.created_at - a.created_at) as unknown as T[];
        }

        if (norm.includes('from sessions where server_id in')) {
          const serverIds = new Set(params.map(String));
          return this.sessions
            .filter((s) => serverIds.has(s.server_id))
            .sort((a, b) => a.created_at - b.created_at) as unknown as T[];
        }

        if (norm.startsWith('select u.id from users u where u.id = any')) {
          const ids = Array.isArray(params[0]) ? params[0].map(String) : [];
          return ids
            .map((id) => this.users.get(id))
            .filter((u): u is NonNullable<typeof u> => Boolean(u && u.status === 'active'))
            .map((u) => ({ id: u.id })) as unknown as T[];
        }

        if (norm.includes('from global_task_pair_summaries') && norm.includes('is_terminal = false')) {
          const serverIds = new Set(params.map(String));
          return [...this.summaries.values()]
            .filter((r) => serverIds.has(r.server_id) && !r.is_terminal)
            .sort((a, b) => b.updated_at - a.updated_at) as unknown as T[];
        }

        if (norm.includes('select server_id, task_id, status from global_task_pair_summaries')) {
          const inMatches = [...norm.matchAll(/in \(([^)]+)\)/g)];
          const srvArgCount = inMatches[0]?.[1]?.split(',').length ?? 0;
          const serverIds = new Set(params.slice(0, srvArgCount).map(String));
          const taskIds = new Set(params.slice(srvArgCount).map(String));
          return [...this.summaries.values()]
            .filter((r) => serverIds.has(r.server_id) && taskIds.has(r.task_id))
            .map((r) => ({ server_id: r.server_id, task_id: r.task_id, status: r.status })) as unknown as T[];
        }

        if (norm.includes('from global_task_pair_summaries') && norm.includes("status = 'done'")) {
          const cutoff = Number(params.at(-1) ?? 0);
          const serverIds = new Set(params.slice(0, -1).map(String));
          return [...this.summaries.values()]
            .filter((r) => serverIds.has(r.server_id) && r.status === 'done' && r.updated_at >= cutoff) as unknown as T[];
        }

        if (norm.includes('from global_task_pair_summaries') && norm.includes('is_terminal = true')) {
          const limit = Number(params.at(-1) ?? 50);
          const hasCutoff = norm.includes('updated_at >=');
          const cutoff = hasCutoff ? Number(params.at(-2) ?? 0) : 0;
          const serverIds = new Set(params.slice(0, hasCutoff ? -2 : -1).map(String));
          return [...this.summaries.values()]
            .filter((r) => serverIds.has(r.server_id) && r.is_terminal && (!hasCutoff || r.updated_at >= cutoff))
            .sort((a, b) => b.updated_at - a.updated_at)
            .slice(0, limit) as unknown as T[];
        }

        if (norm.startsWith('update sessions set state = $1')) {
          const [nextState, _now, serverId, name] = params;
          const changed: Array<{ name: string }> = [];
          for (const s of this.sessions) {
            if (s.server_id === String(serverId) && s.name === String(name) && s.state !== String(nextState)) {
              s.state = String(nextState);
              changed.push({ name: s.name });
            }
          }
          return changed as unknown as T[];
        }

        if (norm.startsWith('update sessions as t set state = v.state')) {
          const serverId = String(params[0]);
          const changed: Array<{ name: string }> = [];
          for (let i = 2; i < params.length; i += 2) {
            const name = String(params[i]);
            const nextState = String(params[i + 1]);
            for (const s of this.sessions) {
              if (s.server_id === serverId && s.name === name && s.state !== nextState) {
                s.state = nextState;
                changed.push({ name: s.name });
              }
            }
          }
          return changed as unknown as T[];
        }

        return [] as T[];
      },

      queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
        const norm = sql.toLowerCase().replace(/\s+/g, ' ').trim();

        if (norm.includes('from users where id = $1')) {
          return (this.users.get(String(params[0])) ?? null) as unknown as T | null;
        }

        if (norm.startsWith('select * from global_task_pair_summaries where server_id = $1 and task_id = $2')) {
          return (this.summaries.get(this.summaryKey(String(params[0]), String(params[1]))) ?? null) as unknown as T | null;
        }

        if (norm.startsWith('select id, name, status, node_role, revoked_at from servers where id = $1')) {
          return (this.servers.get(String(params[0])) ?? null) as unknown as T | null;
        }

        if (norm.startsWith('select * from servers where id = $1')) {
          return (this.servers.get(String(params[0])) ?? null) as unknown as T | null;
        }

        if (norm.startsWith('select label, project_name from sessions where server_id = $1 and name = $2')
          || norm.startsWith('select label from sessions where server_id = $1 and name = $2')) {
          const found = this.sessions.find((s) => s.server_id === String(params[0]) && s.name === String(params[1]));
          return (found ? { label: found.label, project_name: found.project_name } : null) as unknown as T | null;
        }

        return null;
      },

      execute: async (sql: string, params: unknown[] = []) => {
        const norm = sql.toLowerCase().replace(/\s+/g, ' ').trim();

        if (norm.startsWith('select pg_notify($1, $2)')) {
          if (this.throwOnPgNotify) throw new Error('pg_notify unavailable in sqlite/mock');
          this.pgNotifies.push({ channel: String(params[0]), payload: String(params[1]) });
          return { changes: 1 };
        }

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
            hasChecklistParam,
            checklistItemsParam,
            reworkCountParam,
            auditHistoryParam,
          ] = params;

          const key = this.summaryKey(String(serverId), String(taskId));
          const existing = this.summaries.get(key);
          const sName = String(projectName ?? '');
          const sBrain = String(brainSession ?? '');
          const sBrainLabel = String(brainLabel ?? '');
          const sTitle = String(title ?? '');
          const sFlags = String(flagsJson ?? '');
          const nRound = Number(round ?? 0);
          const nTotal = Number(checklistTotal ?? 0);
          const nImpl = Number(checklistImplemented ?? 0);
          const nAudit = Number(checklistAudited ?? 0);
          const sExecLabel = String(executorLabel ?? '') || null;
          const sAuditLabel = String(auditorLabel ?? '') || null;
          const sAuditor = String(auditor ?? '') || null;
          const sExecModel = String(executorModel ?? '') || null;
          const sAuditModel = (sAuditor === 'none' || sAuditor === '__none__') ? null : (String(auditorModel ?? '') || null);
          const rawLiveParam = String(liveSummary ?? '');
          const sLive = (rawLiveParam === '' || rawLiveParam === '__NULL__') ? null : rawLiveParam;
          const rawLastAuditParam = String(lastAuditParam ?? '');
          const sLastAudit = (rawLastAuditParam === '' || rawLastAuditParam === '__NULL__') ? null : rawLastAuditParam;
          const rawSchedulingParam = String(schedulingParam ?? '');
          const sScheduling = (rawSchedulingParam === '' || rawSchedulingParam === '__NULL__') ? null : rawSchedulingParam;
          const rawChecklistItemsParam = String(checklistItemsParam ?? '');
          const sChecklistItems = (rawChecklistItemsParam === '' || rawChecklistItemsParam === '__NULL__') ? null : rawChecklistItemsParam;
          const nReworkCount = typeof reworkCountParam === 'number' && reworkCountParam >= 0 ? Math.floor(reworkCountParam) : 0;
          const rawAuditHistoryParam = String(auditHistoryParam ?? '');
          const sAuditHistory = (rawAuditHistoryParam === '' || rawAuditHistoryParam === '__NULL__') ? null : rawAuditHistoryParam;
          const bTerminal = Boolean(isTerminal);
          const bAttention = Boolean(needsAttention);
          const nCreated = Number(createdAt ?? 0);
          const nUpdated = Number(updatedAt ?? 0);
          const nStarted = typeof startedAt === 'number' && Number.isFinite(startedAt) && startedAt > 0 ? startedAt : null;
          const nEnded = typeof endedAt === 'number' && Number.isFinite(endedAt) && endedAt > 0 ? endedAt : null;

          if (!existing) {
            this.summaries.set(key, {
              server_id: String(serverId),
              task_id: String(taskId),
              project_name: sName,
              brain_session: sBrain,
              brain_label: sBrainLabel,
              title: sTitle,
              status: String(status),
              flags_json: sFlags === '' ? '[]' : sFlags,
              round: nRound,
              checklist_total: nTotal,
              checklist_implemented: nImpl,
              checklist_audited: nAudit,
              checklist_items_json: sChecklistItems,
              rework_count: nReworkCount,
              audit_history_json: sAuditHistory,
              executor_label: sExecLabel,
              auditor_label: sAuditLabel,
              executor_model: sExecModel,
              auditor_model: sAuditModel,
              auditor: sAuditor,
              live_summary: sLive,
              last_audit_json: sLastAudit,
              scheduling_json: sScheduling,
              is_terminal: bTerminal,
              needs_attention: bAttention,
              started_at: nStarted,
              ended_at: nEnded,
              created_at: nCreated,
              updated_at: nUpdated,
            });
          } else {
            const isNewerOrEqual = nUpdated >= existing.updated_at;
            const isChecklistAuthoritative = hasChecklistParam !== undefined
              ? Number(hasChecklistParam) === 1
              : nTotal > 0;
            this.summaries.set(key, {
              server_id: String(serverId),
              task_id: String(taskId),
              project_name: sName !== '' ? sName : existing.project_name,
              brain_session: sBrain !== '' ? sBrain : existing.brain_session,
              brain_label: sBrainLabel !== '' ? sBrainLabel : existing.brain_label,
              title: sTitle !== '' ? sTitle : existing.title,
              status: isNewerOrEqual ? String(status) : existing.status,
              flags_json: isNewerOrEqual && sFlags !== '' ? sFlags : existing.flags_json,
              round: isNewerOrEqual && (nRound > 0 || existing.round === 0) ? nRound : existing.round,
              checklist_total: isNewerOrEqual && isChecklistAuthoritative ? nTotal : existing.checklist_total,
              checklist_implemented: isNewerOrEqual && isChecklistAuthoritative ? nImpl : existing.checklist_implemented,
              checklist_audited: isNewerOrEqual && isChecklistAuthoritative ? nAudit : existing.checklist_audited,
              checklist_items_json: !isNewerOrEqual
                ? (existing.checklist_items_json ?? null)
                : (rawChecklistItemsParam === '__NULL__'
                  ? null
                  : (rawChecklistItemsParam !== '' ? rawChecklistItemsParam : (existing.checklist_items_json ?? null))),
              rework_count: isNewerOrEqual && typeof reworkCountParam === 'number' && reworkCountParam >= 0
                ? Math.floor(reworkCountParam)
                : (existing.rework_count ?? 0),
              audit_history_json: !isNewerOrEqual
                ? (existing.audit_history_json ?? null)
                : (rawAuditHistoryParam === '__NULL__'
                  ? null
                  : (rawAuditHistoryParam !== '' ? rawAuditHistoryParam : (existing.audit_history_json ?? null))),
              executor_label: sExecLabel ?? existing.executor_label,
              auditor_label: sAuditLabel ?? existing.auditor_label,
              executor_model: sExecModel ?? existing.executor_model ?? null,
              auditor_model: (sAuditor === 'none' || sAuditor === '__none__') ? null : (sAuditModel ?? existing.auditor_model ?? null),
              auditor: sAuditor ?? existing.auditor,
              live_summary: !isNewerOrEqual
                ? existing.live_summary
                : (rawLiveParam === '__NULL__'
                  ? null
                  : (rawLiveParam !== '' ? rawLiveParam : existing.live_summary)),
              last_audit_json: !isNewerOrEqual
                ? (existing.last_audit_json ?? null)
                : (rawLastAuditParam === '__NULL__'
                  ? null
                  : (rawLastAuditParam !== '' ? rawLastAuditParam : (existing.last_audit_json ?? null))),
              scheduling_json: !isNewerOrEqual
                ? (existing.scheduling_json ?? null)
                : (bTerminal
                  ? null
                  : (rawSchedulingParam === '__NULL__'
                    ? null
                    : (rawSchedulingParam !== '' ? rawSchedulingParam : (existing.scheduling_json ?? null)))),
              is_terminal: isNewerOrEqual ? bTerminal : existing.is_terminal,
              needs_attention: !isNewerOrEqual
                ? existing.needs_attention
                : (sFlags !== ''
                  ? bAttention
                  : (bTerminal ? false : (bAttention ? true : existing.needs_attention))),
              started_at: existing.started_at ?? nStarted,
              ended_at: !isNewerOrEqual
                ? (existing.ended_at ?? null)
                : (bTerminal ? (nEnded ?? existing.ended_at ?? null) : null),
              created_at: existing.created_at > 0 && nCreated > 0
                ? Math.min(existing.created_at, nCreated)
                : (nCreated > 0 ? nCreated : existing.created_at),
              updated_at: Math.max(existing.updated_at, nUpdated),
            });
          }
          return { changes: 1 };
        }

        if (norm.startsWith('update servers set status = $1')) {
          const srv = this.servers.get(String(params[params.length - 1]));
          if (srv) srv.status = String(params[0]);
          return { changes: srv ? 1 : 0 };
        }

        return { changes: 0 };
      },

      exec: async () => {},
      transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db),
      close: async () => {},
    };
    return db;
  }
}

async function nextWsMessage(ws: WebSocket, predicate?: (frame: any) => boolean): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error('Timed out waiting for WS message'));
    }, 3000);
    const onMsg = (raw: any) => {
      const parsed = JSON.parse(String(raw));
      if (!predicate || predicate(parsed)) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(parsed);
      }
    };
    ws.on('message', onMsg);
  });
}

describe('global-task-mode server engine', () => {
  let memDb: InMemoryGlobalTaskDb;
  let db: Database;

  beforeEach(() => {
    memDb = new InMemoryGlobalTaskDb();
    db = memDb.asDatabase();
    memDb.servers.set('srv-a', {
      id: 'srv-a',
      user_id: 'user-a',
      team_id: null,
      name: 'Alpha Box',
      token_hash: 'hash-a',
      last_heartbeat_at: Date.now(),
      status: 'online',
      daemon_version: '1.0.0',
      bound_with_key_id: null,
      created_at: 200,
      node_role: 'full',
      revoked_at: null,
    });
    memDb.servers.set('srv-b', {
      id: 'srv-b',
      user_id: 'user-b',
      team_id: null,
      name: 'Beta Box',
      token_hash: 'hash-b',
      last_heartbeat_at: Date.now(),
      status: 'online',
      daemon_version: '1.0.0',
      bound_with_key_id: null,
      created_at: 100,
      node_role: 'full',
      revoked_at: null,
    });
    memDb.servers.set('srv-controlled', {
      id: 'srv-controlled',
      user_id: 'user-a',
      team_id: null,
      name: 'Controlled Node',
      token_hash: 'hash-c',
      last_heartbeat_at: Date.now(),
      status: 'online',
      daemon_version: '1.0.0',
      bound_with_key_id: null,
      created_at: 50,
      node_role: 'controlled',
      revoked_at: null,
    });
    memDb.sessions.push(
      {
        id: 's1',
        server_id: 'srv-a',
        name: 'deck_proj_brain',
        project_name: 'imcodes',
        role: 'brain',
        agent_type: 'claude-code',
        agent_version: null,
        project_dir: '/repo',
        state: 'idle',
        label: 'Alpha Brain',
        runtime_type: 'transport',
        provider_id: null,
        provider_session_id: null,
        description: null,
        created_at: 10,
      },
      {
        id: 's2',
        server_id: 'srv-a',
        name: 'deck_sub_worker1',
        project_name: 'imcodes',
        role: 'sub',
        agent_type: 'codex',
        agent_version: null,
        project_dir: '/repo',
        state: 'running',
        label: 'Worker 1',
        runtime_type: 'transport',
        provider_id: null,
        provider_session_id: null,
        description: null,
        created_at: 20,
      },
      {
        id: 's2b',
        server_id: 'srv-a',
        name: 'deck_cdn-m_w131',
        project_name: 'cdn-m',
        role: 'w131',
        agent_type: 'codex',
        agent_version: null,
        project_dir: '/repo',
        state: 'running',
        label: 'Worker 131',
        runtime_type: 'process',
        provider_id: null,
        provider_session_id: null,
        description: null,
        created_at: 25,
      },
      {
        id: 's3',
        server_id: 'srv-b',
        name: 'deck_other_brain',
        project_name: 'secret',
        role: 'brain',
        agent_type: 'claude-code',
        agent_version: null,
        project_dir: '/secret',
        state: 'idle',
        label: 'Beta Brain',
        runtime_type: 'transport',
        provider_id: null,
        provider_session_id: null,
        description: null,
        created_at: 30,
      },
    );
  });

  afterEach(async () => {
    await globalTaskHub.stop();
  });

  it('preserves existing title, flags, and checklist counts across partial upserts and isolates same taskId by serverId', async () => {
    const initial = await upsertGlobalTaskSummary(db, {
      serverId: 'srv-a',
      taskId: 'tsk_same',
      projectName: 'imcodes',
      brainSession: 'deck_proj_brain',
      title: 'Keep existing title',
      status: 'working',
      flags: ['blocked'],
      round: 2,
      checklist: { total: 5, implemented: 3, audited: 1 },
      createdAt: 1000,
      updatedAt: 2000,
    });
    expect(initial?.title).toBe('Keep existing title');
    expect(initial?.checklist).toEqual({ total: 5, implemented: 3, audited: 1 });
    expect(initial?.needsAttention).toBe(true);

    // Partial event missing title, flags, and checklist
    const partial = await upsertGlobalTaskSummary(db, {
      serverId: 'srv-a',
      taskId: 'tsk_same',
      status: 'in_audit',
      updatedAt: 3000,
    });
    expect(partial?.title).toBe('Keep existing title');
    expect(partial?.checklist).toEqual({ total: 5, implemented: 3, audited: 1 });
    expect(partial?.flags).toEqual(['blocked']);
    expect(partial?.status).toBe('in_audit');
    expect(partial?.round).toBe(2);

    // Same taskId on srv-b stays completely isolated (recent terminal task within 2d window)
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-b',
      taskId: 'tsk_same',
      projectName: 'secret',
      brainSession: 'deck_other_brain',
      title: 'Beta task',
      status: 'done',
      flags: [],
      checklist: { total: 2, implemented: 2, audited: 2 },
      updatedAt: Date.now() - 60_000,
    });

    const rowA = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_same');
    const rowB = await getGlobalTaskSummaryForServerTask(db, 'srv-b', 'tsk_same');
    expect(rowA?.title).toBe('Keep existing title');
    expect(rowB?.title).toBe('Beta task');
    expect(rowB?.isTerminal).toBe(true);
  });

  it('enforces multi-tenant isolation, excludes controlled nodes & deck_sub_ sessions, and respects mutedServerIds', async () => {
    await upsertGlobalTaskSummariesBatch(db, 'srv-a', [
      { serverId: 'srv-a', taskId: 'tsk_a', projectName: 'imcodes', brainSession: 'deck_proj_brain', title: 'Alpha task', status: 'working', flags: [], updatedAt: 5000 },
    ]);
    await upsertGlobalTaskSummariesBatch(db, 'srv-b', [
      { serverId: 'srv-b', taskId: 'tsk_b', projectName: 'secret', brainSession: 'deck_other_brain', title: 'Beta secret', status: 'working', flags: [], updatedAt: 6000 },
    ]);
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-controlled',
      taskId: 'tsk_c',
      title: 'Controlled',
      status: 'working',
      updatedAt: 7000,
    });

    const snapA = await listGlobalTaskSnapshotForUser(db, 'user-a');
    expect(snapA.servers.map((s) => s.id)).toEqual(['srv-a']);
    expect(snapA.tasks.map((t) => t.taskId)).toEqual(['tsk_a']);
    expect(snapA.brains.map((b) => b.sessionName)).toEqual(['deck_proj_brain']);

    const snapAMuted = await listGlobalTaskSnapshotForUser(db, 'user-a', ['srv-a']);
    expect(snapAMuted.servers.map((s) => s.id)).toEqual(['srv-a']);
    expect(snapAMuted.tasks).toEqual([]);
    expect(snapAMuted.brains).toEqual([]);
  });

  it('serves HTTP routes, enforces Origin and single-use jti ws-ticket, isolates tenants, filters muted servers, and truncates brain_text <= 4000 bytes', async () => {
    const jwtSecret = 'test-signing-key-that-is-plenty-long-12345';
    const env = {
      DATABASE_URL: undefined,
      JWT_SIGNING_KEY: jwtSecret,
      DB: db,
      BOT_ENCRYPTION_KEY: jwtSecret,
      SERVER_URL: 'http://127.0.0.1',
      ALLOWED_ORIGINS: 'http://127.0.0.1',
      NODE_ENV: 'test',
    } as unknown as Env;

    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-a',
      taskId: 'tsk_live',
      projectName: 'imcodes',
      brainSession: 'deck_proj_brain',
      title: 'Live Task',
      status: 'working',
      checklist: { total: 3, implemented: 1, audited: 0 },
      updatedAt: 10_000,
    });
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-b',
      taskId: 'tsk_secret_b',
      projectName: 'secret',
      brainSession: 'deck_other_brain',
      title: 'Secret B Task',
      status: 'working',
      updatedAt: 10_000,
    });

    const app = buildApp(env);
    const httpServer = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }) as unknown as import('node:http').Server;
    setupWebSocketUpgrade(httpServer, env);
    if (!httpServer.listening) {
      await new Promise<void>((resolve) => httpServer.once('listening', resolve));
    }

    try {
      const addr = httpServer.address() as { port: number };
      const baseHttp = `http://127.0.0.1:${addr.port}`;
      const baseWs = `ws://127.0.0.1:${addr.port}`;

      const cookieA = signJwt({ sub: 'user-a', type: ACCOUNT_SESSION_JWT_TYPE }, jwtSecret, 3600);
      const cookieB = signJwt({ sub: 'user-b', type: ACCOUNT_SESSION_JWT_TYPE }, jwtSecret, 3600);
      const csrf = 'csrf-token-123';

      // GET /api/global-tasks authorization
      const resSnapA = await fetch(`${baseHttp}${GLOBAL_TASK_SNAPSHOT_PATH}`, {
        headers: { Cookie: `${COOKIE_SESSION}=${cookieA}` },
      });
      expect(resSnapA.status).toBe(200);
      const bodySnapA = await resSnapA.json() as { tasks: Array<{ taskId: string }> };
      expect(bodySnapA.tasks.map((t) => t.taskId)).toEqual(['tsk_live']);

      // Issue ticket for user-a and user-b
      const resTicketA = await fetch(`${baseHttp}${GLOBAL_TASK_TICKET_PATH}`, {
        method: 'POST',
        headers: {
          Origin: 'http://127.0.0.1',
          Cookie: `${COOKIE_SESSION}=${cookieA}; ${COOKIE_CSRF}=${csrf}`,
          [HEADER_CSRF]: csrf,
        },
      });
      expect(resTicketA.status).toBe(200);
      const { ticket: ticketA } = await resTicketA.json() as { ticket: string };

      const resTicketB = await fetch(`${baseHttp}${GLOBAL_TASK_TICKET_PATH}`, {
        method: 'POST',
        headers: {
          Origin: 'http://127.0.0.1',
          Cookie: `${COOKIE_SESSION}=${cookieB}; ${COOKIE_CSRF}=${csrf}`,
          [HEADER_CSRF]: csrf,
        },
      });
      expect(resTicketB.status).toBe(200);
      const { ticket: ticketB } = await resTicketB.json() as { ticket: string };

      // Bad Origin -> 403
      const badOriginCode = await new Promise<number>((resolve) => {
        const ws = new WebSocket(`${baseWs}${GLOBAL_TASK_WS_PATH}?ticket=${encodeURIComponent(ticketA)}`, {
          origin: 'https://evil.example.com',
        });
        ws.on('error', () => {});
        ws.on('unexpected-response', (_req, res) => {
          resolve(res.statusCode ?? 0);
          ws.terminate();
        });
      });
      expect(badOriginCode).toBe(403);

      // Connect user-a WS and expect snapshot
      const wsA = new WebSocket(`${baseWs}${GLOBAL_TASK_WS_PATH}?ticket=${encodeURIComponent(ticketA)}`, {
        origin: 'http://127.0.0.1',
      });
      const snapMsgA = await nextWsMessage(wsA, (m) => m.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT);
      expect(snapMsgA.tasks.map((t: { taskId: string }) => t.taskId)).toEqual(['tsk_live']);

      // Replaying ticketA jti -> 401
      const replayCode = await new Promise<number>((resolve) => {
        const ws = new WebSocket(`${baseWs}${GLOBAL_TASK_WS_PATH}?ticket=${encodeURIComponent(ticketA)}`, {
          origin: 'http://127.0.0.1',
        });
        ws.on('error', () => {});
        ws.on('unexpected-response', (_req, res) => {
          resolve(res.statusCode ?? 0);
          ws.terminate();
        });
      });
      expect(replayCode).toBe(401);

      // Connect user-b WS
      const wsB = new WebSocket(`${baseWs}${GLOBAL_TASK_WS_PATH}?ticket=${encodeURIComponent(ticketB)}`, {
        origin: 'http://127.0.0.1',
      });
      await nextWsMessage(wsB, (m) => m.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT);

      const receivedByB: GlobalTaskServerFrame[] = [];
      wsB.on('message', (raw) => receivedByB.push(JSON.parse(String(raw))));

      // Real-time task upsert & brain_text on srv-a reaches user-a, NEVER user-b
      memDb.throwOnPgNotify = true; // Verify graceful non-PG fallback
      const upsertWait = nextWsMessage(wsA, (m) => m.type === GLOBAL_TASK_MODE_MSG.UPSERT);
      await upsertGlobalTaskSummary(db, {
        serverId: 'srv-a',
        taskId: 'tsk_live',
        status: 'in_audit',
        checklist: { total: 3, implemented: 3, audited: 1 },
        updatedAt: 11_000,
      });
      await globalTaskHub.notifyTaskUpdated(db, 'srv-a', 'tsk_live');
      const upsertFrame = await upsertWait;
      expect(upsertFrame.task.status).toBe('in_audit');
      expect(upsertFrame.task.checklist).toEqual({ total: 3, implemented: 3, audited: 1 });

      // Multibyte long text truncation <= 1200 chars and <= 4000 bytes
      memDb.throwOnPgNotify = false;
      const longChineseEmoji = '你好🚀'.repeat(900); // > 2700 code points, > 7000 bytes
      const brainWait = nextWsMessage(wsA, (m) => m.type === GLOBAL_TASK_MODE_MSG.BRAIN_TEXT);
      await globalTaskHub.notifyBrainText(db, {
        serverId: 'srv-a',
        sessionName: 'deck_proj_brain',
        projectName: 'imcodes',
        eventId: 'evt-long-1',
        text: longChineseEmoji,
        ts: 12_000,
      });
      const brainFrame = await brainWait;
      expect(Array.from(brainFrame.event.text).length).toBeLessThanOrEqual(1200);
      const notifyEntry = memDb.pgNotifies.find((n) => n.channel === GLOBAL_TASK_NOTIFY_CHANNEL && n.payload.includes('evt-long-1'));
      expect(notifyEntry).toBeDefined();
      expect(Buffer.byteLength(notifyEntry!.payload, 'utf8')).toBeLessThanOrEqual(GLOBAL_TASK_PG_NOTIFY_MAX_BYTES);

      expect(receivedByB).toEqual([]);

      // Mute srv-a dynamically via set_filter -> blocks upsert & brain_text until unmuted
      const filteredSnapWait = nextWsMessage(wsA, (m) => m.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT);
      wsA.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.SET_FILTER, mutedServerIds: ['srv-a'] }));
      const filteredSnap = await filteredSnapWait;
      expect(filteredSnap.tasks).toEqual([]);

      const receivedWhileMuted: GlobalTaskServerFrame[] = [];
      const captureMuted = (raw: any) => receivedWhileMuted.push(JSON.parse(String(raw)));
      wsA.on('message', captureMuted);
      await globalTaskHub.notifyTaskUpdated(db, 'srv-a', 'tsk_live');
      await globalTaskHub.notifyBrainText(db, {
        serverId: 'srv-a',
        sessionName: 'deck_proj_brain',
        eventId: 'evt-muted-1',
        text: 'Should not arrive while muted',
        ts: 13_000,
      });
      await new Promise((r) => setTimeout(r, 40));
      wsA.off('message', captureMuted);
      expect(receivedWhileMuted).toEqual([]);

      wsA.close();
      wsB.close();
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it('ingests fleet_snapshot, task_pair.event, task_console frames, and filtered assistant.text via WsBridge without leaking fleet_snapshot to terminal browsers', async () => {
    const hub = globalTaskHub;
    const browserReceived: string[] = [];
    const terminalBrowserWs = {
      readyState: WebSocket.OPEN,
      send: vi.fn((data: string) => { browserReceived.push(data); }),
      on: vi.fn(),
      once: vi.fn(),
      close: vi.fn(),
    } as unknown as WebSocket;

    const globalSubscriberFrames: GlobalTaskServerFrame[] = [];
    const globalSubscriberWs = {
      readyState: WebSocket.OPEN,
      send: vi.fn((data: string) => { globalSubscriberFrames.push(JSON.parse(data)); }),
      on: vi.fn(),
      once: vi.fn(),
      close: vi.fn(),
    } as unknown as WebSocket;

    await hub.handleConnection(globalSubscriberWs, 'user-a', db);

    const bridge = WsBridge.get('srv-a') as unknown as {
      db: Database | null;
      browserSockets: Set<WebSocket>;
      ingestGlobalTaskFleetSnapshot(db: Database, msg: Record<string, unknown>): Promise<void>;
      ingestGlobalTaskFrame(db: Database, msg: Record<string, unknown>): Promise<void>;
      relayToBrowsers(msg: Record<string, unknown>): void;
    };
    bridge.db = db;
    bridge.browserSockets.add(terminalBrowserWs);

    // fleet_snapshot never broadcasts to regular terminal browsers
    const fleetMsg = {
      type: GLOBAL_TASK_FLEET_SNAPSHOT_MSG,
      pairs: [
        {
          taskId: 'tsk_fleet',
          brain: 'deck_proj_brain',
          projectName: 'imcodes',
          title: 'Fleet Pair',
          status: 'working',
          flags: [],
          round: 1,
          checklist: { total: 4, implemented: 2, audited: 1 },
          createdAt: 1000,
          updatedAt: 2000,
        },
      ],
    };
    bridge.relayToBrowsers(fleetMsg);
    expect(browserReceived).toEqual([]);

    await bridge.ingestGlobalTaskFleetSnapshot(db, fleetMsg);
    expect(globalSubscriberFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.UPSERT && f.task.taskId === 'tsk_fleet')).toBe(true);

    // Old daemon fallback: task_pair.event
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: 3000,
        payload: {
          taskId: 'tsk_fleet',
          toStatus: 'in_audit',
          round: 2,
          flags: [],
        },
      },
    });
    const updatedRow = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_fleet');
    expect(updatedRow?.status).toBe('in_audit');
    expect(updatedRow?.checklist).toEqual({ total: 4, implemented: 2, audited: 1 });

    // assistant.text filtering: ignore streaming: true, automation: true, deck_sub_*, empty
    globalSubscriberFrames.length = 0;
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'assistant.text',
        sessionId: 'deck_proj_brain',
        eventId: 'evt-stream',
        ts: 3100,
        payload: { text: 'streaming chunk', streaming: true },
      },
    });
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'assistant.text',
        sessionId: 'deck_proj_brain',
        eventId: 'evt-auto',
        ts: 3101,
        payload: { text: 'automation', automation: true },
      },
    });
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'assistant.text',
        sessionId: 'deck_sub_worker1',
        eventId: 'evt-sub',
        ts: 3102,
        payload: { text: 'subsession noise' },
      },
    });
    expect(globalSubscriberFrames).toEqual([]);

    // Stale historical assistant.text backfill (> 5m old) MUST NOT broadcast BRAIN_TEXT
    const staleBrainTs = Date.now() - 10 * 60 * 1000;
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'assistant.text',
        sessionId: 'deck_proj_brain',
        eventId: 'evt-stale-backfill',
        ts: staleBrainTs,
        payload: { text: 'Old timeline replay.', streaming: false },
      },
    });
    expect(globalSubscriberFrames).toEqual([]);

    // Valid completed live Brain assistant.text pushes global_tasks.brain_text
    const liveBrainTs = Date.now();
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'assistant.text',
        sessionId: 'deck_proj_brain',
        eventId: 'evt-real-1',
        ts: liveBrainTs,
        payload: { text: 'All tests are passing.', streaming: false },
      },
    });
    expect(globalSubscriberFrames).toContainEqual({
      type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT,
      event: {
        serverId: 'srv-a',
        serverName: 'Alpha Box',
        sessionName: 'deck_proj_brain',
        eventId: 'evt-real-1',
        text: 'All tests are passing.',
        ts: liveBrainTs,
      },
    });

    // Re-syncing identical fleet_snapshot or console SNAPSHOT MUST NOT re-broadcast unchanged rows
    globalSubscriberFrames.length = 0;
    await bridge.ingestGlobalTaskFleetSnapshot(db, {
      type: GLOBAL_TASK_FLEET_SNAPSHOT_MSG,
      pairs: [
        {
          taskId: 'tsk_fleet',
          brain: 'deck_proj_brain',
          projectName: 'imcodes',
          title: 'Fleet Pair',
          status: 'in_audit',
          flags: [],
          round: 2,
          checklist: { total: 4, implemented: 2, audited: 1 },
          createdAt: 1000,
          updatedAt: 3000,
        },
      ],
    });
    await bridge.ingestGlobalTaskFrame(db, {
      type: 'supervision.task_console.snapshot',
      scope: { projectName: 'imcodes', coordinatorSessionName: 'deck_proj_brain' },
      tasks: [
        {
          taskId: 'tsk_fleet',
          title: 'Fleet Pair',
          pair: {
            status: 'in_audit',
            flags: [],
            round: 2,
            checklist: { total: 4, implemented: 2, audited: 1 },
            brain: 'deck_proj_brain',
            createdAt: 1000,
            updatedAt: 3000,
          },
        },
      ],
    });
    // Out-of-order older task_pair.event MUST NOT regress status or broadcast UPSERT
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: 2500,
        payload: {
          taskId: 'tsk_fleet',
          toStatus: 'working',
          round: 1,
          flags: [],
        },
      },
    });
    expect(globalSubscriberFrames).toEqual([]);
    expect((await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_fleet'))?.status).toBe('in_audit');

    // Genuine change in console SNAPSHOT DOES broadcast UPSERT
    await bridge.ingestGlobalTaskFrame(db, {
      type: 'supervision.task_console.snapshot',
      scope: { projectName: 'imcodes', coordinatorSessionName: 'deck_proj_brain' },
      tasks: [
        {
          taskId: 'tsk_fleet',
          title: 'Fleet Pair',
          pair: {
            status: 'passed',
            flags: [],
            round: 2,
            checklist: { total: 4, implemented: 4, audited: 4 },
            brain: 'deck_proj_brain',
            createdAt: 1000,
            updatedAt: liveBrainTs,
          },
        },
      ],
    });
    expect(globalSubscriberFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.UPSERT && f.task.taskId === 'tsk_fleet' && f.task.status === 'passed')).toBe(true);

    // Ensure separate Hub instance works too
    const standalone = new GlobalTaskHub();
    expect(standalone.isPgListening()).toBe(false);
    await standalone.stop();
  });

  it('enforces 2-day cutoff for terminal tasks while preserving older active tasks and closing active rows', async () => {
    const subscriberFrames: GlobalTaskServerFrame[] = [];
    const subscriberWs = {
      readyState: WebSocket.OPEN,
      send: vi.fn((data: string) => { subscriberFrames.push(JSON.parse(data)); }),
      on: vi.fn(),
      once: vi.fn(),
      close: vi.fn(),
    } as unknown as WebSocket;

    const now = Date.now();
    const oneDayAgo = now - 24 * 60 * 60 * 1000;
    const threeDaysAgo = now - 3 * 24 * 60 * 60 * 1000;
    const fiveDaysAgo = now - 5 * 24 * 60 * 60 * 1000;

    // Seed an existing stale terminal row directly in DB (simulates pre-existing >2d DB record)
    memDb.summaries.set('srv-a\u0000tsk_db_stale_done', {
      server_id: 'srv-a',
      task_id: 'tsk_db_stale_done',
      project_name: 'imcodes',
      brain_session: 'deck_proj_brain',
      brain_label: 'Alpha Brain',
      title: 'Stale DB Done',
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
      created_at: threeDaysAgo - 10_000,
      updated_at: threeDaysAgo,
    });

    // Seed an active task updated 5 days ago
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-a',
      taskId: 'tsk_active_5d',
      projectName: 'imcodes',
      brainSession: 'deck_proj_brain',
      title: 'Long Active Task',
      status: 'working',
      updatedAt: fiveDaysAgo,
    });

    // Seed another active task that will transition to terminal with a >2d timestamp
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-a',
      taskId: 'tsk_active_to_old_done',
      projectName: 'imcodes',
      brainSession: 'deck_proj_brain',
      title: 'Closing Active Task',
      status: 'working',
      updatedAt: fiveDaysAgo,
    });

    await globalTaskHub.handleConnection(subscriberWs, 'user-a', db);
    subscriberFrames.length = 0;

    const bridge = WsBridge.get('srv-a') as unknown as {
      db: Database | null;
      ingestGlobalTaskFleetSnapshot(db: Database, msg: Record<string, unknown>): Promise<void>;
      ingestGlobalTaskFrame(db: Database, msg: Record<string, unknown>): Promise<void>;
    };
    bridge.db = db;

    // 1. fleet_snapshot & console SNAPSHOT skip >2d terminal tasks while keeping 1d terminal tasks and closing active rows
    await bridge.ingestGlobalTaskFleetSnapshot(db, {
      type: GLOBAL_TASK_FLEET_SNAPSHOT_MSG,
      pairs: [
        {
          taskId: 'tsk_recent_done_1d',
          brain: 'deck_proj_brain',
          projectName: 'imcodes',
          title: 'Recent Done 1d',
          status: 'done',
          flags: [],
          round: 1,
          checklist: { total: 2, implemented: 2, audited: 2 },
          createdAt: oneDayAgo - 10_000,
          updatedAt: oneDayAgo,
        },
        {
          taskId: 'tsk_stale_fleet_done_3d',
          brain: 'deck_proj_brain',
          projectName: 'imcodes',
          title: 'Stale Fleet Done 3d',
          status: 'done',
          flags: [],
          round: 1,
          checklist: { total: 2, implemented: 2, audited: 2 },
          createdAt: threeDaysAgo - 10_000,
          updatedAt: threeDaysAgo,
        },
      ],
    });

    await bridge.ingestGlobalTaskFrame(db, {
      type: 'supervision.task_console.snapshot',
      scope: { projectName: 'imcodes', coordinatorSessionName: 'deck_proj_brain' },
      tasks: [
        {
          taskId: 'tsk_stale_console_cancel_3d',
          title: 'Stale Console Cancelled 3d',
          pair: {
            status: 'cancelled',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 0, audited: 0 },
            brain: 'deck_proj_brain',
            createdAt: threeDaysAgo - 10_000,
            updatedAt: threeDaysAgo,
          },
        },
        {
          taskId: 'tsk_active_to_old_done',
          title: 'Closing Active Task',
          pair: {
            status: 'done',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 1, audited: 1 },
            brain: 'deck_proj_brain',
            createdAt: fiveDaysAgo,
            updatedAt: threeDaysAgo,
          },
        },
      ],
    });

    // Stale terminal tasks must NOT be persisted or broadcast
    expect(await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_stale_fleet_done_3d')).toBeNull();
    expect(await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_stale_console_cancel_3d')).toBeNull();
    expect(subscriberFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.UPSERT && f.task.taskId === 'tsk_stale_fleet_done_3d')).toBe(false);
    expect(subscriberFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.UPSERT && f.task.taskId === 'tsk_stale_console_cancel_3d')).toBe(false);

    // Recent terminal task (1d) WAS persisted & broadcast
    expect(subscriberFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.UPSERT && f.task.taskId === 'tsk_recent_done_1d')).toBe(true);

    // Existing active task updated to terminal with >2d updatedAt WAS updated to terminal & broadcast so clients drop the active ghost
    const closedRow = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_active_to_old_done');
    expect(closedRow?.isTerminal).toBe(true);
    expect(closedRow?.status).toBe('done');
    expect(subscriberFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.UPSERT && f.task.taskId === 'tsk_active_to_old_done' && f.task.isTerminal)).toBe(true);

    // Snapshot returns 5d-old active task and 1d-old terminal task, and excludes all >2d terminal tasks
    const snap = await listGlobalTaskSnapshotForUser(db, 'user-a');
    expect(snap.tasks.map((t) => t.taskId).sort()).toEqual(['tsk_active_5d', 'tsk_recent_done_1d']);
    expect(GLOBAL_TASK_TERMINAL_WINDOW_MS).toBe(2 * 24 * 60 * 60 * 1000);
  });

  it('closes real-time permission boundary when team_members or server is revoked mid-connection and via invalidation hooks', async () => {
    memDb.machineGroups.push({ server_id: 'srv-a', team_id: 'team-1' });
    memDb.teamMembers.push({ team_id: 'team-1', user_id: 'user-c', role: 'member' });
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-a',
      taskId: 'tsk_team',
      projectName: 'imcodes',
      brainSession: 'deck_proj_brain',
      title: 'Team Task',
      status: 'working',
      updatedAt: 1000,
    });

    const ownerFrames: GlobalTaskServerFrame[] = [];
    const ownerWs = {
      readyState: WebSocket.OPEN,
      send: vi.fn((data: string) => { ownerFrames.push(JSON.parse(data)); }),
      on: vi.fn(),
      once: vi.fn(),
      close: vi.fn(),
    } as unknown as WebSocket;

    const memberFrames: GlobalTaskServerFrame[] = [];
    const memberWs = {
      readyState: WebSocket.OPEN,
      send: vi.fn((data: string) => { memberFrames.push(JSON.parse(data)); }),
      on: vi.fn(),
      once: vi.fn(),
      close: vi.fn(),
    } as unknown as WebSocket;

    await globalTaskHub.handleConnection(ownerWs, 'user-a', db);
    await globalTaskHub.handleConnection(memberWs, 'user-c', db);
    expect(memberFrames[0]?.type).toBe(GLOBAL_TASK_MODE_MSG.SNAPSHOT);
    expect((memberFrames[0] as Extract<GlobalTaskServerFrame, { type: 'global_tasks.snapshot' }>).tasks).toHaveLength(1);

    // 1. Revoke team_members directly (without calling HTTP route), then emit task upsert & brain_text
    memberFrames.length = 0;
    ownerFrames.length = 0;
    memDb.teamMembers = [];

    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-a',
      taskId: 'tsk_team',
      status: 'in_audit',
      updatedAt: 2000,
    });
    await globalTaskHub.notifyTaskUpdated(db, 'srv-a', 'tsk_team');
    await globalTaskHub.notifyBrainText(db, {
      serverId: 'srv-a',
      sessionName: 'deck_proj_brain',
      eventId: 'evt-after-tm-revoke',
      text: 'Private reply after member removal',
      ts: 3000,
    });
    await globalTaskHub.notifyServerState(db, 'srv-a', false);

    // Revoked member MUST NOT receive upsert, brain_text, or server_state — only cleaned snapshot
    expect(memberFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.UPSERT)).toBe(false);
    expect(memberFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.BRAIN_TEXT)).toBe(false);
    expect(memberFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.SERVER_STATE)).toBe(false);
    expect(memberFrames).toContainEqual(expect.objectContaining({
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      tasks: [],
      brains: [],
      servers: [],
    }));
    // Owner still receives the live pushes
    expect(ownerFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.UPSERT && f.task.taskId === 'tsk_team')).toBe(true);
    expect(ownerFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.BRAIN_TEXT && f.event.eventId === 'evt-after-tm-revoke')).toBe(true);

    // 2. Unified machine-group invalidation hook proactively purges snapshot even before next event
    memDb.teamMembers.push({ team_id: 'team-1', user_id: 'user-c', role: 'member' });
    await globalTaskHub.refreshUserAuthorization('user-c');
    memberFrames.length = 0;
    memDb.teamMembers = [];
    await applyMachineGroupInvalidation(db, { teamId: 'team-1', actorId: 'user-c', serverId: 'srv-a' });
    expect(memberFrames).toHaveLength(1);
    expect(memberFrames[0]).toMatchObject({
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      tasks: [],
      brains: [],
      servers: [],
    });

    // 3. Server revocation mid-connection blocks owner's future upsert & brain_text and purges snapshot
    ownerFrames.length = 0;
    memDb.servers.get('srv-a')!.revoked_at = Date.now();
    await globalTaskHub.notifyTaskUpdated(db, 'srv-a', 'tsk_team', {
      serverId: 'srv-a',
      serverName: 'Alpha Box',
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: 'deck_proj_brain',
      brainLabel: 'Alpha Brain',
      taskId: 'tsk_team',
      title: 'Team Task',
      status: 'done',
      flags: [],
      round: 1,
      checklist: { total: 0, implemented: 0, audited: 0 },
      createdAt: 1000,
      updatedAt: 4000,
      isTerminal: true,
      needsAttention: false,
    });
    await globalTaskHub.notifyBrainText(db, {
      serverId: 'srv-a',
      serverName: 'Alpha Box',
      sessionName: 'deck_proj_brain',
      eventId: 'evt-after-srv-revoke',
      text: 'Secret after server revoke',
      ts: 4000,
    });
    expect(ownerFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.UPSERT)).toBe(false);
    expect(ownerFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.BRAIN_TEXT)).toBe(false);
    expect(ownerFrames).toContainEqual(expect.objectContaining({
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      tasks: [],
      servers: [],
    }));

    // 4. Disabled user account closed by account-watch
    memDb.users.get('user-a')!.status = 'disabled';
    const watchRes = await closeConnectionsOfInactiveUsers(db, []);
    expect(watchRes.browserSockets).toBeGreaterThanOrEqual(1);
    expect((ownerWs.close as ReturnType<typeof vi.fn>)).toHaveBeenCalled();
  });

  it('fans out global_tasks.notification across PG NOTIFY / in-process to target user only and drops disabled accounts', async () => {
    const memDb = new InMemoryGlobalTaskDb();
    const db = memDb.asDatabase();
    memDb.servers.set('srv-a', {
      id: 'srv-a',
      user_id: 'user-a',
      team_id: null,
      name: 'Alpha Box',
      token_hash: 'h',
      last_heartbeat_at: Date.now(),
      status: 'online',
      daemon_version: '1.0.0',
      bound_with_key_id: null,
      created_at: 1000,
      node_role: 'full',
      revoked_at: null,
    });

    const userAFrames: GlobalTaskServerFrame[] = [];
    const userAWs = {
      readyState: WebSocket.OPEN,
      send: vi.fn((data: string) => { userAFrames.push(JSON.parse(data)); }),
      on: vi.fn(),
      once: vi.fn(),
      close: vi.fn(),
    } as unknown as WebSocket;

    const userBFrames: GlobalTaskServerFrame[] = [];
    const userBWs = {
      readyState: WebSocket.OPEN,
      send: vi.fn((data: string) => { userBFrames.push(JSON.parse(data)); }),
      on: vi.fn(),
      once: vi.fn(),
      close: vi.fn(),
    } as unknown as WebSocket;

    await globalTaskHub.handleConnection(userAWs, 'user-a', db);
    await globalTaskHub.handleConnection(userBWs, 'user-b', db);
    expect(globalTaskHub.hasLiveUserSocket('user-a')).toBe(true);
    expect(globalTaskHub.hasLiveUserSocket('user-c')).toBe(false);

    const framesFor = (frames: GlobalTaskServerFrame[]) => frames.slice(1);

    // 1. In-process dispatch delivers only to user-a, not user-b, and emits PG NOTIFY
    await globalTaskHub.notifyPushNotification(db, {
      userId: 'user-a',
      eventId: 'notif-1',
      title: 'Alpha Box · proj',
      body: 'Ready for review',
      notificationType: 'task_complete',
      serverId: 'srv-a',
      session: 'deck_proj_brain',
      eventType: 'session.idle',
      ts: 12345,
    });

    expect(framesFor(userAFrames)).toEqual([
      {
        type: GLOBAL_TASK_MODE_MSG.NOTIFICATION,
        event: {
          eventId: 'notif-1',
          title: 'Alpha Box · proj',
          body: 'Ready for review',
          notificationType: 'task_complete',
          serverId: 'srv-a',
          session: 'deck_proj_brain',
          eventType: 'session.idle',
          ts: 12345,
        },
      },
    ]);
    expect(framesFor(userBFrames)).toEqual([]);
    expect(memDb.pgNotifies.at(-1)?.channel).toBe(GLOBAL_TASK_NOTIFY_CHANNEL);
    expect(Buffer.byteLength(memDb.pgNotifies.at(-1)!.payload, 'utf8')).toBeLessThanOrEqual(GLOBAL_TASK_PG_NOTIFY_MAX_BYTES);

    // 2. PG NOTIFY replay delivers to user-a across pods
    await globalTaskHub.handleNotifyPayload(memDb.pgNotifies.at(-1)!.payload, db);
    expect(framesFor(userAFrames)).toHaveLength(2);
    expect(framesFor(userBFrames)).toHaveLength(0);

    // 3. Disabled user receives zero notifications and socket closes with 1008
    memDb.users.get('user-a')!.status = 'disabled';
    await globalTaskHub.notifyPushNotification(db, {
      userId: 'user-a',
      eventId: 'notif-blocked',
      title: 'Blocked',
      body: 'Should never reach disabled user',
      notificationType: 'remote_desktop',
      serverId: 'srv-a',
      ts: 12346,
    });
    expect(framesFor(userAFrames)).toHaveLength(2);
    expect((userAWs.close as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(1008, 'account_inactive');
  });

  it('notifyPushNotification preserves raw questionEventId and exact 512-char toolUseId within PG NOTIFY bounds', async () => {
    const userAFrames: GlobalTaskServerFrame[] = [];
    const userAWs = {
      readyState: WebSocket.OPEN,
      send: vi.fn((data: string) => { userAFrames.push(JSON.parse(data)); }),
      on: vi.fn(),
      once: vi.fn(),
      close: vi.fn(),
    } as unknown as WebSocket;
    await globalTaskHub.handleConnection(userAWs, 'user-a', db);
    const framesFor = (frames: GlobalTaskServerFrame[]) => frames.slice(1);

    const longRawEventId = `ask_evt_${'é'.repeat(90)}`; // > 128 UTF-8 bytes
    const longToolUseId = `toolu_${'x'.repeat(300)}`; // 306 chars (> 256, <= 512)
    memDb.pgNotifies.length = 0;

    await globalTaskHub.notifyPushNotification(db, {
      userId: 'user-a',
      eventId: 'evt_hashed_delivery_12345',
      questionEventId: longRawEventId,
      title: 'Alpha Box · Question',
      body: 'Long body '.repeat(450),
      notificationType: 'waiting_input',
      serverId: 'srv-a',
      session: 'deck_proj_brain',
      toolUseId: longToolUseId,
      eventType: 'ask.question',
      ts: 55555,
    });

    const payload = memDb.pgNotifies.at(-1)!.payload;
    expect(Buffer.byteLength(payload, 'utf8')).toBeLessThanOrEqual(GLOBAL_TASK_PG_NOTIFY_MAX_BYTES);
    await globalTaskHub.handleNotifyPayload(payload, db);

    const delivered = framesFor(userAFrames);
    expect(delivered).toHaveLength(2);
    for (const frame of delivered) {
      expect(frame).toMatchObject({
        type: GLOBAL_TASK_MODE_MSG.NOTIFICATION,
        event: {
          eventId: 'evt_hashed_delivery_12345',
          questionEventId: longRawEventId,
          toolUseId: longToolUseId,
          serverId: 'srv-a',
          session: 'deck_proj_brain',
          eventType: 'ask.question',
        },
      });
    }
  });

  it('encodes 1200-byte raw eventId as questionEventIdHash across Hub notification and ask.answer.resolved with exact 512-char toolUseId', async () => {
    const userAFrames: GlobalTaskServerFrame[] = [];
    const userAWs = {
      readyState: WebSocket.OPEN,
      send: vi.fn((data: string) => { userAFrames.push(JSON.parse(data)); }),
      on: vi.fn(),
      once: vi.fn(),
      close: vi.fn(),
    } as unknown as WebSocket;
    await globalTaskHub.handleConnection(userAWs, 'user-a', db);

    const raw1200ByteEventId = '题'.repeat(400); // 400 * 3 bytes = 1200 UTF-8 bytes
    const maxToolUseId = `t${'u'.repeat(511)}`; // exactly 512 chars
    expect(Buffer.byteLength(raw1200ByteEventId, 'utf8')).toBe(1200);
    expect(maxToolUseId.length).toBe(512);

    // 1. Producer notification on pod1 -> PG NOTIFY -> independent receiver pod2.
    const pod1 = new GlobalTaskHub();
    (pod1 as unknown as { pgListening: boolean }).pgListening = true;
    const pod2 = new GlobalTaskHub();
    const pod2Frames: GlobalTaskServerFrame[] = [];
    const pod2Ws = {
      readyState: WebSocket.OPEN,
      send: vi.fn((data: string) => { pod2Frames.push(JSON.parse(data)); }),
      on: vi.fn(),
      once: vi.fn(),
      close: vi.fn(),
    } as unknown as WebSocket;
    await pod2.handleConnection(pod2Ws, 'user-a', db);

    memDb.pgNotifies.length = 0;
    await pod1.notifyPushNotification(db, {
      userId: 'user-a',
      eventId: 'evt_delivery_digest_only',
      questionEventId: raw1200ByteEventId,
      title: 'Alpha Box · Question',
      body: 'Body '.repeat(500),
      notificationType: 'waiting_input',
      serverId: 'srv-a',
      session: 'deck_proj_brain',
      toolUseId: maxToolUseId,
      eventType: 'ask.question',
      ts: 66666,
    });
    const notifPayload = memDb.pgNotifies.at(-1)!.payload;
    expect(Buffer.byteLength(notifPayload, 'utf8')).toBeLessThanOrEqual(GLOBAL_TASK_PG_NOTIFY_MAX_BYTES);
    pod2Frames.length = 0;
    await pod2.handleNotifyPayload(notifPayload, db);
    const notifFrame = pod2Frames.find((f) => f.type === GLOBAL_TASK_MODE_MSG.NOTIFICATION) as Extract<GlobalTaskServerFrame, { type: typeof GLOBAL_TASK_MODE_MSG.NOTIFICATION }>;
    expect(notifFrame.event.questionEventId).toBeUndefined();
    expect(notifFrame.event.questionEventIdHash).toMatch(/^qevt_[0-9a-f]{32}$/);
    expect(notifFrame.event.toolUseId).toBe(maxToolUseId);

    // 2. Resolver frame (1200B eventId-only, no toolUseId) replayed on independent pod2 must preserve questionEventIdHash!
    memDb.pgNotifies.length = 0;
    await pod1.notifyAskAnswerResolved(db, {
      serverId: 'srv-a',
      ownerUserId: 'user-a',
      isPrivate: true,
      item: {
        sessionName: 'deck_proj_brain',
        eventId: raw1200ByteEventId,
        disposition: 'answered',
        resolvedAt: 66667,
      },
    });
    const resolvedPayload = memDb.pgNotifies.at(-1)!.payload;
    expect(Buffer.byteLength(resolvedPayload, 'utf8')).toBeLessThanOrEqual(GLOBAL_TASK_PG_NOTIFY_MAX_BYTES);
    pod2Frames.length = 0;
    await pod2.handleNotifyPayload(resolvedPayload, db);
    const resolvedFrame = pod2Frames.find((f) => f.type === ASK_ANSWER_RESOLVED_MSG) as Extract<GlobalTaskServerFrame, { type: typeof ASK_ANSWER_RESOLVED_MSG }>;
    expect(resolvedFrame.questionEventIdHash).toBe(notifFrame.event.questionEventIdHash);
    expect(matchesAskQuestionIdentity(
      { questionEventIdHash: notifFrame.event.questionEventIdHash },
      { questionEventIdHash: resolvedFrame.questionEventIdHash },
    )).toBe(true);
    expect(matchesAskQuestionIdentity(
      { toolUseId: notifFrame.event.toolUseId, questionEventIdHash: notifFrame.event.questionEventIdHash },
      { toolUseId: maxToolUseId, questionEventIdHash: 'qevt_00000000000000000000000000000000' },
    )).toBe(false);

    // 3. 5000-byte raw eventId (overflows PG NOTIFY 4000B even with answer omitted):
    //    pod1 drops inline eventId and still emits PG NOTIFY with questionEventIdHash; pod2 delivers hash-only frame.
    const raw5000ByteEventId = '超'.repeat(1700); // 5100 UTF-8 bytes
    expect(Buffer.byteLength(raw5000ByteEventId, 'utf8')).toBeGreaterThan(GLOBAL_TASK_PG_NOTIFY_MAX_BYTES);
    memDb.pgNotifies.length = 0;
    await pod1.notifyPushNotification(db, {
      userId: 'user-a',
      eventId: 'evt_delivery_digest_5k',
      questionEventId: raw5000ByteEventId,
      title: 'Alpha Box · Huge Question',
      body: 'Body',
      notificationType: 'waiting_input',
      serverId: 'srv-a',
      session: 'deck_proj_brain',
      eventType: 'ask.question',
      ts: 66668,
    });
    const notif5kPayload = memDb.pgNotifies.at(-1)!.payload;
    pod2Frames.length = 0;
    await pod2.handleNotifyPayload(notif5kPayload, db);
    const notif5kFrame = pod2Frames.find((f) => f.type === GLOBAL_TASK_MODE_MSG.NOTIFICATION) as Extract<GlobalTaskServerFrame, { type: typeof GLOBAL_TASK_MODE_MSG.NOTIFICATION }>;
    expect(notif5kFrame.event.questionEventId).toBeUndefined();
    expect(notif5kFrame.event.questionEventIdHash).toMatch(/^qevt_[0-9a-f]{32}$/);

    memDb.pgNotifies.length = 0;
    await pod1.notifyAskAnswerResolved(db, {
      serverId: 'srv-a',
      ownerUserId: 'user-a',
      isPrivate: true,
      item: {
        sessionName: 'deck_proj_brain',
        eventId: raw5000ByteEventId,
        disposition: 'answered',
        resolvedAt: 66669,
      },
    });
    expect(memDb.pgNotifies).toHaveLength(1);
    const resolved5kPayload = memDb.pgNotifies[0]!.payload;
    expect(Buffer.byteLength(resolved5kPayload, 'utf8')).toBeLessThanOrEqual(GLOBAL_TASK_PG_NOTIFY_MAX_BYTES);
    pod2Frames.length = 0;
    await pod2.handleNotifyPayload(resolved5kPayload, db);
    const resolved5kFrame = pod2Frames.find((f) => f.type === ASK_ANSWER_RESOLVED_MSG) as Extract<GlobalTaskServerFrame, { type: typeof ASK_ANSWER_RESOLVED_MSG }>;
    expect(resolved5kFrame.eventId).toBeUndefined();
    expect(resolved5kFrame.questionEventIdHash).toBe(notif5kFrame.event.questionEventIdHash);
    expect(matchesAskQuestionIdentity(
      { questionEventIdHash: notif5kFrame.event.questionEventIdHash },
      { questionEventIdHash: resolved5kFrame.questionEventIdHash },
    )).toBe(true);
    await pod1.stop();
    await pod2.stop();
  });

  it('round-trips startedAt and endedAt across fleet_snapshot, DB persistence, and legacy null rows', async () => {
    const now = Date.now();
    memDb.servers.set('srv-time', {
      id: 'srv-time',
      user_id: 'user-a',
      team_id: null,
      name: 'Timer Box',
      token_hash: 'h-time',
      last_heartbeat_at: now,
      status: 'online',
      daemon_version: '1.0.0',
      bound_with_key_id: null,
      created_at: now - 10_000,
    });

    // 1. Legacy row with null started_at and ended_at omits them safely without NaN
    memDb.summaries.set('srv-time\u0000tsk_legacy', {
      server_id: 'srv-time',
      task_id: 'tsk_legacy',
      project_name: 'imcodes',
      brain_session: 'deck_proj_brain',
      brain_label: 'Brain',
      title: 'Legacy row',
      status: 'done',
      flags_json: '[]',
      round: 1,
      checklist_total: 0,
      checklist_implemented: 0,
      checklist_audited: 0,
      executor_label: null,
      auditor_label: null,
      auditor: null,
      live_summary: null,
      is_terminal: true,
      needs_attention: false,
      started_at: null,
      ended_at: null,
      created_at: now - 50_000,
      updated_at: now - 10_000,
    });

    const legacy = await getGlobalTaskSummaryForServerTask(db, 'srv-time', 'tsk_legacy');
    expect(legacy?.startedAt).toBeUndefined();
    expect(legacy?.endedAt).toBeUndefined();
    expect(legacy?.createdAt).toBe(now - 50_000);

    // 2. WsBridge ingests fleet_snapshot with startedAt & endedAt, preserves startedAt on partial update, and clears endedAt on reopen
    const bridge = WsBridge.get('srv-time') as unknown as {
      ingestGlobalTaskFleetSnapshot(db: Database, msg: Record<string, unknown>): Promise<void>;
      ingestGlobalTaskFrame(db: Database, msg: Record<string, unknown>): Promise<void>;
    };
    await bridge.ingestGlobalTaskFleetSnapshot(db, {
      type: GLOBAL_TASK_FLEET_SNAPSHOT_MSG,
      pairs: [
        {
          taskId: 'tsk_timed',
          brain: 'deck_proj_brain',
          projectName: 'imcodes',
          title: 'Timed task',
          status: 'working',
          flags: [],
          round: 1,
          checklist: { total: 2, implemented: 1, audited: 0 },
          startedAt: now - 40_000,
          createdAt: now - 60_000,
          updatedAt: now - 5_000,
        },
        {
          taskId: 'tsk_done_timed',
          brain: 'deck_proj_brain',
          projectName: 'imcodes',
          title: 'Done timed',
          status: 'done',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 1, audited: 1 },
          startedAt: now - 90_000,
          endedAt: now - 15_000,
          createdAt: now - 100_000,
          updatedAt: now - 10_000,
        },
      ],
    });

    const activeTimed = await getGlobalTaskSummaryForServerTask(db, 'srv-time', 'tsk_timed');
    expect(activeTimed?.startedAt).toBe(now - 40_000);
    expect(activeTimed?.endedAt).toBeUndefined();

    const doneTimed = await getGlobalTaskSummaryForServerTask(db, 'srv-time', 'tsk_done_timed');
    expect(doneTimed?.startedAt).toBe(now - 90_000);
    expect(doneTimed?.endedAt).toBe(now - 15_000);

    // Partial update omitting startedAt preserves existing startedAt; reopening done clears endedAt
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-time',
      taskId: 'tsk_timed',
      status: 'in_audit',
      updatedAt: now - 2_000,
    });
    const afterPartial = await getGlobalTaskSummaryForServerTask(db, 'srv-time', 'tsk_timed');
    expect(afterPartial?.startedAt).toBe(now - 40_000);

    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-time',
      taskId: 'tsk_done_timed',
      status: 'working',
      updatedAt: now - 1_000,
    });
    const afterReopen = await getGlobalTaskSummaryForServerTask(db, 'srv-time', 'tsk_done_timed');
    expect(afterReopen?.startedAt).toBe(now - 90_000);
    expect(afterReopen?.endedAt).toBeUndefined();
  });

  it('resolves readable Brain, Executor, and Auditor display labels across snapshots and single-task queries', async () => {
    const now = Date.now();
    memDb.sessions.push(
      {
        id: 'sess-cd-unlabeled',
        server_id: 'srv-a',
        name: 'deck_cd_brain',
        project_name: 'cd',
        role: 'brain',
        agent_type: 'claude-code-sdk',
        agent_version: null,
        project_dir: '/repo/cd',
        state: 'idle',
        label: null,
        runtime_type: 'transport',
        provider_id: null,
        provider_session_id: null,
        description: null,
        created_at: now - 5000,
      },
      {
        id: 'sess-alpha-renamed',
        server_id: 'srv-a',
        name: 'deck_alpha_brain',
        project_name: 'alpha',
        role: 'brain',
        agent_type: 'codex-sdk',
        agent_version: null,
        project_dir: '/repo/alpha',
        state: 'idle',
        label: 'Alpha Renamed',
        runtime_type: 'transport',
        provider_id: null,
        provider_session_id: null,
        description: null,
        created_at: now - 4000,
      },
    );

    await upsertGlobalTaskSummariesBatch(db, 'srv-a', [
      {
        serverId: 'srv-a',
        taskId: 'tsk_cd_1',
        projectName: 'cd',
        brainSession: 'deck_cd_brain',
        brainLabel: 'deck_cd_brain',
        title: 'Task without explicit brain label',
        status: 'working',
        executorLabel: 'deck_sub_exec_1',
        auditorLabel: 'deck_sub_pair_auto_6ac6fe82aa0aecfc',
        auditor: 'deck_sub_pair_auto_6ac6fe82aa0aecfc',
        createdAt: now - 2000,
        updatedAt: now - 1000,
      },
      {
        serverId: 'srv-a',
        taskId: 'tsk_alpha_1',
        projectName: 'alpha',
        brainSession: 'deck_alpha_brain',
        brainLabel: 'Old Stale Name',
        title: 'Task with renamed live brain',
        status: 'working',
        executorLabel: 'Worker W1',
        auditorLabel: 'Reviewer Two',
        auditor: 'deck_sub_aud_2',
        createdAt: now - 2000,
        updatedAt: now - 500,
      },
    ]);

    const snapshot = await listGlobalTaskSnapshotForUser(db, 'user-a');
    expect(snapshot.brains.find((b) => b.sessionName === 'deck_cd_brain')?.label).toBe('cd');
    expect(snapshot.brains.find((b) => b.sessionName === 'deck_alpha_brain')?.label).toBe('Alpha Renamed');

    const cdTask = snapshot.tasks.find((t) => t.taskId === 'tsk_cd_1');
    expect(cdTask?.brainLabel).toBe('cd');
    expect(cdTask?.executorLabel).toBeUndefined();
    expect(cdTask?.auditorLabel).toBeUndefined();
    expect(cdTask?.auditor).toBe('deck_sub_pair_auto_6ac6fe82aa0aecfc');

    const alphaTask = snapshot.tasks.find((t) => t.taskId === 'tsk_alpha_1');
    expect(alphaTask?.brainLabel).toBe('Alpha Renamed');
    expect(alphaTask?.executorLabel).toBe('Worker W1');
    expect(alphaTask?.auditorLabel).toBe('Reviewer Two');

    const singleCd = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_cd_1');
    expect(singleCd?.brainLabel).toBe('cd');
    const singleAlpha = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_alpha_1');
    expect(singleAlpha?.brainLabel).toBe('Alpha Renamed');

    // Legacy DB rows with no project_name and no matching sessions row:
    // - explicit readable row.brain_label still wins
    // - internal-only row.brain_label/brain_session falls back to generic 'Brain', never raw IDs
    memDb.summaries.set('srv-a\u0000tsk_legacy_readable', {
      server_id: 'srv-a',
      task_id: 'tsk_legacy_readable',
      project_name: '',
      brain_session: 'deck_legacy_brain',
      brain_label: 'Legacy Brain',
      title: 'Legacy readable',
      status: 'done',
      flags_json: '[]',
      round: 1,
      checklist_total: 0,
      checklist_implemented: 0,
      checklist_audited: 0,
      executor_label: null,
      auditor_label: null,
      auditor: null,
      live_summary: null,
      is_terminal: true,
      needs_attention: false,
      created_at: now - 10_000,
      updated_at: now - 100,
    });
    memDb.summaries.set('srv-a\u0000tsk_legacy_internal', {
      server_id: 'srv-a',
      task_id: 'tsk_legacy_internal',
      project_name: '',
      brain_session: 'bootmainxowfy6',
      brain_label: 'bootmainxowfy6',
      title: 'Legacy internal only',
      status: 'working',
      flags_json: '[]',
      round: 1,
      checklist_total: 0,
      checklist_implemented: 0,
      checklist_audited: 0,
      executor_label: null,
      auditor_label: null,
      auditor: null,
      live_summary: null,
      is_terminal: false,
      needs_attention: false,
      created_at: now - 10_000,
      updated_at: now - 50,
    });

    const afterLegacySnapshot = await listGlobalTaskSnapshotForUser(db, 'user-a');
    expect(afterLegacySnapshot.tasks.find((t) => t.taskId === 'tsk_legacy_readable')?.brainLabel).toBe('Legacy Brain');
    const internalLegacy = afterLegacySnapshot.tasks.find((t) => t.taskId === 'tsk_legacy_internal');
    expect(internalLegacy?.brainLabel).toBe('Brain');
    expect(internalLegacy?.brainLabel).not.toContain('bootmain');
    expect(internalLegacy?.brainLabel).not.toContain('deck_');
  });

  it('aggregates 24h / 48h / 1w / 1m completion stats across active servers while keeping the 48h task card window unchanged', async () => {
    const now = Date.now();
    const hourMs = 60 * 60 * 1000;
    const dayMs = 24 * hourMs;
    const makeRow = (
      serverId: string,
      taskId: string,
      status: string,
      opts: { startedAt?: number | null; endedAt?: number | null; createdAt: number; updatedAt: number },
    ) => {
      memDb.summaries.set(`${serverId}\u0000${taskId}`, {
        server_id: serverId,
        task_id: taskId,
        project_name: 'imcodes',
        brain_session: 'deck_cd_brain',
        brain_label: 'cd',
        title: taskId,
        status,
        flags_json: '[]',
        round: 1,
        checklist_total: 1,
        checklist_implemented: status === 'done' ? 1 : 0,
        checklist_audited: status === 'done' ? 1 : 0,
        executor_label: null,
        auditor_label: null,
        auditor: null,
        live_summary: null,
        is_terminal: status === 'done' || status === 'cancelled',
        needs_attention: false,
        created_at: opts.createdAt,
        updated_at: opts.updatedAt,
        started_at: opts.startedAt ?? null,
        ended_at: opts.endedAt ?? null,
      });
    };

    // srv-a: 1 in 24h (60s), 1 in 48h (120s), 1 in 1w (180s), 1 in 1m (240s), 1 >30d (ignored), 1 cancelled (ignored)
    makeRow('srv-a', 't_24h', 'done', { createdAt: now - 2 * hourMs, startedAt: now - hourMs - 60_000, endedAt: now - hourMs, updatedAt: now - hourMs });
    makeRow('srv-a', 't_48h', 'done', { createdAt: now - 30 * hourMs - 120_000, updatedAt: now - 30 * hourMs });
    makeRow('srv-a', 't_1w', 'done', { createdAt: now - 5 * dayMs - 180_000, startedAt: now - 5 * dayMs - 180_000, endedAt: now - 5 * dayMs, updatedAt: now - 5 * dayMs });
    makeRow('srv-a', 't_1m', 'done', { createdAt: now - 20 * dayMs - 240_000, startedAt: now - 20 * dayMs - 240_000, endedAt: now - 20 * dayMs, updatedAt: now - 20 * dayMs });
    makeRow('srv-a', 't_too_old', 'done', { createdAt: now - 35 * dayMs - 300_000, startedAt: now - 35 * dayMs - 300_000, endedAt: now - 35 * dayMs, updatedAt: now - 35 * dayMs });
    makeRow('srv-a', 't_cancelled', 'cancelled', { createdAt: now - hourMs, startedAt: now - hourMs, endedAt: now - 10_000, updatedAt: now - 10_000 });
    // srv-b: 1 in 24h (120s) to verify muted server filtering
    makeRow('srv-b', 't_srv_b_24h', 'done', { createdAt: now - hourMs, startedAt: now - 200_000, endedAt: now - 80_000, updatedAt: now - 80_000 });

    const snapAll = await listGlobalTaskSnapshotForUser(db, 'user-a');
    // Terminal card window stays 48h (excludes t_1w and t_1m cards)
    expect(snapAll.tasks.map((t) => t.taskId)).toContain('t_24h');
    expect(snapAll.tasks.map((t) => t.taskId)).toContain('t_48h');
    expect(snapAll.tasks.map((t) => t.taskId)).not.toContain('t_1w');
    expect(snapAll.tasks.map((t) => t.taskId)).not.toContain('t_1m');
    expect(snapAll.stats).toEqual({
      h24: { completedCount: 1, avgDurationMs: 60_000 },
      h48: { completedCount: 2, avgDurationMs: 90_000 },
      w1: { completedCount: 3, avgDurationMs: 120_000 },
      m1: { completedCount: 4, avgDurationMs: 150_000 },
    });

    // Muting srv-a zeros stats
    const snapMuted = await listGlobalTaskSnapshotForUser(db, 'user-a', ['srv-a']);
    expect(snapMuted.stats).toEqual({
      h24: { completedCount: 0, avgDurationMs: null },
      h48: { completedCount: 0, avgDurationMs: null },
      w1: { completedCount: 0, avgDurationMs: null },
      m1: { completedCount: 0, avgDurationMs: null },
    });
  });

  it('persists executorModel/auditorModel, preserves them on partial updates, and clears auditorModel for __none__', async () => {
    const now = Date.now();
    const initial = await upsertGlobalTaskSummary(db, {
      serverId: 'srv-a',
      taskId: 'tsk_models_db',
      projectName: 'imcodes',
      brainSession: 'deck_proj_brain',
      title: 'Model persistence',
      status: 'working',
      executorModel: 'claude-opus-4-6-high',
      auditorModel: 'gpt-6.2-sol',
      auditor: 'deck_sub_aud',
      createdAt: now - 5_000,
      updatedAt: now - 4_000,
    });
    expect(initial?.executorModel).toBe('claude-opus-4-6-high');
    expect(initial?.auditorModel).toBe('gpt-6.2-sol');

    // Backward-compatible partial update omitting model fields keeps stored models
    const partial = await upsertGlobalTaskSummary(db, {
      serverId: 'srv-a',
      taskId: 'tsk_models_db',
      status: 'in_audit',
      updatedAt: now - 2_000,
    });
    expect(partial?.executorModel).toBe('claude-opus-4-6-high');
    expect(partial?.auditorModel).toBe('gpt-6.2-sol');

    // Switching to auditor=__none__ clears any stale/sent auditorModel
    const cleared = await upsertGlobalTaskSummary(db, {
      serverId: 'srv-a',
      taskId: 'tsk_models_db',
      status: 'working',
      auditor: '__none__',
      auditorModel: '__none__',
      updatedAt: now - 1_000,
    });
    expect(cleared?.executorModel).toBe('claude-opus-4-6-high');
    expect(cleared?.auditorModel).toBeUndefined();
  });

  it('persists compact lastAudit via last_audit_json, preserves on partial updates, clears on null, and reloads on PG notify envelope', async () => {
    const now = Date.now();
    const audit = {
      verb: 'REWORK' as const,
      round: 4,
      counts: { p0: 3, p1: 1, p2: 0, p3: 0, p4: 0 },
      blocking: ['P0'],
      blockingCount: 3,
      findingsCount: 4,
      summary: '3 P0 defects need fixes.',
    };

    const saved = await upsertGlobalTaskSummary(db, {
      serverId: 'srv-a',
      taskId: 'tsk_audit_db',
      projectName: 'imcodes',
      brainSession: 'deck_proj_brain',
      title: 'Audit persistence',
      status: 'rework',
      round: 4,
      lastAudit: audit,
      createdAt: now - 5_000,
      updatedAt: now - 4_000,
    });
    expect(saved?.lastAudit).toEqual(audit);

    // Partial update (e.g. /close or non-verdict event with lastAudit omitted) preserves lastAudit
    const partial = await upsertGlobalTaskSummary(db, {
      serverId: 'srv-a',
      taskId: 'tsk_audit_db',
      status: 'working',
      updatedAt: now - 3_000,
    });
    expect(partial?.lastAudit).toEqual(audit);

    // Snapshot reload reads persisted lastAudit
    const snap = await listGlobalTaskSnapshotForUser(db, 'user-a');
    expect(snap.tasks.find((t) => t.taskId === 'tsk_audit_db')?.lastAudit).toEqual(audit);

    // PG notify envelope carries IDs only and handleNotifyPayload re-fetches full row with lastAudit
    const testHub = new GlobalTaskHub();
    await testHub.notifyTaskUpdated(db, 'srv-a', 'tsk_audit_db', saved!);
    const notifyPayload = memDb.pgNotifies.at(-1)!.payload;
    expect(Buffer.byteLength(notifyPayload, 'utf8')).toBeLessThan(200);
    expect(JSON.parse(notifyPayload)).toMatchObject({ kind: 'task', serverId: 'srv-a', taskId: 'tsk_audit_db' });
    await testHub.stop();

    // Explicit null (e.g. NEXT_ROUND or fleet snapshot without verdict) clears lastAudit
    const cleared = await upsertGlobalTaskSummary(db, {
      serverId: 'srv-a',
      taskId: 'tsk_audit_db',
      status: 'working',
      lastAudit: null,
      updatedAt: now - 1_000,
    });
    expect(cleared?.lastAudit).toBeUndefined();
  });

  it('ignores rejected/held PASS events and unapplied NEXT_ROUND in bridge ingest while honoring applied PASS, fleet_snapshot, and applied NEXT_ROUND', async () => {
    const bridge = new WsBridge('srv-a') as unknown as {
      db: Database;
      ingestGlobalTaskFleetSnapshot(db: Database, msg: Record<string, unknown>): Promise<void>;
      ingestGlobalTaskFrame(db: Database, msg: Record<string, unknown>): Promise<void>;
    };
    bridge.db = db;

    const reworkAudit = {
      verb: 'REWORK' as const,
      round: 2,
      counts: { p0: 1, p1: 0, p2: 0, p3: 0, p4: 0 },
      blocking: ['P0'],
      blockingCount: 1,
      findingsCount: 1,
      summary: 'One P0 remains in R2.',
    };

    // 1. Seed applied R2 REWORK via event
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: 1000,
        payload: {
          taskId: 'tsk_bridge_consistency',
          projectName: 'imcodes',
          title: 'Bridge Verdict Consistency',
          verb: 'REWORK',
          effect: 'verdict',
          toStatus: 'rework',
          round: 2,
          lastAudit: reworkAudit,
        },
      },
    });
    let row = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_bridge_consistency');
    expect(row?.lastAudit).toEqual(reworkAudit);

    // 2. Rejected / held PASS event (effect=verdict_held or effect=recorded, or verdictJudgement=inconsistent) MUST NOT overwrite lastAudit or liveSummary
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: 2000,
        payload: {
          taskId: 'tsk_bridge_consistency',
          verb: 'PASS',
          effect: 'verdict_held',
          verdictJudgement: 'inconsistent',
          toStatus: 'in_audit',
          round: 3,
          noticeText: 'Bogus held PASS text',
          lastAudit: { ...reworkAudit, verb: 'PASS', round: 3, blockingCount: 0, counts: { p0: 0, p1: 0, p2: 0, p3: 0, p4: 0 } },
        },
      },
    });
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: 2100,
        payload: {
          taskId: 'tsk_bridge_consistency',
          verb: 'PASS',
          effect: 'recorded',
          toStatus: 'in_audit',
          round: 3,
          noticeText: 'Unauthorized PASS marker recorded only',
        },
      },
    });
    row = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_bridge_consistency');
    expect(row?.status).toBe('in_audit');
    expect(row?.lastAudit).toEqual(reworkAudit);
    expect(row?.liveSummary).toBe('One P0 remains in R2.');

    // 3. Unapplied NEXT_ROUND (effect=recorded) MUST NOT clear lastAudit
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: 2200,
        payload: {
          taskId: 'tsk_bridge_consistency',
          verb: 'NEXT_ROUND',
          effect: 'recorded',
          toStatus: 'in_audit',
          round: 3,
          lastAudit: null,
        },
      },
    });
    row = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_bridge_consistency');
    expect(row?.lastAudit).toEqual(reworkAudit);

    // 4. Legacy daemon bare PASS without payload.lastAudit MUST NOT fabricate Passed
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: 2300,
        payload: {
          taskId: 'tsk_legacy_bare',
          projectName: 'imcodes',
          title: 'Legacy Bare Event',
          verb: 'PASS',
          effect: 'verdict',
          toStatus: 'passed',
          round: 1,
          noticeText: 'Legacy daemon plain PASS summary.',
        },
      },
    });
    const legacyRow = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_legacy_bare');
    expect(legacyRow?.lastAudit).toBeUndefined();
    expect(legacyRow?.liveSummary).toBe('Legacy daemon plain PASS summary.');

    // 5. Applied PASS event + matching fleet_snapshot update consistently to Passed
    const passAudit = {
      verb: 'PASS' as const,
      round: 3,
      counts: { p0: 0, p1: 0, p2: 0, p3: 0, p4: 0 },
      blocking: ['P0'],
      blockingCount: 0,
      findingsCount: 0,
      summary: 'Clean R3 PASS.',
    };
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: 3000,
        payload: {
          taskId: 'tsk_bridge_consistency',
          verb: 'PASS',
          effect: 'verdict',
          verdictJudgement: 'consistent',
          toStatus: 'passed',
          round: 3,
          lastAudit: passAudit,
        },
      },
    });
    row = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_bridge_consistency');
    expect(row?.status).toBe('passed');
    expect(row?.lastAudit).toEqual(passAudit);

    // 6. Applied NEXT_ROUND (effect=next_round, lastAudit=null) clears both lastAudit and stale audit liveSummary (so old PASS text does not resurrect)
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: 4000,
        payload: {
          taskId: 'tsk_bridge_consistency',
          verb: 'NEXT_ROUND',
          effect: 'next_round',
          toStatus: 'working',
          round: 3,
          lastAudit: null,
        },
      },
    });
    row = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_bridge_consistency');
    expect(row?.status).toBe('working');
    expect(row?.lastAudit).toBeUndefined();
    expect(row?.liveSummary).toBeUndefined();

    // 6b. Real blocker (blockedNote) stays visible across reopened / NEXT_ROUND / fleet_snapshot without resurrecting old PASS text
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: 4100,
        payload: {
          taskId: 'tsk_bridge_consistency',
          verb: 'PASS',
          effect: 'verdict',
          verdictJudgement: 'consistent',
          toStatus: 'passed',
          round: 3,
          lastAudit: passAudit,
        },
      },
    });
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: 4200,
        payload: {
          taskId: 'tsk_bridge_consistency',
          verb: 'WORKING',
          effect: 'reopened',
          toStatus: 'working',
          round: 3,
          flags: ['blocked'],
          blockedNote: 'SSH target unreachable on port 2222',
          lastAudit: null,
        },
      },
    });
    row = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_bridge_consistency');
    expect(row?.lastAudit).toBeUndefined();
    expect(row?.liveSummary).toBe('SSH target unreachable on port 2222');

    // fleet_snapshot without verdict or blocker clears stale liveSummary
    await bridge.ingestGlobalTaskFleetSnapshot(db, {
      type: GLOBAL_TASK_FLEET_SNAPSHOT_MSG,
      pairs: [
        {
          taskId: 'tsk_bridge_consistency',
          brain: 'deck_proj_brain',
          projectName: 'imcodes',
          title: 'Bridge Verdict Consistency',
          status: 'working',
          flags: [],
          round: 3,
          checklist: { total: 1, implemented: 1, audited: 0 },
          createdAt: 1000,
          updatedAt: 4500,
        },
      ],
    });
    row = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_bridge_consistency');
    expect(row?.lastAudit).toBeUndefined();
    expect(row?.liveSummary).toBeUndefined();

    await bridge.ingestGlobalTaskFleetSnapshot(db, {
      type: GLOBAL_TASK_FLEET_SNAPSHOT_MSG,
      pairs: [
        {
          taskId: 'tsk_bridge_consistency',
          brain: 'deck_proj_brain',
          projectName: 'imcodes',
          title: 'Bridge Verdict Consistency',
          status: 'rework',
          flags: [],
          round: 4,
          checklist: { total: 1, implemented: 1, audited: 0 },
          lastAudit: { ...reworkAudit, round: 4, summary: 'R4 rework from fleet.' },
          createdAt: 1000,
          updatedAt: 5000,
        },
      ],
    });
    row = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_bridge_consistency');
    expect(row?.lastAudit?.round).toBe(4);
    expect(row?.lastAudit?.summary).toBe('R4 rework from fleet.');
  });

  it('persists, preserves across partial updates, and clears scheduling dependencies across bridge ingestion paths', async () => {
    const db = memDb.asDatabase();
    const bridge = new WsBridge('srv-a', 'user-a');

    // 1. Timeline queued event with projectPairScheduling envelope persists scheduling & dependencyTitles
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: 2000,
        payload: {
          taskId: 'tsk_bridge_sched',
          title: 'Dependent rollout',
          toStatus: 'queued',
          round: 0,
          scheduling: {
            epoch: 1,
            manual: false,
            dependsOn: [],
            since: 2000,
            writer: 'brain',
            dependencyCount: 1,
            details: {
              brief: {
                dependsOn: ['tsk_up_1'],
                note: 'Waiting for migration pair',
                dependencyTitles: {
                  tsk_up_1: 'Run DB schema migration',
                },
              },
            },
          },
        },
      },
    });

    let row = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_bridge_sched');
    expect(row?.status).toBe('queued');
    expect(row?.scheduling).toEqual({
      dependsOn: ['tsk_up_1'],
      dependencyTitles: { tsk_up_1: 'Run DB schema migration' },
      note: 'Waiting for migration pair',
    });

    // 2. Partial queued timeline event without scheduling preserves stored scheduling_json
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: 2500,
        payload: {
          taskId: 'tsk_bridge_sched',
          verb: 'CHECK',
          toStatus: 'queued',
          round: 0,
        },
      },
    });

    row = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_bridge_sched');
    expect(row?.scheduling).toEqual({
      dependsOn: ['tsk_up_1'],
      dependencyTitles: { tsk_up_1: 'Run DB schema migration' },
      note: 'Waiting for migration pair',
    });

    // 3. Console task extractor also parses scheduling on queued/paused pairs
    const consoleInput = (bridge as unknown as {
      extractSummaryInputFromConsoleTask: (task: Record<string, unknown>, scope?: Record<string, unknown>) => unknown;
    }).extractSummaryInputFromConsoleTask({
      taskId: 'tsk_console_paused',
      title: 'Console paused pair',
      pair: {
        status: 'paused',
        brain: 'deck_proj_brain',
        flags: [],
        round: 1,
        scheduling: {
          manual: true,
          dependsOn: ['tsk_up_2'],
          dependencyTitles: { tsk_up_2: 'Warm cache' },
          note: 'Paused during canary',
        },
        createdAt: 1000,
        updatedAt: 3000,
      },
    }, { projectName: 'imcodes' }) as Parameters<typeof upsertGlobalTaskSummary>[1];

    await upsertGlobalTaskSummary(db, consoleInput);
    const pausedRow = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_console_paused');
    expect(pausedRow?.scheduling).toEqual({
      manual: true,
      dependsOn: ['tsk_up_2'],
      dependencyTitles: { tsk_up_2: 'Warm cache' },
      note: 'Paused during canary',
    });

    // 4. Transition to working via timeline event or fleet_snapshot without scheduling clears it
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: 3500,
        payload: {
          taskId: 'tsk_bridge_sched',
          verb: 'STARTED',
          toStatus: 'working',
          round: 1,
        },
      },
    });
    row = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_bridge_sched');
    expect(row?.status).toBe('working');
    expect(row?.scheduling).toBeUndefined();

    // 5. Authoritative fleet_snapshot clears stale scheduling on queued pair when omitted (legacy daemon/unblocked)
    await bridge.ingestGlobalTaskFleetSnapshot(db, {
      type: GLOBAL_TASK_FLEET_SNAPSHOT_MSG,
      pairs: [
        {
          taskId: 'tsk_console_paused',
          brain: 'deck_proj_brain',
          projectName: 'imcodes',
          title: 'Console paused pair',
          status: 'queued',
          flags: [],
          round: 1,
          checklist: { total: 0, implemented: 0, audited: 0 },
          createdAt: 1000,
          updatedAt: 4000,
        },
      ],
    });
    const unblockedRow = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_console_paused');
    expect(unblockedRow?.status).toBe('queued');
    expect(unblockedRow?.scheduling).toBeUndefined();

    // 6. Snapshot endpoint / query preserves scheduling on waiting pairs
    await bridge.ingestGlobalTaskFleetSnapshot(db, {
      type: GLOBAL_TASK_FLEET_SNAPSHOT_MSG,
      pairs: [
        {
          taskId: 'tsk_console_paused',
          brain: 'deck_proj_brain',
          projectName: 'imcodes',
          title: 'Console paused pair',
          status: 'queued',
          flags: [],
          round: 1,
          checklist: { total: 0, implemented: 0, audited: 0 },
          scheduling: {
            dependsOn: ['tsk_bridge_sched'],
            dependencyTitles: { tsk_bridge_sched: 'Dependent rollout' },
          },
          createdAt: 1000,
          updatedAt: 4500,
        },
      ],
    });
    const snapshot = await listGlobalTaskSnapshotForUser(db, 'user-a');
    expect(snapshot.tasks.find((t) => t.taskId === 'tsk_console_paused')?.scheduling).toEqual({
      dependsOn: ['tsk_bridge_sched'],
      dependencyTitles: { tsk_bridge_sched: 'Dependent rollout' },
    });

    // 7. Orthogonal PAUSE/RESUME on an active `working` pair (fromStatus='working', toStatus='working')
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: 5000,
        payload: {
          taskId: 'tsk_working_pause',
          title: 'Active implementation paused mid-work',
          verb: 'PAUSE',
          effect: 'scheduled',
          fromStatus: 'working',
          toStatus: 'working',
          round: 1,
          scheduling: {
            epoch: 2,
            manual: true,
            dependsOn: [],
            since: 5000,
            writer: 'deck_proj_brain',
            note: 'Holding working pair for dependency decision',
            dependencyCount: 0,
            details: {
              brief: {
                dependsOn: [],
                note: 'Holding working pair for dependency decision',
              },
            },
          },
        },
      },
    });

    let workingPaused = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_working_pause');
    expect(workingPaused?.status).toBe('working');
    expect(workingPaused?.scheduling).toEqual({
      manual: true,
      note: 'Holding working pair for dependency decision',
    });
    expect((await listGlobalTaskSnapshotForUser(db, 'user-a')).tasks.find((t) => t.taskId === 'tsk_working_pause')?.scheduling).toEqual({
      manual: true,
      note: 'Holding working pair for dependency decision',
    });

    // Partial non-execution event (CHECK) without scheduling preserves active pause on `working`
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: 5200,
        payload: {
          taskId: 'tsk_working_pause',
          verb: 'CHECK',
          toStatus: 'working',
          round: 1,
        },
      },
    });
    workingPaused = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_working_pause');
    expect(workingPaused?.scheduling?.manual).toBe(true);

    // RESUME event (`manual: false, dependsOn: []` even carrying leftover `note`) clears scheduling
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: 5500,
        payload: {
          taskId: 'tsk_working_pause',
          verb: 'RESUME',
          effect: 'recorded',
          fromStatus: 'working',
          toStatus: 'working',
          round: 1,
          scheduling: {
            epoch: 3,
            manual: false,
            dependsOn: [],
            resumePending: true,
            since: 5500,
            writer: 'deck_proj_brain',
            dependencyCount: 0,
            details: {
              brief: {
                dependsOn: [],
                note: 'Stale note should not survive empty wait',
              },
            },
          },
        },
      },
    });
    workingPaused = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_working_pause');
    expect(workingPaused?.status).toBe('working');
    expect(workingPaused?.scheduling).toBeUndefined();

    // Pause again via `in_audit` + fleet_snapshot, then clear via authoritative fleet_snapshot without scheduling
    await bridge.ingestGlobalTaskFleetSnapshot(db, {
      type: GLOBAL_TASK_FLEET_SNAPSHOT_MSG,
      pairs: [
        {
          taskId: 'tsk_working_pause',
          brain: 'deck_proj_brain',
          projectName: 'imcodes',
          title: 'Active implementation paused mid-work',
          status: 'in_audit',
          flags: [],
          round: 2,
          checklist: { total: 1, implemented: 1, audited: 0 },
          scheduling: {
            dependsOn: ['tsk_bridge_sched'],
            dependencyTitles: { tsk_bridge_sched: 'Dependent rollout' },
          },
          createdAt: 4900,
          updatedAt: 6000,
        },
      ],
    });
    expect((await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_working_pause'))?.scheduling).toEqual({
      dependsOn: ['tsk_bridge_sched'],
      dependencyTitles: { tsk_bridge_sched: 'Dependent rollout' },
    });

    await bridge.ingestGlobalTaskFleetSnapshot(db, {
      type: GLOBAL_TASK_FLEET_SNAPSHOT_MSG,
      pairs: [
        {
          taskId: 'tsk_working_pause',
          brain: 'deck_proj_brain',
          projectName: 'imcodes',
          title: 'Active implementation paused mid-work',
          status: 'in_audit',
          flags: [],
          round: 2,
          checklist: { total: 1, implemented: 1, audited: 0 },
          createdAt: 4900,
          updatedAt: 6500,
        },
      ],
    });
    expect((await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_working_pause'))?.scheduling).toBeUndefined();

    // 8. Aged-out done dependency (outside 2d/50-row terminal window) keeps completedDepIds status fallback while terminal window stays bounded
    const now = Date.now();
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-a',
      taskId: 'tsk_aged_done_a',
      projectName: 'imcodes',
      brainSession: 'deck_proj_brain',
      title: 'Aged Done Upstream A',
      status: 'done',
      createdAt: now - (5 * 24 * 60 * 60 * 1000),
      updatedAt: now - (5 * 24 * 60 * 60 * 1000),
    });
    // Force aged terminal row in summaries directly (beyond 2-day sync window) to simulate natural expiration from snapshot window
    memDb.summaries.set('srv-a\u0000tsk_aged_done_a', {
      server_id: 'srv-a',
      task_id: 'tsk_aged_done_a',
      project_name: 'imcodes',
      brain_session: 'deck_proj_brain',
      brain_label: 'Project Brain',
      title: 'Aged Done Upstream A',
      status: 'done',
      flags_json: '[]',
      round: 1,
      checklist_total: 1,
      checklist_implemented: 1,
      checklist_audited: 1,
      executor_label: null,
      auditor_label: null,
      executor_model: null,
      auditor_model: null,
      auditor: null,
      live_summary: null,
      last_audit_json: null,
      scheduling_json: null,
      is_terminal: true,
      needs_attention: false,
      started_at: now - (5 * 24 * 60 * 60 * 1000),
      ended_at: now - (5 * 24 * 60 * 60 * 1000),
      created_at: now - (5 * 24 * 60 * 60 * 1000),
      updated_at: now - (5 * 24 * 60 * 60 * 1000),
    });
    await bridge.ingestGlobalTaskFleetSnapshot(db, {
      type: GLOBAL_TASK_FLEET_SNAPSHOT_MSG,
      pairs: [
        {
          taskId: 'tsk_pending_b',
          brain: 'deck_proj_brain',
          projectName: 'imcodes',
          title: 'Active Upstream B',
          status: 'working',
          flags: [],
          round: 1,
          checklist: { total: 0, implemented: 0, audited: 0 },
          createdAt: now - 10_000,
          updatedAt: now - 5_000,
        },
        {
          taskId: 'tsk_child_waiting_aged',
          brain: 'deck_proj_brain',
          projectName: 'imcodes',
          title: 'Long-waiting downstream child',
          status: 'queued',
          flags: [],
          round: 0,
          checklist: { total: 0, implemented: 0, audited: 0 },
          scheduling: {
            dependsOn: ['tsk_aged_done_a', 'tsk_pending_b'],
            // Omit completedDepIds here to also exercise server-side fallback from global_task_pair_summaries
            dependencyTitles: {
              tsk_aged_done_a: 'Aged Done Upstream A',
              tsk_pending_b: 'Active Upstream B',
            },
          },
          createdAt: now - 9_000,
          updatedAt: now - 1_000,
        },
      ],
    });

    const agedSnapshot = await listGlobalTaskSnapshotForUser(db, 'user-a');
    expect(agedSnapshot.tasks.find((t) => t.taskId === 'tsk_aged_done_a')).toBeUndefined();
    expect(agedSnapshot.tasks.find((t) => t.taskId === 'tsk_child_waiting_aged')?.scheduling).toEqual({
      dependsOn: ['tsk_aged_done_a', 'tsk_pending_b'],
      completedDepIds: ['tsk_aged_done_a'],
      dependencyTitles: {
        tsk_aged_done_a: 'Aged Done Upstream A',
        tsk_pending_b: 'Active Upstream B',
      },
    });

    // Single-task read + PG notify UPSERT after a live child update (compatible old daemon without completedDepIds)
    // must keep completedDepIds=['tsk_aged_done_a'] consistent with snapshot!
    const receivedFrames: GlobalTaskServerFrame[] = [];
    const hub = new GlobalTaskHub();
    const subscriberWs = {
      readyState: WebSocket.OPEN,
      send: vi.fn((data: string) => { receivedFrames.push(JSON.parse(data)); }),
      on: vi.fn(),
      once: vi.fn(),
      close: vi.fn(),
    } as unknown as WebSocket;
    await hub.handleConnection(subscriberWs, 'user-a', db);
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: now + 100,
        payload: {
          taskId: 'tsk_child_waiting_aged',
          title: 'Long-waiting downstream child (renamed)',
          verb: 'CHECK',
          toStatus: 'queued',
          round: 0,
        },
      },
    });
    await hub.handleNotifyPayload(
      JSON.stringify({ kind: 'task', serverId: 'srv-a', taskId: 'tsk_child_waiting_aged', ts: now + 100 }),
      db,
    );
    const singleRow = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_child_waiting_aged');
    expect(singleRow?.title).toBe('Long-waiting downstream child (renamed)');
    expect(singleRow?.scheduling?.completedDepIds).toEqual(['tsk_aged_done_a']);
    const upsertFrame = receivedFrames.find(
      (f): f is Extract<GlobalTaskServerFrame, { type: typeof GLOBAL_TASK_MODE_MSG.UPSERT }> =>
        f.type === GLOBAL_TASK_MODE_MSG.UPSERT && f.task.taskId === 'tsk_child_waiting_aged',
    );
    expect(upsertFrame?.task.title).toBe('Long-waiting downstream child (renamed)');
    expect(upsertFrame?.task.scheduling).toEqual({
      dependsOn: ['tsk_aged_done_a', 'tsk_pending_b'],
      completedDepIds: ['tsk_aged_done_a'],
      dependencyTitles: {
        tsk_aged_done_a: 'Aged Done Upstream A',
        tsk_pending_b: 'Active Upstream B',
      },
    });

    // Genuine RESUME/clear on the child still clears scheduling cleanly
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: now + 200,
        payload: {
          taskId: 'tsk_child_waiting_aged',
          verb: 'RESUME',
          toStatus: 'working',
          round: 1,
        },
      },
    });
    await hub.handleNotifyPayload(
      JSON.stringify({ kind: 'task', serverId: 'srv-a', taskId: 'tsk_child_waiting_aged', ts: now + 200 }),
      db,
    );
    const clearedUpsert = [...receivedFrames]
      .reverse()
      .find((f): f is Extract<GlobalTaskServerFrame, { type: typeof GLOBAL_TASK_MODE_MSG.UPSERT }> =>
        f.type === GLOBAL_TASK_MODE_MSG.UPSERT && f.task.taskId === 'tsk_child_waiting_aged');
    expect(clearedUpsert?.task.status).toBe('working');
    expect(clearedUpsert?.task.scheduling).toBeUndefined();
    await hub.stop();
  });

  it('overwrites stale 2/4 or 0/3 checklist counts immediately when a PASS/DONE TASK_PAIR_TIMELINE_EVENT arrives with payload.checklist', async () => {
    const bridge = WsBridge.get('srv-a') as unknown as {
      db: Database | null;
      ingestGlobalTaskFrame(db: Database, msg: Record<string, unknown>): Promise<void>;
    };
    bridge.db = db;

    const now = Date.now();
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-a',
      taskId: 'tsk_live_checklist_sync',
      projectName: 'imcodes',
      brainSession: 'deck_proj_brain',
      title: 'Sync checklist from timeline event',
      status: 'in_audit',
      flags: [],
      round: 1,
      checklist: { total: 4, implemented: 2, audited: 1 },
      createdAt: now - 5_000,
      updatedAt: now,
    });

    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: now,
        payload: {
          taskId: 'tsk_live_checklist_sync',
          verb: 'PASS',
          toStatus: 'passed',
          round: 1,
          checklist: { total: 4, implemented: 4, audited: 4 },
        },
      },
    });
    const afterPass = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_live_checklist_sync');
    expect(afterPass?.status).toBe('passed');
    expect(afterPass?.checklist).toEqual({ total: 4, implemented: 4, audited: 4 });

    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-a',
      taskId: 'tsk_no_auditor_stale',
      projectName: 'imcodes',
      brainSession: 'deck_proj_brain',
      title: 'No auditor live checklist sync',
      status: 'working',
      flags: [],
      round: 0,
      auditor: 'none',
      checklist: { total: 3, implemented: 0, audited: 0 },
      createdAt: now - 5_000,
      updatedAt: now + 10,
    });
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: now + 20,
        payload: {
          taskId: 'tsk_no_auditor_stale',
          verb: 'DONE',
          toStatus: 'done',
          auditor: 'none',
          round: 0,
          checklist: { total: 3, implemented: 3, audited: 0 },
        },
      },
    });
    const afterDone = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_no_auditor_stale');
    expect(afterDone?.status).toBe('done');
    expect(afterDone?.checklist).toEqual({ total: 3, implemented: 3, audited: 0 });
  });

  it('zeroes checklist when explicit empty {0,0,0} arrives via BRIEF_UPDATED or fleet_snapshot, while legacy partial events preserve and older timestamps never regress', async () => {
    const bridge = WsBridge.get('srv-a') as unknown as {
      db: Database | null;
      ingestGlobalTaskFleetSnapshot(db: Database, msg: Record<string, unknown>): Promise<void>;
      ingestGlobalTaskFrame(db: Database, msg: Record<string, unknown>): Promise<void>;
    };
    bridge.db = db;

    // Seed active task with 3 items at ts=200
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: 200,
        payload: {
          taskId: 'tsk_zero_clear',
          title: 'Zero checklist clear',
          verb: 'CHECK',
          toStatus: 'working',
          round: 0,
          checklist: { total: 3, implemented: 1, audited: 0 },
        },
      },
    });
    expect((await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_zero_clear'))?.checklist)
      .toEqual({ total: 3, implemented: 1, audited: 0 });

    // Explicit BRIEF_UPDATED removing all checklist items ({0,0,0}) at ts=201 MUST reset to 0/0/0
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: 201,
        payload: {
          taskId: 'tsk_zero_clear',
          verb: 'BRIEF_UPDATED',
          toStatus: 'working',
          round: 0,
          checklist: { total: 0, implemented: 0, audited: 0 },
        },
      },
    });
    expect((await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_zero_clear'))?.checklist)
      .toEqual({ total: 0, implemented: 0, audited: 0 });

    // Re-add 2 items at ts=202
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: 202,
        payload: {
          taskId: 'tsk_zero_clear',
          verb: 'BRIEF_UPDATED',
          toStatus: 'working',
          round: 0,
          checklist: { total: 2, implemented: 0, audited: 0 },
        },
      },
    });
    expect((await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_zero_clear'))?.checklist)
      .toEqual({ total: 2, implemented: 0, audited: 0 });

    // Legacy/partial event omitting checklist (or missing audited) at ts=203 MUST preserve {2,0,0}
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: 203,
        payload: {
          taskId: 'tsk_zero_clear',
          verb: 'WORKING',
          toStatus: 'working',
          round: 0,
        },
      },
    });
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: 203,
        payload: {
          taskId: 'tsk_zero_clear',
          verb: 'WORKING',
          toStatus: 'working',
          round: 0,
          checklist: { total: 0 },
        },
      },
    });
    expect((await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_zero_clear'))?.checklist)
      .toEqual({ total: 2, implemented: 0, audited: 0 });

    // Stale older event (ts=199) with explicit {0,0,0} or {5,5,5} MUST NOT roll back newer state
    await bridge.ingestGlobalTaskFrame(db, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: 199,
        payload: {
          taskId: 'tsk_zero_clear',
          verb: 'BRIEF_UPDATED',
          toStatus: 'working',
          round: 0,
          checklist: { total: 0, implemented: 0, audited: 0 },
        },
      },
    });
    expect((await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_zero_clear'))?.checklist)
      .toEqual({ total: 2, implemented: 0, audited: 0 });

    // Explicit fleet_snapshot with {0,0,0} at ts=204 resets to {0,0,0}
    await bridge.ingestGlobalTaskFleetSnapshot(db, {
      type: GLOBAL_TASK_FLEET_SNAPSHOT_MSG,
      pairs: [
        {
          taskId: 'tsk_zero_clear',
          brain: 'deck_proj_brain',
          projectName: 'imcodes',
          title: 'Zero checklist clear',
          status: 'done',
          flags: [],
          round: 0,
          checklist: { total: 0, implemented: 0, audited: 0 },
          createdAt: 100,
          updatedAt: 204,
        },
      ],
    });
    expect((await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_zero_clear'))?.checklist)
      .toEqual({ total: 0, implemented: 0, audited: 0 });
  });

  it('serializes same-millisecond concurrent WsBridge task_pair.event frames so delayed CHECKLIST_AUTO_TICK cannot overwrite later PASS/DONE', async () => {
    const subscriberFrames: GlobalTaskServerFrame[] = [];
    const hub = globalTaskHub;
    const subscriberWs = {
      readyState: WebSocket.OPEN,
      send: vi.fn((data: string) => { subscriberFrames.push(JSON.parse(data)); }),
      on: vi.fn(),
      once: vi.fn(),
      close: vi.fn(),
    } as unknown as WebSocket;
    await hub.handleConnection(subscriberWs, 'user-a', db);

    const bridge = WsBridge.get('srv-a') as unknown as {
      db: Database | null;
      ingestGlobalTaskFrame(db: Database, msg: Record<string, unknown>): Promise<void>;
    };
    bridge.db = db;

    // Delay only the first DB read for tsk_same_ms_race so without bridge serialization
    // the second frame (PASS 4/4/4 at ts=300) would finish before the first (4/4/2 at ts=300)
    // and then get overwritten back down to 4/4/2!
    let releaseFirstRead!: () => void;
    const firstReadGate = new Promise<void>((resolve) => { releaseFirstRead = resolve; });
    let hitCount = 0;
    const origQueryOne = db.queryOne.bind(db);
    const wrappedDb: Database = {
      ...db,
      queryOne: async <T>(sql: string, params?: unknown[]) => {
        if (sql.includes('FROM global_task_pair_summaries') && params?.[1] === 'tsk_same_ms_race') {
          hitCount += 1;
          if (hitCount === 1) {
            await firstReadGate;
          }
        }
        return origQueryOne<T>(sql, params);
      },
      query: db.query.bind(db),
      execute: db.execute.bind(db),
    };

    const sameTs = 300;
    const pTick = bridge.ingestGlobalTaskFrame(wrappedDb, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: sameTs,
        payload: {
          taskId: 'tsk_same_ms_race',
          title: 'Same ms race',
          verb: 'CHECKLIST_AUTO_TICK',
          toStatus: 'passed',
          round: 1,
          checklist: { total: 4, implemented: 4, audited: 2 },
        },
      },
    });
    const pPass = bridge.ingestGlobalTaskFrame(wrappedDb, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: sameTs,
        payload: {
          taskId: 'tsk_same_ms_race',
          title: 'Same ms race',
          verb: 'PASS',
          toStatus: 'passed',
          round: 1,
          checklist: { total: 4, implemented: 4, audited: 4 },
        },
      },
    });
    const pDone = bridge.ingestGlobalTaskFrame(wrappedDb, {
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'task_pair.event',
        sessionId: 'deck_proj_brain',
        ts: sameTs,
        payload: {
          taskId: 'tsk_same_ms_race',
          title: 'Same ms race',
          verb: 'DONE',
          toStatus: 'done',
          round: 1,
          checklist: { total: 4, implemented: 4, audited: 4 },
        },
      },
    });

    // Yield once so pTick enters the delayed queryOne; pPass and pDone must wait in queue.
    await new Promise((r) => setTimeout(r, 15));
    expect(hitCount).toBe(1);
    releaseFirstRead();
    await Promise.all([pTick, pPass, pDone]);

    const finalRow = await getGlobalTaskSummaryForServerTask(db, 'srv-a', 'tsk_same_ms_race');
    expect(finalRow?.status).toBe('done');
    expect(finalRow?.checklist).toEqual({ total: 4, implemented: 4, audited: 4 });
    const upserts = subscriberFrames.filter(
      (f): f is Extract<GlobalTaskServerFrame, { type: typeof GLOBAL_TASK_MODE_MSG.UPSERT }> =>
        f.type === GLOBAL_TASK_MODE_MSG.UPSERT && f.task.taskId === 'tsk_same_ms_race',
    );
    expect(upserts.at(-1)?.task.status).toBe('done');
    expect(upserts.at(-1)?.task.checklist).toEqual({ total: 4, implemented: 4, audited: 4 });
  });

  it('serializes GlobalTaskHub.handleNotifyPayload per (serverId, taskId) under delayed recipient ACL checks and preserves legitimate rework/zero transitions', async () => {
    const hub = new GlobalTaskHub();
    const sentFrames: GlobalTaskServerFrame[] = [];
    const subscriberWs = {
      readyState: WebSocket.OPEN,
      send: vi.fn((data: string) => { sentFrames.push(JSON.parse(data)); }),
      on: vi.fn(),
      once: vi.fn(),
      close: vi.fn(),
    } as unknown as WebSocket;

    await hub.handleConnection(subscriberWs, 'user-a', db);
    sentFrames.length = 0;

    // Seed intermediate row: passed with 4/4 impl, 2/4 audit at same ms ts=300
    const sameTs = 300;
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-a',
      taskId: 'tsk_pg_notify_order',
      projectName: 'imcodes',
      brainSession: 'deck_proj_brain',
      title: 'PG NOTIFY ordered task',
      status: 'passed',
      flags: [],
      round: 1,
      checklist: { total: 4, implemented: 4, audited: 2 },
      createdAt: 100,
      updatedAt: sameTs,
    });

    // Gate the first ACL resolution inside broadcastTaskUpsert so without per-task queue
    // notification #1 (passed 4/4/2) would resolve after notification #2 (done 4/4/4) and emit out of order!
    const hubInternal = hub as unknown as {
      collectAuthorizedRecipients(serverId: string, active: boolean, sessionName: string, subset?: ReadonlySet<unknown>): Promise<unknown[]>;
    };
    const origCollect = hubInternal.collectAuthorizedRecipients.bind(hub);
    let releaseFirstAcl!: () => void;
    const firstAclGate = new Promise<void>((resolve) => { releaseFirstAcl = resolve; });
    let aclCalls = 0;
    hubInternal.collectAuthorizedRecipients = async (serverId, active, sessionName, subset) => {
      aclCalls += 1;
      if (aclCalls === 1) {
        await firstAclGate;
      }
      return origCollect(serverId, active, sessionName, subset);
    };

    const payload = JSON.stringify({
      kind: 'task',
      serverId: 'srv-a',
      taskId: 'tsk_pg_notify_order',
      ts: sameTs,
    });

    // Fire PG notification #1 (reads DB while row is passed 4/4/2 and blocks in ACL check)
    const p1 = hub.handleNotifyPayload(payload, db);
    await new Promise((r) => setTimeout(r, 15));
    expect(aclCalls).toBe(1);

    // Meanwhile DB advances at the exact same ts=300 to done 4/4/4 and PG notifications #2 & #3 arrive
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-a',
      taskId: 'tsk_pg_notify_order',
      status: 'done',
      checklist: { total: 4, implemented: 4, audited: 4 },
      updatedAt: sameTs,
    });
    const p2 = hub.handleNotifyPayload(payload, db);

    // Release first ACL check -> p1 broadcasts first (4/4/2), then p2 reads latest DB row (done 4/4/4) and broadcasts last!
    releaseFirstAcl();
    await Promise.all([p1, p2]);

    const taskUpserts = sentFrames.filter(
      (f): f is Extract<GlobalTaskServerFrame, { type: typeof GLOBAL_TASK_MODE_MSG.UPSERT }> =>
        f.type === GLOBAL_TASK_MODE_MSG.UPSERT && f.task.taskId === 'tsk_pg_notify_order',
    );
    expect(taskUpserts.map((u) => [u.task.status, u.task.checklist.audited, u.task.updatedAt])).toEqual([
      ['passed', 2, sameTs],
      ['done', 4, sameTs],
    ]);

    // Legitimate regression / REWORK uncheck & zero-count BRIEF_UPDATED are NOT swallowed by monotonic count checks
    sentFrames.length = 0;
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-a',
      taskId: 'tsk_pg_notify_order',
      status: 'rework',
      checklist: { total: 4, implemented: 2, audited: 1 },
      updatedAt: sameTs + 1,
    });
    await hub.handleNotifyPayload(payload, db);

    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-a',
      taskId: 'tsk_pg_notify_order',
      status: 'working',
      checklist: { total: 0, implemented: 0, audited: 0 },
      updatedAt: sameTs + 2,
    });
    await hub.handleNotifyPayload(payload, db);

    const uncheckUpserts = sentFrames.filter(
      (f): f is Extract<GlobalTaskServerFrame, { type: typeof GLOBAL_TASK_MODE_MSG.UPSERT }> =>
        f.type === GLOBAL_TASK_MODE_MSG.UPSERT && f.task.taskId === 'tsk_pg_notify_order',
    );
    expect(uncheckUpserts.map((u) => [u.task.status, u.task.checklist])).toEqual([
      ['rework', { total: 4, implemented: 2, audited: 1 }],
      ['working', { total: 0, implemented: 0, audited: 0 }],
    ]);

    await hub.stop();
  });

  it('defines idempotent 151_global_task_pair_checklist_items.sql, persists/bounds checklist_items_json, and keeps PG NOTIFY <= 4000 bytes', async () => {
    const migrationSql = readFileSync(
      fileURLToPath(new URL('../src/db/migrations/151_global_task_pair_checklist_items.sql', import.meta.url)),
      'utf8',
    );
    expect(migrationSql).toContain('ALTER TABLE global_task_pair_summaries');
    expect(migrationSql).toContain('ADD COLUMN IF NOT EXISTS checklist_items_json TEXT');
    expect(migrationSql).toContain('ADD COLUMN IF NOT EXISTS rework_count INTEGER;');
    expect(migrationSql).toContain('ADD COLUMN IF NOT EXISTS audit_history_json TEXT');

    const memDb = new InMemoryGlobalTaskDb();
    memDb.servers.set('srv-chk', {
      id: 'srv-chk',
      user_id: 'user-a',
      team_id: null,
      name: 'ChecklistBox',
      token_hash: 'h',
      last_heartbeat_at: Date.now(),
      status: 'online',
      daemon_version: '0.1.0',
      bound_with_key_id: null,
      created_at: 1,
    });
    const db = memDb.asDatabase();

    // 1. Legacy row without checklistItems gracefully returns undefined checklistItems:
    await upsertGlobalTaskSummary(db, {
      serverId: 'srv-chk',
      taskId: 'tsk_legacy',
      projectName: 'proj',
      brainSession: 'deck_proj_brain',
      status: 'working',
      checklist: { total: 2, implemented: 1, audited: 0 },
      updatedAt: 100,
    });
    const legacyRow = await getGlobalTaskSummaryForServerTask(db, 'srv-chk', 'tsk_legacy');
    expect(legacyRow?.checklist).toEqual({ total: 2, implemented: 1, audited: 0 });
    expect(legacyRow?.checklistItems).toBeUndefined();

    // 2. Oversized checklistItems array (50 items x 200 chars with newlines) is capped to 20 items & 60 single-line chars:
    const bigItems = Array.from({ length: 50 }, (_, idx) => ({
      n: idx + 1,
      text: `Item ${idx + 1}\n${'z'.repeat(200)}`,
      impl: idx < 10,
      aud: idx < 3,
    }));
    const bigHistory = Array.from({ length: 12 }, (_, idx) => ({
      round: idx + 1,
      verb: (idx === 11 ? 'PASS' : 'REWORK') as 'PASS' | 'REWORK',
      p0: Math.max(0, 11 - idx),
      p1: idx % 3,
    }));
    const saved = await upsertGlobalTaskSummary(db, {
      serverId: 'srv-chk',
      taskId: 'tsk_bounded',
      projectName: 'proj',
      brainSession: 'deck_proj_brain',
      status: 'in_audit',
      checklist: { total: 50, implemented: 10, audited: 3 },
      checklistItems: bigItems,
      reworkCount: 11,
      auditHistory: bigHistory,
      updatedAt: 200,
    });
    expect(saved?.reworkCount).toBe(11);
    expect(saved?.auditHistory).toHaveLength(8);
    expect(saved?.auditHistory?.[0]).toEqual({ round: 5, verb: 'REWORK', p0: 7, p1: 1 });
    expect(saved?.auditHistory?.[7]).toEqual({ round: 12, verb: 'PASS', p0: 0, p1: 2 });
    expect(saved?.checklistItems).toHaveLength(20);
    for (const item of saved?.checklistItems ?? []) {
      expect(Array.from(item.text).length).toBeLessThanOrEqual(60);
      expect(item.text).not.toMatch(/[\r\n]/);
    }

    // 3. Snapshot returns persisted checklistItems/reworkCount/auditHistory, and PG NOTIFY payload strictly obeys GLOBAL_TASK_PG_NOTIFY_MAX_BYTES:
    const snapshot = await listGlobalTaskSnapshotForUser(db, 'user-a');
    const snapTask = snapshot.tasks.find((t) => t.taskId === 'tsk_bounded');
    expect(snapTask?.checklistItems).toHaveLength(20);
    expect(snapTask?.reworkCount).toBe(11);
    expect(snapTask?.auditHistory).toHaveLength(8);

    await globalTaskHub.notifyTaskUpdated(db, 'srv-chk', 'tsk_bounded', saved ?? undefined);
    expect(memDb.pgNotifies.length).toBeGreaterThanOrEqual(1);
    for (const n of memDb.pgNotifies) {
      expect(n.channel).toBe(GLOBAL_TASK_NOTIFY_CHANNEL);
      expect(Buffer.byteLength(n.payload, 'utf8')).toBeLessThanOrEqual(GLOBAL_TASK_PG_NOTIFY_MAX_BYTES);
    }
  });

  it('persists session state transitions with IS DISTINCT FROM dedup, overlays live WsBridge state in snapshots, and relays brain_state across pods', async () => {
    memDb.sessions.push({
      id: 's3',
      server_id: 'srv-a',
      name: 'deck_beta_brain',
      project_name: 'beta',
      role: 'brain',
      agent_type: 'codex-sdk',
      agent_version: null,
      project_dir: '/repo-beta',
      state: 'running',
      label: 'Beta Brain',
      runtime_type: 'transport',
      provider_id: null,
      provider_session_id: null,
      description: null,
      created_at: 30,
    });

    // 1. Batch state update persists only distinct states and deduplicates repeated values
    const firstChanged = await updateSessionStatesBatch(db, 'srv-a', [
      { name: 'deck_proj_brain', state: 'idle' }, // already idle
      { name: 'deck_beta_brain', state: 'idle' }, // running -> idle
      { name: 'deck_missing_brain', state: 'idle' }, // nonexistent row
    ]);
    expect(firstChanged).toEqual(['deck_beta_brain']);
    expect(memDb.sessions.find((s) => s.name === 'deck_beta_brain')?.state).toBe('idle');

    // Second identical single update is a strict no-op
    expect(await updateSessionState(db, 'srv-a', 'deck_beta_brain', 'idle')).toBe(false);
    expect(await updateSessionState(db, 'srv-a', 'deck_beta_brain', 'running')).toBe(true);
    expect(memDb.sessions.find((s) => s.name === 'deck_beta_brain')?.state).toBe('running');

    // Snapshot reflects persisted PG state, then overlays live same-pod WsBridge state when online
    const snapFromDb = await listGlobalTaskSnapshotForUser(db, 'user-a');
    expect(snapFromDb.brains.find((b) => b.sessionName === 'deck_beta_brain')?.state).toBe('running');

    const srvId = 'srv-a';
    const bridge = WsBridge.get(srvId);
    const daemonWs = {
      readyState: WebSocket.OPEN,
      send: vi.fn(),
      close: vi.fn(),
      on: vi.fn(),
      off: vi.fn(),
      once: vi.fn(),
      removeListener: vi.fn(),
    };
    try {
      (bridge as unknown as {
        authenticated: boolean;
        daemonWs: unknown;
        daemonNodeRole: string | null;
        daemonClaimState: string;
        hasActiveMainSessionSnapshot: boolean;
        activeMainSessions: Map<string, { name: string; project: string; role: string; state: string }>;
      }).authenticated = true;
      (bridge as unknown as { daemonWs: unknown }).daemonWs = daemonWs;
      (bridge as unknown as { daemonNodeRole: string | null }).daemonNodeRole = 'full';
      (bridge as unknown as { daemonClaimState: string }).daemonClaimState = 'bound';
      (bridge as unknown as { hasActiveMainSessionSnapshot: boolean }).hasActiveMainSessionSnapshot = true;
      (bridge as unknown as { activeMainSessions: Map<string, { name: string; project: string; role: string; state: string }> })
        .activeMainSessions.set('deck_beta_brain', {
          name: 'deck_beta_brain',
          project: 'beta',
          role: 'brain',
          state: 'idle',
        });

      const snapOnlineOverlay = await listGlobalTaskSnapshotForUser(db, 'user-a');
      expect(snapOnlineOverlay.brains.find((b) => b.sessionName === 'deck_beta_brain')?.state).toBe('idle');

      // When server is offline in DB, do NOT overlay stale pod memory
      const srvA = memDb.servers.get('srv-a')!;
      srvA.status = 'offline';
      const snapOffline = await listGlobalTaskSnapshotForUser(db, 'user-a');
      expect(snapOffline.brains.find((b) => b.sessionName === 'deck_beta_brain')?.state).toBe('running');
      srvA.status = 'online';

      // 2. notifyBrainState emits bounded PG NOTIFY and cross-pod handleNotifyPayload broadcasts BRAIN_STATE
      const jwtSecret = 'test-secret-key-at-least-32-bytes-long!';
      const pod1 = new GlobalTaskHub();
      (pod1 as unknown as { pgListening: boolean }).pgListening = true;
      const env = {
        DATABASE_URL: undefined,
        JWT_SIGNING_KEY: jwtSecret,
        DB: db,
        BOT_ENCRYPTION_KEY: jwtSecret,
        SERVER_URL: 'http://127.0.0.1',
        ALLOWED_ORIGINS: 'http://127.0.0.1',
        NODE_ENV: 'test',
      } as unknown as Env;
      const app = buildApp(env);
      const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }) as unknown as import('node:http').Server;
      setupWebSocketUpgrade(server, env);
      if (!server.listening) {
        await new Promise<void>((resolve) => server.once('listening', resolve));
      }
      const port = (server.address() as { port: number }).port;
      const cookieA = signJwt({ sub: 'user-a', type: ACCOUNT_SESSION_JWT_TYPE }, jwtSecret, 3600);
      const csrf = 'csrf-token-brain-state';
      const ticketRes = await fetch(`http://127.0.0.1:${port}${GLOBAL_TASK_TICKET_PATH}`, {
        method: 'POST',
        headers: {
          Origin: 'http://127.0.0.1',
          Cookie: `${COOKIE_SESSION}=${cookieA}; ${COOKIE_CSRF}=${csrf}`,
          [HEADER_CSRF]: csrf,
        },
      });
      expect(ticketRes.status).toBe(200);
      const { ticket } = await ticketRes.json() as { ticket: string };
      const clientWs = new WebSocket(`ws://127.0.0.1:${port}${GLOBAL_TASK_WS_PATH}?ticket=${encodeURIComponent(ticket)}`, {
        origin: 'http://127.0.0.1',
      });
      try {
        await nextWsMessage(clientWs, (f) => f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT);
        memDb.pgNotifies.length = 0;

        await pod1.notifyBrainState(db, {
          serverId: 'srv-a',
          sessionName: 'deck_beta_brain',
          state: 'idle',
          ts: 123456,
        });
        expect(memDb.pgNotifies).toHaveLength(1);
        expect(memDb.pgNotifies[0]!.channel).toBe(GLOBAL_TASK_NOTIFY_CHANNEL);
        expect(Buffer.byteLength(memDb.pgNotifies[0]!.payload, 'utf8')).toBeLessThanOrEqual(GLOBAL_TASK_PG_NOTIFY_MAX_BYTES);

        const framePromise = nextWsMessage(clientWs, (f) => f.type === GLOBAL_TASK_MODE_MSG.BRAIN_STATE);
        await (globalTaskHub as unknown as { handleNotifyPayload: (raw: string) => Promise<void> }).handleNotifyPayload(
          memDb.pgNotifies[0]!.payload,
        );
        const frame = await framePromise;
        expect(frame).toEqual({
          type: GLOBAL_TASK_MODE_MSG.BRAIN_STATE,
          serverId: 'srv-a',
          sessionName: 'deck_beta_brain',
          state: 'idle',
          ts: 123456,
        });
      } finally {
        clientWs.close();
        await pod1.stop();
        await globalTaskHub.stop();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      (bridge as unknown as { daemonWs: unknown; authenticated: boolean; activeMainSessions: Map<string, unknown> }).daemonWs = null;
      (bridge as unknown as { authenticated: boolean }).authenticated = false;
      (bridge as unknown as { activeMainSessions: Map<string, unknown> }).activeMainSessions.clear();
    }
  });

  it('notifyAskAnswerResolved bounds 10KB answers for PG NOTIFY and isolates private and org_oversight recipients', async () => {
    const hub = new GlobalTaskHub();
    (hub as unknown as { pgListening: boolean }).pgListening = true;

    const ownerSent: GlobalTaskServerFrame[] = [];
    const sharedSent: GlobalTaskServerFrame[] = [];
    const oversightSent: GlobalTaskServerFrame[] = [];
    const makeSocket = (bucket: GlobalTaskServerFrame[]) => ({
      readyState: WebSocket.OPEN,
      send: (raw: string) => { bucket.push(JSON.parse(raw) as GlobalTaskServerFrame); },
      close: vi.fn(),
    });

    const clients = (hub as unknown as { clients: Map<unknown, unknown> }).clients;
    const ownerWs = makeSocket(ownerSent);
    const sharedWs = makeSocket(sharedSent);
    const oversightWs = makeSocket(oversightSent);
    clients.set(ownerWs, {
      ws: ownerWs,
      connId: 'c-owner',
      userId: 'user-owner',
      db,
      sessionEpoch: 0,
      invalidationEpoch: 0,
      effectiveAclGeneration: 1,
      latestAclSeq: 1,
      snapshotSeq: 1,
      filterRevision: 0,
      publishedFilterRevision: 0,
      hasReceivedFilter: true,
      inFlightSnapshot: null,
      initialSnapshotSent: true,
      accessByServer: new Map([['srv-a', { scope: 'full', accessScope: 'owner', shareRole: 'owner' }]]),
      publishedAccessByServer: new Map([['srv-a', { scope: 'full', accessScope: 'owner', shareRole: 'owner' }]]),
      mutedServerIds: new Set<string>(),
      mutedProjectKeys: new Set<string>(),
      expiryTimer: null,
      docSubs: new Map(),
      docSubSeq: new Map(),
      docSubMutations: new Map(),
    });
    clients.set(sharedWs, {
      ws: sharedWs,
      connId: 'c-shared',
      userId: 'user-shared',
      db,
      sessionEpoch: 0,
      invalidationEpoch: 0,
      effectiveAclGeneration: 1,
      latestAclSeq: 1,
      snapshotSeq: 1,
      filterRevision: 0,
      publishedFilterRevision: 0,
      hasReceivedFilter: true,
      inFlightSnapshot: null,
      initialSnapshotSent: true,
      accessByServer: new Map([['srv-a', { scope: 'sessions', accessScope: 'session_share', shareRole: 'participant', allowedBrainSessions: new Set(['deck_pub_brain']), sessionRoles: new Map([['deck_pub_brain', 'participant']]) }]]),
      publishedAccessByServer: new Map([['srv-a', { scope: 'sessions', accessScope: 'session_share', shareRole: 'participant', allowedBrainSessions: new Set(['deck_pub_brain']), sessionRoles: new Map([['deck_pub_brain', 'participant']]) }]]),
      mutedServerIds: new Set<string>(),
      mutedProjectKeys: new Set<string>(),
      expiryTimer: null,
      docSubs: new Map(),
      docSubSeq: new Map(),
      docSubMutations: new Map(),
    });
    clients.set(oversightWs, {
      ws: oversightWs,
      connId: 'c-oversight',
      userId: 'user-oversight',
      db,
      sessionEpoch: 0,
      invalidationEpoch: 0,
      effectiveAclGeneration: 1,
      latestAclSeq: 1,
      snapshotSeq: 1,
      filterRevision: 0,
      publishedFilterRevision: 0,
      hasReceivedFilter: true,
      inFlightSnapshot: null,
      initialSnapshotSent: true,
      accessByServer: new Map([['srv-a', { scope: 'full', accessScope: 'org_oversight', shareRole: 'viewer' }]]),
      publishedAccessByServer: new Map([['srv-a', { scope: 'full', accessScope: 'org_oversight', shareRole: 'viewer' }]]),
      mutedServerIds: new Set<string>(),
      mutedProjectKeys: new Set<string>(),
      expiryTimer: null,
      docSubs: new Map(),
      docSubSeq: new Map(),
      docSubMutations: new Map(),
    });

    const spyUserAccess = vi.spyOn(hub as unknown as {
      collectAuthorizedRecipients: (...args: unknown[]) => Promise<unknown[]>;
      canDeliverVerifiedRecipient: (...args: unknown[]) => boolean;
    }, 'collectAuthorizedRecipients').mockResolvedValue([
      { sub: clients.get(ownerWs), entry: { scope: 'full', accessScope: 'owner', shareRole: 'owner' }, epochKey: '0', invalidationEpoch: 0, effectiveAclGeneration: 1, earliestExpiresAt: null },
      { sub: clients.get(sharedWs), entry: { scope: 'sessions', accessScope: 'session_share', shareRole: 'participant', directSharedBrainSessions: new Set(['deck_pub_brain']), sessionRoles: new Map([['deck_pub_brain', 'participant']]) }, epochKey: '0', invalidationEpoch: 0, effectiveAclGeneration: 1, earliestExpiresAt: null },
      { sub: clients.get(oversightWs), entry: { scope: 'full', accessScope: 'org_oversight', shareRole: 'viewer' }, epochKey: '0', invalidationEpoch: 0, effectiveAclGeneration: 1, earliestExpiresAt: null },
    ]);
    const spyCanDeliver = vi.spyOn(hub as unknown as {
      canDeliverVerifiedRecipient: (...args: unknown[]) => boolean;
    }, 'canDeliverVerifiedRecipient').mockReturnValue(true);

    // Ensure loadUserAccess returns active owner when verifying isPrivate broadcast.
    const origQueryOne = db.queryOne;
    (db as { queryOne: typeof db.queryOne }).queryOne = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM users') && params?.[0] === 'user-owner') {
        return { id: 'user-owner', status: 'active', role: 'user', disabled_at: null, deleted_at: null, subscription_expires_at: null, force_reauth_at: null };
      }
      return origQueryOne(sql, params);
    });

    try {
      // 1. Oversized 10KB answer omits `answer` entirely in PG NOTIFY (never emits a truncated answer)
      //    while keeping all locating metadata intact and strictly <= GLOBAL_TASK_PG_NOTIFY_MAX_BYTES.
      memDb.pgNotifies.length = 0;
      const hugeAnswer = '答'.repeat(4000); // > 12KB UTF-8
      await hub.notifyAskAnswerResolved(db, {
        serverId: 'srv-a',
        ownerUserId: 'user-owner',
        isPrivate: false,
        item: {
          sessionName: 'deck_pub_brain',
          toolUseId: 'toolu_big_1',
          eventId: 'evt_big_1',
          answer: hugeAnswer,
          disposition: 'answered',
          resolvedAt: 9999,
        },
      });
      expect(memDb.pgNotifies).toHaveLength(1);
      expect(memDb.pgNotifies[0]!.channel).toBe(GLOBAL_TASK_NOTIFY_CHANNEL);
      expect(Buffer.byteLength(memDb.pgNotifies[0]!.payload, 'utf8')).toBeLessThanOrEqual(GLOBAL_TASK_PG_NOTIFY_MAX_BYTES);
      const parsedNotify = JSON.parse(memDb.pgNotifies[0]!.payload) as { item: Record<string, unknown> };
      expect('answer' in parsedNotify.item).toBe(false);

      // Replaying via handleNotifyPayload reaches owner + direct session_share, NEVER org_oversight without direct share.
      await hub.handleNotifyPayload(memDb.pgNotifies[0]!.payload, db);
      expect(ownerSent).toHaveLength(1);
      expect(sharedSent).toHaveLength(1);
      expect(oversightSent).toHaveLength(0);
      expect(ownerSent[0]).toMatchObject({
        type: ASK_ANSWER_RESOLVED_MSG,
        serverId: 'srv-a',
        sessionName: 'deck_pub_brain',
        toolUseId: 'toolu_big_1',
        eventId: 'evt_big_1',
        disposition: 'answered',
        resolvedAt: 9999,
      });
      expect('answer' in (ownerSent[0] as unknown as Record<string, unknown>)).toBe(false);

      // 2. isPrivate=true delivers ONLY to owner, never shared or org_oversight.
      ownerSent.length = 0;
      sharedSent.length = 0;
      oversightSent.length = 0;
      memDb.pgNotifies.length = 0;
      await hub.notifyAskAnswerResolved(db, {
        serverId: 'srv-a',
        ownerUserId: 'user-owner',
        isPrivate: true,
        item: {
          sessionName: 'deck_priv_brain',
          toolUseId: 'toolu_priv_1',
          eventId: 'evt_priv_1',
          disposition: 'answered',
          resolvedAt: 10000,
        },
      });
      expect(memDb.pgNotifies).toHaveLength(1);
      await hub.handleNotifyPayload(memDb.pgNotifies[0]!.payload, db);
      expect(ownerSent).toHaveLength(1);
      expect(sharedSent).toHaveLength(0);
      expect(oversightSent).toHaveLength(0);
    } finally {
      spyUserAccess.mockRestore();
      spyCanDeliver.mockRestore();
      (db as { queryOne: typeof db.queryOne }).queryOne = origQueryOne;
      await hub.stop();
    }
  });
});
