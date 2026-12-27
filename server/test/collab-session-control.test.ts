import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { sha256Hex } from '../src/security/crypto.js';
import { WsBridge } from '../src/ws/bridge.js';
import { filterShareDaemonMessage } from '../src/ws/share-policy.js';
import { DaemonPodRebalancer } from '../src/ws/daemon-pod-rebalance.js';
import {
  collabRoutes,
  handleCollabRpcOnPod,
  withCollabPodRuntimeForTests,
} from '../src/routes/collab.js';
import {
  SESSION_CONTROL_COLLAB_PATHS,
  SESSION_CONTROL_RPC_MSG,
  SESSION_CREATE_ERROR,
  SESSION_RENAME_CLIENT_TIMEOUT_MS,
  SESSION_RENAME_COMMIT_DRAIN_MS,
  SESSION_RENAME_COMMIT_LOCK_TIMEOUT_MS,
  SESSION_RENAME_COMMIT_STATEMENT_TIMEOUT_MS,
  SESSION_RENAME_RPC_TIMEOUT_MS,
} from '../../shared/session-mcp-control.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { SUBSESSION_SYNC_BATCH_MSG } from '../../shared/scale-limits.js';
import { COLLAB_ERRORS } from '../../shared/cross-server-collab.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import { activeUserAnswer } from './helpers/user-status.js';

interface ServerRow {
  id: string;
  user_id: string;
  team_id: string | null;
  name: string;
  token_hash: string;
  node_role: string | null;
  revoked_at: number | null;
  status: string;
  last_heartbeat_at: number | null;
}

interface SessionRow {
  server_id: string;
  name: string;
  label: string | null;
  state: string;
  project_name: string;
  project_dir: string;
  role: string;
  agent_type: string;
  updated_at: number;
}

interface SubSessionRow {
  server_id: string;
  id: string;
  parent_session: string | null;
  label: string | null;
  closed_at: number | null;
  updated_at: number;
}

interface MachineGroupRow {
  server_id: string;
  team_id: string;
}

interface TeamMemberRow {
  team_id: string;
  user_id: string;
  role: 'owner' | 'admin' | 'member';
}

interface ShareRow {
  id: string;
  server_id: string;
  session_name: string | null;
  sub_session_id: string | null;
  target_kind: 'server' | 'main' | 'subsession';
  role: 'viewer' | 'participant';
  target_user_id: string;
  created_by: string;
  created_at: number;
  updated_at: number;
  revoked_at: number | null;
  expires_at: number | null;
}

interface RpcRow {
  id: string;
  target_server_id: string;
  kind: string;
  request_json: string;
  response_json: string | null;
  status: string;
  expires_at: number;
  completed_at: number | null;
}

function makeTestEnv() {
  const now = Date.now();
  const servers: ServerRow[] = [
    { id: 'srv-a', user_id: 'owner-1', team_id: null, name: 'alpha', token_hash: sha256Hex('tok-a'), node_role: NODE_ROLE.HOST, revoked_at: null, status: 'online', last_heartbeat_at: now },
    { id: 'srv-b', user_id: 'owner-1', team_id: null, name: 'beta', token_hash: sha256Hex('tok-b'), node_role: NODE_ROLE.HOST, revoked_at: null, status: 'online', last_heartbeat_at: now },
    { id: 'srv-dup', user_id: 'owner-1', team_id: null, name: 'alpha', token_hash: sha256Hex('tok-dup'), node_role: NODE_ROLE.HOST, revoked_at: null, status: 'online', last_heartbeat_at: now },
    { id: 'srv-ctrl', user_id: 'owner-1', team_id: null, name: 'ctrl', token_hash: sha256Hex('tok-c'), node_role: NODE_ROLE.CONTROLLED, revoked_at: null, status: 'online', last_heartbeat_at: now },
    { id: 'srv-other', user_id: 'owner-2', team_id: null, name: 'other', token_hash: sha256Hex('tok-o'), node_role: NODE_ROLE.HOST, revoked_at: null, status: 'online', last_heartbeat_at: now },
    { id: 'srv-admin', user_id: 'owner-2', team_id: 'team-1', name: 'admin-host', token_hash: sha256Hex('tok-ad'), node_role: NODE_ROLE.HOST, revoked_at: null, status: 'online', last_heartbeat_at: now },
    { id: 'srv-part', user_id: 'owner-2', team_id: null, name: 'part-host', token_hash: sha256Hex('tok-p'), node_role: NODE_ROLE.HOST, revoked_at: null, status: 'online', last_heartbeat_at: now },
    { id: 'srv-sub', user_id: 'owner-2', team_id: null, name: 'sub-host', token_hash: sha256Hex('tok-s'), node_role: NODE_ROLE.HOST, revoked_at: null, status: 'online', last_heartbeat_at: now },
    { id: 'srv-view', user_id: 'owner-2', team_id: null, name: 'view-host', token_hash: sha256Hex('tok-v'), node_role: NODE_ROLE.HOST, revoked_at: null, status: 'online', last_heartbeat_at: now },
    { id: 'srv-tab', user_id: 'owner-2', team_id: null, name: 'tab-host', token_hash: sha256Hex('tok-t'), node_role: NODE_ROLE.HOST, revoked_at: null, status: 'online', last_heartbeat_at: now },
  ];
  const sessions: SessionRow[] = [
    { server_id: 'srv-a', name: 'deck_proj_brain', label: 'old-a', state: 'idle', project_name: 'proj', project_dir: '/repo', role: 'brain', agent_type: 'claude-code-sdk', updated_at: 1 },
    { server_id: 'srv-b', name: 'deck_proj_brain', label: 'old-b', state: 'idle', project_name: 'proj', project_dir: '/repo', role: 'brain', agent_type: 'claude-code-sdk', updated_at: 1 },
    { server_id: 'srv-dup', name: 'deck_proj_brain', label: 'old-dup', state: 'idle', project_name: 'proj', project_dir: '/repo', role: 'brain', agent_type: 'claude-code-sdk', updated_at: 1 },
    { server_id: 'srv-b', name: 'deck_stopped_brain', label: 'dead', state: 'stopped', project_name: 'stopped', project_dir: '/repo', role: 'brain', agent_type: 'claude-code-sdk', updated_at: 1 },
    { server_id: 'srv-admin', name: 'deck_proj_brain', label: 'old-admin', state: 'idle', project_name: 'proj', project_dir: '/repo', role: 'brain', agent_type: 'claude-code-sdk', updated_at: 1 },
    { server_id: 'srv-part', name: 'deck_proj_brain', label: 'old-part', state: 'idle', project_name: 'proj', project_dir: '/repo', role: 'brain', agent_type: 'claude-code-sdk', updated_at: 1 },
    { server_id: 'srv-view', name: 'deck_proj_brain', label: 'old-view', state: 'idle', project_name: 'proj', project_dir: '/repo', role: 'brain', agent_type: 'claude-code-sdk', updated_at: 1 },
    { server_id: 'srv-tab', name: 'deck_proj_brain', label: 'old-tab', state: 'idle', project_name: 'proj', project_dir: '/repo', role: 'brain', agent_type: 'claude-code-sdk', updated_at: 1 },
  ];
  const subSessions: SubSessionRow[] = [
    { server_id: 'srv-b', id: 'w1', parent_session: 'deck_proj_brain', label: 'old-sub', closed_at: null, updated_at: 1 },
    { server_id: 'srv-b', id: 'closed1', parent_session: 'deck_proj_brain', label: 'old-closed', closed_at: now - 1000, updated_at: 1 },
    { server_id: 'srv-sub', id: 'only1', parent_session: 'deck_proj_brain', label: 'old-only1', closed_at: null, updated_at: 1 },
    { server_id: 'srv-sub', id: 'sib2', parent_session: 'deck_proj_brain', label: 'old-sib2', closed_at: null, updated_at: 1 },
    { server_id: 'srv-sub', id: 'view3', parent_session: 'deck_proj_brain', label: 'old-view3', closed_at: null, updated_at: 1 },
  ];
  const machineGroups: MachineGroupRow[] = [
    { server_id: 'srv-admin', team_id: 'team-1' },
  ];
  const teamMembers: TeamMemberRow[] = [
    { team_id: 'team-1', user_id: 'owner-1', role: 'admin' },
  ];
  const shares: ShareRow[] = [
    { id: 'sh-part', server_id: 'srv-part', session_name: null, sub_session_id: null, target_kind: 'server', role: 'participant', target_user_id: 'owner-1', created_by: 'owner-2', created_at: now, updated_at: now, revoked_at: null, expires_at: null },
    { id: 'sh-view', server_id: 'srv-view', session_name: null, sub_session_id: null, target_kind: 'server', role: 'viewer', target_user_id: 'owner-1', created_by: 'owner-2', created_at: now, updated_at: now, revoked_at: null, expires_at: null },
    { id: 'sh-tab', server_id: 'srv-tab', session_name: 'deck_proj_brain', sub_session_id: null, target_kind: 'main', role: 'participant', target_user_id: 'owner-1', created_by: 'owner-2', created_at: now, updated_at: now, revoked_at: null, expires_at: null },
    { id: 'sh-sub-only', server_id: 'srv-sub', session_name: null, sub_session_id: 'only1', target_kind: 'subsession', role: 'participant', target_user_id: 'owner-1', created_by: 'owner-2', created_at: now, updated_at: now, revoked_at: null, expires_at: null },
    { id: 'sh-sub-view', server_id: 'srv-sub', session_name: null, sub_session_id: 'view3', target_kind: 'subsession', role: 'viewer', target_user_id: 'owner-1', created_by: 'owner-2', created_at: now, updated_at: now, revoked_at: null, expires_at: null },
  ];
  const rpcs = new Map<string, RpcRow>();

  const queryImpl = async (sql: string, params: unknown[] = []): Promise<unknown[]> => {
    const s = sql.replace(/\s+/g, ' ').trim();
    const userAns = activeUserAnswer(s);
    if (userAns !== undefined) return [userAns];
    if (s.includes('SELECT EXISTS') && s.includes('FROM sub_sessions')) {
      return [{ exists: subSessions.some((r) => r.server_id === params[0] && r.id === params[1] && r.closed_at == null) }];
    }
    if (s.includes('SELECT EXISTS') && s.includes('FROM servers')) {
      return [{ exists: servers.some((r) => r.id === params[0]) }];
    }
    if (s.includes('FROM servers') && s.includes('LOWER(name) = LOWER($1)')) {
      const needle = String(params[0]).toLowerCase();
      return servers.filter((r) => r.revoked_at == null && r.name.toLowerCase() === needle);
    }
    if (s.includes('FROM servers') && s.includes('owner_status') && s.includes('actor_status')) {
      const row = servers.find((r) => r.id === params[0]);
      if (!row) return [];
      return [{ ...row, owner_status: 'active', actor_status: 'active' }];
    }
    if (s.includes('FROM servers') && s.includes('token_hash = $1')) {
      return servers.filter((r) => r.token_hash === params[0]).map((r) => ({ ...r, owner_status: 'active' }));
    }
    if (s.includes('FROM servers') && s.includes('WHERE id = $1')) {
      return servers.filter((r) => r.id === params[0] && (s.includes('revoked_at IS NULL') ? r.revoked_at == null : true));
    }
    if (s.includes('FROM servers')) {
      return servers.filter((r) => r.revoked_at == null);
    }
    if (s.includes('FROM machine_groups mg') && s.includes('JOIN team_members tm')) {
      const [serverId, userId] = params as [string, string];
      const groups = machineGroups.filter((mg) => mg.server_id === serverId).map((mg) => mg.team_id);
      return teamMembers
        .filter((tm) => tm.user_id === userId && groups.includes(tm.team_id))
        .map((tm) => ({ role: tm.role }));
    }
    if (s.includes('UNION ALL') && s.includes('FROM server_shares')) {
      const [, userId] = params as [number, string];
      return shares.filter((sh) => sh.revoked_at == null && sh.target_user_id === userId);
    }
    if (s.includes('FROM server_shares')) {
      const [, userId, serverId] = params as [number, string, string];
      return shares.filter((sh) => sh.target_kind === 'server' && sh.revoked_at == null && sh.target_user_id === userId && sh.server_id === serverId);
    }
    if (s.includes('FROM session_shares')) {
      const [, userId, serverId, sessionName] = params as [number, string, string, string];
      return shares.filter((sh) => sh.target_kind === 'main' && sh.revoked_at == null && sh.target_user_id === userId && sh.server_id === serverId && sh.session_name === sessionName);
    }
    if (s.includes('FROM sub_session_shares')) {
      const [, userId, serverId, subId] = params as [number, string, string, string];
      return shares.filter((sh) => sh.target_kind === 'subsession' && sh.revoked_at == null && sh.target_user_id === userId && sh.server_id === serverId && sh.sub_session_id === subId);
    }
    if (s.startsWith('SELECT * FROM sessions WHERE server_id = $1 AND name = $2')) {
      return sessions.filter((r) => r.server_id === params[0] && r.name === params[1]);
    }
    if (s.startsWith('UPDATE sessions SET label = $1')) {
      const row = sessions.find((r) => r.server_id === params[2] && r.name === params[3]);
      if (row) { row.label = params[0] as string | null; row.updated_at = Number(params[1]); }
      return [];
    }
    if (s.includes('INSERT INTO sub_sessions')) {
      const [id, serverId, , , , label] = params as [string, string, string, string | null, string | null, string | null];
      const existing = subSessions.find((r) => r.id === id && r.server_id === serverId);
      if (existing) {
        // Mirror PostgreSQL COALESCE(EXCLUDED.label, sub_sessions.label)
        if (label != null) existing.label = label;
        existing.updated_at = Date.now();
        return [{ ...existing, transport_config: {}, quota_updated_at: null, quota_switch_version: null, quota_label: null, quota_usage_label: null, quota_meta: null }];
      }
      const row: SubSessionRow = { server_id: serverId, id, parent_session: null, label, closed_at: null, updated_at: Date.now() };
      subSessions.push(row);
      return [{ ...row, transport_config: {}, quota_updated_at: null, quota_switch_version: null, quota_label: null, quota_usage_label: null, quota_meta: null }];
    }
    if (s.startsWith('SELECT * FROM sub_sessions WHERE id = $1 AND server_id = $2')) {
      return subSessions.filter((r) => r.id === params[0] && r.server_id === params[1]);
    }
    if (s.startsWith('UPDATE sub_sessions SET label = $1')) {
      const id = params[params.length - 2];
      const sid = params[params.length - 1];
      const row = subSessions.find((r) => r.id === id && r.server_id === sid);
      if (row) { row.label = params[0] as string | null; row.updated_at = Date.now(); return [{ updated_at: row.updated_at }]; }
      return [];
    }
    if (s.includes('INSERT INTO cross_server_collab_rpc')) {
      const [id, target_server_id, kind, request_json, , expires_at] = params as [string, string, string, string, number, number];
      rpcs.set(id, { id, target_server_id, kind, request_json, response_json: null, status: 'pending', expires_at, completed_at: null });
      return [];
    }
    if (s.includes('UPDATE cross_server_collab_rpc') && s.includes("SET status = 'claimed'")) {
      const row = rpcs.get(String(params[0]));
      if (!row || row.status !== 'pending') return [];
      row.status = 'claimed';
      return [row];
    }
    if (s.includes('UPDATE cross_server_collab_rpc') && s.includes("SET status = 'committing'")) {
      const [id, nowTs] = params as [string, number];
      const row = rpcs.get(id);
      if (!row || row.status !== 'claimed' || row.expires_at <= nowTs) return [];
      row.status = 'committing';
      return [{ id: row.id }];
    }
    if (s.includes('UPDATE cross_server_collab_rpc') && s.includes("SET status = 'expired'")) {
      const row = rpcs.get(String(params[0]));
      if (!row || (row.status !== 'pending' && row.status !== 'claimed')) return [];
      row.status = 'expired';
      return [{ status: 'expired' }];
    }
    if (s.includes('UPDATE cross_server_collab_rpc') && s.includes("SET status = 'completed'")) {
      const [id, response_json, completed_at] = params as [string, string, number];
      const row = rpcs.get(id);
      if (row && (row.status === 'claimed' || row.status === 'committing')) {
        row.status = 'completed';
        row.response_json = response_json;
        row.completed_at = completed_at;
      }
      return [];
    }
    if (s.startsWith('SELECT status, response_json FROM cross_server_collab_rpc WHERE id = $1')) {
      const row = rpcs.get(String(params[0]));
      return row ? [{ status: row.status, response_json: row.response_json }] : [];
    }
    if (s.includes('DELETE FROM cross_server_collab_rpc')) {
      if (s.includes('WHERE expires_at < $1')) {
        const cutoff = Number(params[0]);
        const protectedStatus = params.length > 1 ? String(params[1]) : null;
        const graceCutoff = params.length > 2 ? Number(params[2]) : null;
        for (const [k, row] of rpcs.entries()) {
          if (row.expires_at < cutoff) {
            if (protectedStatus && row.status === protectedStatus && (graceCutoff === null || row.expires_at >= graceCutoff)) {
              continue;
            }
            rpcs.delete(k);
          }
        }
        return [];
      }
      const id = String(params[0]);
      const excludedStatus = s.includes('AND status <> $2') ? String(params[1]) : null;
      const row = rpcs.get(id);
      if (row && excludedStatus && row.status === excludedStatus) return [];
      rpcs.delete(id);
      return row ? [row] : [];
    }
    return [];
  };

  const db: Database = {
    query: queryImpl as Database['query'],
    queryOne: async (sql, params) => ((await queryImpl(sql, params))[0] ?? null) as never,
    execute: async (sql, params) => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.startsWith('UPDATE sessions SET label = $1')) {
        const row = sessions.find((r) => r.server_id === params?.[2] && r.name === params?.[3]);
        if (row) { row.label = params?.[0] as string | null; row.updated_at = Number(params?.[1]); return { changes: 1 }; }
        return { changes: 0 };
      }
      await queryImpl(sql, params);
      return { changes: 1 };
    },
    exec: async () => {},
    transaction: async (fn) => fn(db),
    close: async () => {},
  } as Database;

  const env: Env = {
    DB: db,
    JWT_SIGNING_KEY: 'test-signing-key-32-bytes-minimum!!',
  } as unknown as Env;

  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    c.env = env;
    await next();
  });
  app.route('/api/collab', collabRoutes);

  return { app, db, env, servers, sessions, subSessions, machineGroups, teamMembers, shares, rpcs };
}

function makeConnectedBridge(serverId: string) {
  const bridge = WsBridge.createIsolatedForTests(serverId);
  vi.spyOn(bridge, 'isDaemonConnected').mockReturnValue(true);
  return bridge;
}

describe('POST /api/collab/sessions/rename & /create', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renames main & sub sessions on same-pod and clears with null ONLY after daemon ok', async () => {
    const ctx = makeTestEnv();
    const askFn = vi.fn(async (_sid: string, msg: Record<string, unknown>) => ({
      reply: {
        ok: true,
        sessionName: String(msg.targetSession),
        sessionKind: String(msg.targetSession).startsWith('deck_sub_') ? 'sub' : 'main',
        label: msg.label ?? null,
      },
    }));

    const run = <T,>(fn: () => Promise<T>) => withCollabPodRuntimeForTests({
      rebalancer: new DaemonPodRebalancer(),
      getBridge: (sid) => makeConnectedBridge(sid),
      askOwnedDaemonFn: askFn,
    }, fn);

    // Same-server rename allowed for session_rename (by id and by name)
    const selfRes = await run(() => ctx.app.request(`/api/collab${SESSION_CONTROL_COLLAB_PATHS.RENAME}?serverId=srv-a`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json', [SERVER_ID_HEADER]: 'srv-a' },
      body: JSON.stringify({ targetServerId: 'srv-a', targetSession: 'deck_proj_brain', label: '本机改名' }),
    }));
    expect(selfRes.status).toBe(200);
    expect(ctx.sessions.find((s) => s.server_id === 'srv-a')?.label).toBe('本机改名');

    // Remote main rename
    const mainRes = await run(() => ctx.app.request(`/api/collab${SESSION_CONTROL_COLLAB_PATHS.RENAME}?serverId=srv-b`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json', [SERVER_ID_HEADER]: 'srv-a' },
      body: JSON.stringify({ targetServerId: 'srv-b', targetSession: 'deck_proj_brain', label: '远程主脑 🚀' }),
    }));
    expect(mainRes.status).toBe(200);
    expect(ctx.sessions.find((s) => s.server_id === 'srv-b' && s.name === 'deck_proj_brain')?.label).toBe('远程主脑 🚀');

    // Remote sub rename + clear with null
    const subRes = await run(() => ctx.app.request(`/api/collab${SESSION_CONTROL_COLLAB_PATHS.RENAME}?serverId=srv-b`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json', [SERVER_ID_HEADER]: 'srv-a' },
      body: JSON.stringify({ targetServerId: 'srv-b', targetSession: 'deck_sub_w1', label: '子任务' }),
    }));
    expect(subRes.status).toBe(200);
    expect(ctx.subSessions.find((s) => s.id === 'w1')?.label).toBe('子任务');

    const clearRes = await run(() => ctx.app.request(`/api/collab${SESSION_CONTROL_COLLAB_PATHS.RENAME}?serverId=srv-b`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json', [SERVER_ID_HEADER]: 'srv-a' },
      body: JSON.stringify({ targetServerId: 'srv-b', targetSession: 'deck_sub_w1', label: null }),
    }));
    expect(clearRes.status).toBe(200);
    expect(ctx.subSessions.find((s) => s.id === 'w1')?.label).toBeNull();
  });

  it('leaves DB untouched when daemon times out or rejects, and blocks post-RPC revocation', async () => {
    const ctx = makeTestEnv();
    let mode: 'timeout' | 'reject' | 'revoke' = 'timeout';
    const askFn = vi.fn(async (_sid: string, msg: Record<string, unknown>) => {
      if (mode === 'timeout') return { error: 'timeout' };
      if (mode === 'reject') return { reply: { ok: false, error: 'internal_error', message: 'boom' } };
      // Revoke server ownership mid-flight before post-RPC recheck runs
      const srv = ctx.servers.find((s) => s.id === 'srv-b')!;
      srv.user_id = 'owner-2';
      return { reply: { ok: true, sessionName: String(msg.targetSession), sessionKind: 'main', label: msg.label } };
    });

    const run = <T,>(fn: () => Promise<T>) => withCollabPodRuntimeForTests({
      rebalancer: new DaemonPodRebalancer(),
      getBridge: (sid) => makeConnectedBridge(sid),
      askOwnedDaemonFn: askFn,
    }, fn);

    const rTimeout = await run(() => ctx.app.request(`/api/collab${SESSION_CONTROL_COLLAB_PATHS.RENAME}?serverId=srv-b`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json', [SERVER_ID_HEADER]: 'srv-a' },
      body: JSON.stringify({ targetServerId: 'srv-b', targetSession: 'deck_proj_brain', label: 'ShouldNotPersist' }),
    }));
    expect(rTimeout.status).toBe(504);
    expect(ctx.sessions.find((s) => s.server_id === 'srv-b' && s.name === 'deck_proj_brain')?.label).toBe('old-b');

    mode = 'reject';
    const rReject = await run(() => ctx.app.request(`/api/collab${SESSION_CONTROL_COLLAB_PATHS.RENAME}?serverId=srv-b`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json', [SERVER_ID_HEADER]: 'srv-a' },
      body: JSON.stringify({ targetServerId: 'srv-b', targetSession: 'deck_proj_brain', label: 'ShouldNotPersist' }),
    }));
    expect(rReject.status).toBe(400);
    expect(ctx.sessions.find((s) => s.server_id === 'srv-b' && s.name === 'deck_proj_brain')?.label).toBe('old-b');

    mode = 'revoke';
    const rRevoke = await run(() => ctx.app.request(`/api/collab${SESSION_CONTROL_COLLAB_PATHS.RENAME}?serverId=srv-b`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json', [SERVER_ID_HEADER]: 'srv-a' },
      body: JSON.stringify({ targetServerId: 'srv-b', targetSession: 'deck_proj_brain', label: 'ShouldNotPersist' }),
    }));
    expect(rRevoke.status).toBe(403);
    expect(ctx.sessions.find((s) => s.server_id === 'srv-b' && s.name === 'deck_proj_brain')?.label).toBe('old-b');
  });

  it('enforces authorization matrix for both rename and create', async () => {
    const ctx = makeTestEnv();
    const askFn = vi.fn(async (_sid: string, msg: Record<string, unknown>) => {
      if (msg.type === SESSION_CONTROL_RPC_MSG.CREATE_REQUEST) {
        if (msg.project === 'dup') {
          return { reply: { ok: false, error: SESSION_CREATE_ERROR.DUPLICATE_ACTIVE_SESSION, message: 'already exists' } };
        }
        return {
          reply: {
            ok: true,
            sessionName: `deck_${msg.project}_brain`,
            projectName: String(msg.project),
            projectDir: String(msg.dir ?? '/repo'),
            agentType: String(msg.agentType ?? 'claude-code'),
            label: msg.label ?? null,
          },
        };
      }
      return { reply: { ok: true, sessionName: String(msg.targetSession), sessionKind: 'main', label: msg.label } };
    });

    const run = <T,>(fn: () => Promise<T>) => withCollabPodRuntimeForTests({
      rebalancer: new DaemonPodRebalancer(),
      getBridge: (sid) => makeConnectedBridge(sid),
      askOwnedDaemonFn: askFn,
    }, fn);

    const post = (path: string, body: Record<string, unknown>) =>
      run(() => ctx.app.request(`/api/collab${path}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json', [SERVER_ID_HEADER]: 'srv-a' },
        body: JSON.stringify(body),
      }));

    // Sub-session caller blocked on both
    expect((await post(SESSION_CONTROL_COLLAB_PATHS.RENAME, { targetServerId: 'srv-b', targetSession: 'deck_proj_brain', label: 'X', callerSessionName: 'deck_sub_w1' })).status).toBe(403);
    expect((await post(SESSION_CONTROL_COLLAB_PATHS.CREATE, { targetServerId: 'srv-b', project: 'p1', callerSessionName: 'deck_sub_w1' })).status).toBe(403);

    // Controlled node blocked on both
    const ctrlRename = await post(SESSION_CONTROL_COLLAB_PATHS.RENAME, { targetServerId: 'srv-ctrl', targetSession: 'deck_proj_brain', label: 'X' });
    expect(ctrlRename.status).toBe(403);
    expect(await ctrlRename.json()).toMatchObject({ error: COLLAB_ERRORS.CONTROLLED_BLOCKED });
    const ctrlCreate = await post(SESSION_CONTROL_COLLAB_PATHS.CREATE, { targetServerId: 'srv-ctrl', project: 'p1' });
    expect(ctrlCreate.status).toBe(403);
    expect(await ctrlCreate.json()).toMatchObject({ error: COLLAB_ERRORS.CONTROLLED_BLOCKED });

    // Cross-tenant unauthorized server blocked (404 non-leaking)
    expect((await post(SESSION_CONTROL_COLLAB_PATHS.CREATE, { targetServerId: 'srv-other', project: 'p1' })).status).toBe(404);

    // Closed sub-session & stopped main session -> 404
    expect((await post(SESSION_CONTROL_COLLAB_PATHS.RENAME, { targetServerId: 'srv-b', targetSession: 'deck_sub_closed1', label: 'X' })).status).toBe(404);
    expect((await post(SESSION_CONTROL_COLLAB_PATHS.RENAME, { targetServerId: 'srv-b', targetSession: 'deck_stopped_brain', label: 'X' })).status).toBe(404);

    // Create validation: test session guard, removed agentType, NUL dir, duplicate 409
    expect((await post(SESSION_CONTROL_COLLAB_PATHS.CREATE, { targetServerId: 'srv-b', project: 'imcodes-e2e-x', dir: '/tmp/imcodes-e2e-x' })).status).toBe(400);
    expect((await post(SESSION_CONTROL_COLLAB_PATHS.CREATE, { targetServerId: 'srv-b', project: 'okproj', agentType: 'gemini-sdk' })).status).toBe(400);
    expect((await post(SESSION_CONTROL_COLLAB_PATHS.CREATE, { targetServerId: 'srv-b', project: 'okproj', dir: '/repo/\0bad' })).status).toBe(400);
    expect((await post(SESSION_CONTROL_COLLAB_PATHS.CREATE, { targetServerId: 'srv-b', project: 'dup' })).status).toBe(409);

    // Valid same-server create & remote create
    expect((await post(SESSION_CONTROL_COLLAB_PATHS.CREATE, { targetServerId: 'srv-a', project: 'localnew', label: '本地新项目' })).status).toBe(200);
    expect((await post(SESSION_CONTROL_COLLAB_PATHS.CREATE, { targetServerId: 'srv-b', project: 'remotenew', label: '远程新项目' })).status).toBe(200);

    // Admin membership & whole-server participant allowed; viewer & tab-only denied (403)
    expect((await post(SESSION_CONTROL_COLLAB_PATHS.CREATE, { targetServerId: 'srv-admin', project: 'adm' })).status).toBe(200);
    expect((await post(SESSION_CONTROL_COLLAB_PATHS.CREATE, { targetServerId: 'srv-part', project: 'prt' })).status).toBe(200);
    expect((await post(SESSION_CONTROL_COLLAB_PATHS.CREATE, { targetServerId: 'srv-view', project: 'vw' })).status).toBe(403);
    expect((await post(SESSION_CONTROL_COLLAB_PATHS.CREATE, { targetServerId: 'srv-tab', project: 'tb' })).status).toBe(403);
  });

  it('forwards cross-pod session_rename & session_create via handleCollabRpcOnPod', async () => {
    const ctx = makeTestEnv();
    const podBBridgeB = makeConnectedBridge('srv-b');
    const podBAsk = vi.fn(async (_sid: string, msg: Record<string, unknown>) => ({
      reply: msg.type === SESSION_CONTROL_RPC_MSG.CREATE_REQUEST
        ? { ok: true, sessionName: `deck_${msg.project}_brain`, projectName: msg.project, projectDir: '/repo', agentType: 'claude-code', label: msg.label ?? null }
        : { ok: true, sessionName: String(msg.targetSession), sessionKind: 'main', label: msg.label },
    }));

    const renameId = 'rpc-rename-1';
    ctx.rpcs.set(renameId, {
      id: renameId,
      target_server_id: 'srv-b',
      kind: 'session_rename',
      request_json: JSON.stringify({ kind: 'session_rename', targetSession: 'deck_proj_brain', label: '跨Pod改名', timeoutMs: 5000 }),
      response_json: null,
      status: 'pending',
      expires_at: Date.now() + 30_000,
      completed_at: null,
    });
    const commitId = 'rpc-rename-commit-1';
    ctx.rpcs.set(commitId, {
      id: commitId,
      target_server_id: 'srv-b',
      kind: 'session_rename',
      request_json: JSON.stringify({ kind: 'session_rename', phase: 'commit', targetSession: 'deck_proj_brain', label: '跨Pod改名', labelVersion: { epoch: 'ep-cp', seq: 1 }, timeoutMs: 5000 }),
      response_json: null,
      status: 'pending',
      expires_at: Date.now() + 30_000,
      completed_at: null,
    });
    const createId = 'rpc-create-1';
    ctx.rpcs.set(createId, {
      id: createId,
      target_server_id: 'srv-b',
      kind: 'session_create',
      request_json: JSON.stringify({ kind: 'session_create', project: 'crosspod', label: '跨Pod新会话', timeoutMs: 5000 }),
      response_json: null,
      status: 'pending',
      expires_at: Date.now() + 30_000,
      completed_at: null,
    });
    await withCollabPodRuntimeForTests({
      rebalancer: new DaemonPodRebalancer(),
      getBridge: (sid) => (sid === 'srv-b' ? podBBridgeB : WsBridge.createIsolatedForTests(sid)),
      askOwnedDaemonFn: podBAsk,
    }, async () => {
      await handleCollabRpcOnPod(ctx.db, { kind: 'req', requestId: renameId, targetServerId: 'srv-b' });
      // Prepare MUST NOT mutate Server DB
      expect(ctx.sessions.find((s) => s.server_id === 'srv-b' && s.name === 'deck_proj_brain')?.label).toBe('old-b');
      await handleCollabRpcOnPod(ctx.db, { kind: 'req', requestId: commitId, targetServerId: 'srv-b' });
      expect(ctx.sessions.find((s) => s.server_id === 'srv-b' && s.name === 'deck_proj_brain')?.label).toBe('跨Pod改名');
      await handleCollabRpcOnPod(ctx.db, { kind: 'req', requestId: createId, targetServerId: 'srv-b' });
    });

    expect(podBAsk).toHaveBeenCalledTimes(3);
    expect(ctx.rpcs.get(renameId)?.status).toBe('completed');
    expect(JSON.parse(ctx.rpcs.get(renameId)!.response_json!)).toEqual({
      ok: true,
      reply: { ok: true, sessionName: 'deck_proj_brain', sessionKind: 'main', label: '跨Pod改名' },
    });
    expect(ctx.rpcs.get(commitId)?.status).toBe('completed');
    expect(JSON.parse(ctx.rpcs.get(commitId)!.response_json!)).toMatchObject({
      ok: true,
      reply: { ok: true, applied: true, label: '跨Pod改名' },
    });
    expect(ctx.rpcs.get(createId)?.status).toBe('completed');
    expect(JSON.parse(ctx.rpcs.get(createId)!.response_json!)).toEqual({
      ok: true,
      reply: { ok: true, sessionName: 'deck_crosspod_brain', projectName: 'crosspod', projectDir: '/repo', agentType: 'claude-code', label: '跨Pod新会话' },
    });
  });
});

describe('WsBridge RELABEL_SYNC and RPC response routing', () => {
  it('persists main session label via RELABEL_SYNC and ignores sub-sessions/invalid labels', async () => {
    const ctx = makeTestEnv();
    const bridge = WsBridge.createIsolatedForTests('srv-b');
    (bridge as unknown as { db: Database }).db = ctx.db;
    const activeMain = (bridge as unknown as { activeMainSessions: Map<string, { label?: string }> }).activeMainSessions;
    activeMain.set('deck_proj_brain', { label: 'old-b' });

    const relay = (bridge as unknown as { relayToBrowsers: (msg: Record<string, unknown>) => void }).relayToBrowsers.bind(bridge);

    relay({ type: SESSION_CONTROL_RPC_MSG.RELABEL_SYNC, sessionName: 'deck_proj_brain', label: '主脑新标签' });
    await new Promise((r) => setTimeout(r, 15));
    expect(activeMain.get('deck_proj_brain')?.label).toBe('主脑新标签');
    expect(ctx.sessions.find((s) => s.server_id === 'srv-b' && s.name === 'deck_proj_brain')?.label).toBe('主脑新标签');

    relay({ type: SESSION_CONTROL_RPC_MSG.RELABEL_SYNC, sessionName: 'deck_proj_brain', label: null });
    await new Promise((r) => setTimeout(r, 15));
    expect(activeMain.get('deck_proj_brain')?.label).toBeUndefined();
    expect(ctx.sessions.find((s) => s.server_id === 'srv-b' && s.name === 'deck_proj_brain')?.label).toBeNull();

    // Ignored: sub-session prefix, invalid control chars
    relay({ type: SESSION_CONTROL_RPC_MSG.RELABEL_SYNC, sessionName: 'deck_sub_w1', label: 'Ignored' });
    relay({ type: SESSION_CONTROL_RPC_MSG.RELABEL_SYNC, sessionName: 'deck_proj_brain', label: 'bad\nlabel' });
    await new Promise((r) => setTimeout(r, 15));
    expect(ctx.subSessions.find((s) => s.id === 'w1')?.label).toBe('old-sub');
    expect(ctx.sessions.find((s) => s.server_id === 'srv-b' && s.name === 'deck_proj_brain')?.label).toBeNull();
  });

  it('resolves RENAME_RESPONSE and CREATE_RESPONSE via sendMachineConfigRequest', async () => {
    const bridge = WsBridge.createIsolatedForTests('srv-b');
    const ws = { send: vi.fn(), readyState: 1 };
    (bridge as unknown as { daemonWs: typeof ws }).daemonWs = ws;
    vi.spyOn(bridge, 'isDaemonConnected').mockReturnValue(true);
    const relay = (bridge as unknown as { relayToBrowsers: (msg: Record<string, unknown>) => void }).relayToBrowsers.bind(bridge);

    const renamePromise = bridge.sendMachineConfigRequest({
      type: SESSION_CONTROL_RPC_MSG.RENAME_REQUEST,
      requestId: 'req-r1',
      targetSession: 'deck_proj_brain',
      label: 'OK',
    }, 2000);
    relay({ type: SESSION_CONTROL_RPC_MSG.RENAME_RESPONSE, requestId: 'req-r1', ok: true, sessionName: 'deck_proj_brain', sessionKind: 'main', label: 'OK' });
    await expect(renamePromise).resolves.toMatchObject({ ok: true, label: 'OK' });

    const createPromise = bridge.sendMachineConfigRequest({
      type: SESSION_CONTROL_RPC_MSG.CREATE_REQUEST,
      requestId: 'req-c1',
      project: 'demo',
    }, 2000);
    relay({ type: SESSION_CONTROL_RPC_MSG.CREATE_RESPONSE, requestId: 'req-c1', ok: true, sessionName: 'deck_demo_brain' });
    await expect(createPromise).resolves.toMatchObject({ ok: true, sessionName: 'deck_demo_brain' });
  });

  it('Round 2 regressions: subsession label:null clear, version-ordered applyConfirmedSessionLabel, sub-session-only share, and same-name ambiguity', async () => {
    const ctx = makeTestEnv();
    const bridgeB = makeConnectedBridge('srv-b');
    (bridgeB as unknown as { db: Database }).db = ctx.db;
    const broadcasts: Array<Record<string, unknown>> = [];
    vi.spyOn(bridgeB as unknown as { broadcastToBrowsers: (raw: string) => void }, 'broadcastToBrowsers')
      .mockImplementation((raw) => { broadcasts.push(JSON.parse(raw)); });

    // P0 #1: subsession.sync with explicit label:null clears DB label (COALESCE UPSERT alone would keep old-sub!)
    const relayB = (bridgeB as unknown as { relayToBrowsers: (msg: Record<string, unknown>) => void }).relayToBrowsers.bind(bridgeB);
    relayB({ type: 'subsession.sync', id: 'w1', sessionType: 'claude-code-sdk', label: null, labelVersion: { epoch: 'ep1', seq: 1 } });
    await new Promise((r) => setTimeout(r, 25));
    expect(ctx.subSessions.find((s) => s.id === 'w1')?.label).toBeNull();

    // Omitted label (legacy packet) preserves existing label
    ctx.subSessions.find((s) => s.id === 'w1')!.label = 'keep-me';
    relayB({ type: 'subsession.sync', id: 'w1', sessionType: 'claude-code-sdk' });
    await new Promise((r) => setTimeout(r, 25));
    expect(ctx.subSessions.find((s) => s.id === 'w1')?.label).toBe('keep-me');

    // Batch SUBSESSION_SYNC_BATCH_MSG with explicit label:null also clears DB label
    relayB({ type: SUBSESSION_SYNC_BATCH_MSG, items: [{ id: 'w1', sessionType: 'claude-code-sdk', label: null, labelVersion: { epoch: 'ep1', seq: 2 } }] });
    await new Promise((r) => setTimeout(r, 25));
    expect(ctx.subSessions.find((s) => s.id === 'w1')?.label).toBeNull();

    // P0 #2: out-of-order stale labelVersion dropped; newer wins
    const applied2 = await bridgeB.applyConfirmedSessionLabel(ctx.db, {
      sessionName: 'deck_sub_w1', sessionKind: 'sub', subId: 'w1', label: 'Newer', labelVersion: { epoch: 'ep1', seq: 5 },
    });
    expect(applied2).toEqual({ applied: true });
    expect(ctx.subSessions.find((s) => s.id === 'w1')?.label).toBe('Newer');
    // Broadcast MUST use targeted SUBSESSION_LABEL_UPDATED (never partial subsession.created!)
    expect(broadcasts.at(-1)).toEqual({
      type: SESSION_CONTROL_RPC_MSG.SUBSESSION_LABEL_UPDATED,
      id: 'w1',
      sessionName: 'deck_sub_w1',
      label: 'Newer',
    });

    const stale1 = await bridgeB.applyConfirmedSessionLabel(ctx.db, {
      sessionName: 'deck_sub_w1', sessionKind: 'sub', subId: 'w1', label: 'StaleOlder', labelVersion: { epoch: 'ep1', seq: 3 },
    });
    expect(stale1).toEqual({ applied: false, stale: true, conflict: true });
    expect(ctx.subSessions.find((s) => s.id === 'w1')?.label).toBe('Newer');

    // Stale subsession.sync with older labelVersion AND unversioned legacy sync MUST NOT overwrite Newer
    relayB({ type: 'subsession.sync', id: 'w1', sessionType: 'claude-code-sdk', label: 'StaleSync', labelVersion: { epoch: 'ep1', seq: 4 } });
    await new Promise((r) => setTimeout(r, 25));
    expect(ctx.subSessions.find((s) => s.id === 'w1')?.label).toBe('Newer');
    relayB({ type: 'subsession.sync', id: 'w1', sessionType: 'claude-code-sdk', label: 'UnversionedStale' });
    await new Promise((r) => setTimeout(r, 25));
    expect(ctx.subSessions.find((s) => s.id === 'w1')?.label).toBe('Newer');

    // P0 #3: caller with ONLY sub_session_shares(participant) on deck_sub_only1 can rename it (by ID and by name,
    // including the actual client fallback ?serverId=srv-a!) while sibling deck_sub_sib2 and viewer deck_sub_view3 remain forbidden!
    const phasesSeen: Array<{ phase?: unknown; serverId: string }> = [];
    const askFn = vi.fn(async (sid: string, msg: Record<string, unknown>) => {
      phasesSeen.push({ phase: msg.phase, serverId: sid });
      return {
        reply: { ok: true, sessionName: String(msg.targetSession), sessionKind: 'sub', label: msg.label, labelVersion: { epoch: 'ep2', seq: phasesSeen.length } },
      };
    });
    const run = <T,>(fn: () => Promise<T>) => withCollabPodRuntimeForTests({
      rebalancer: new DaemonPodRebalancer(),
      getBridge: (sid) => (sid === 'srv-b' ? bridgeB : makeConnectedBridge(sid)),
      askOwnedDaemonFn: askFn,
    }, fn);

    const subOkById = await run(() => ctx.app.request(`/api/collab${SESSION_CONTROL_COLLAB_PATHS.RENAME}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json', [SERVER_ID_HEADER]: 'srv-a' },
      body: JSON.stringify({ targetServerId: 'srv-sub', targetSession: 'deck_sub_only1', label: 'SharedSub' }),
    }));
    expect(subOkById.status).toBe(200);
    expect(ctx.subSessions.find((s) => s.id === 'only1')?.label).toBe('SharedSub');
    expect(phasesSeen.slice(-2).map((p) => p.phase)).toEqual(['prepare', 'commit']);

    // Actual client fallback query ?serverId=srv-a for remote sub-host name MUST succeed (200, not 400!)
    const subOkByName = await run(() => ctx.app.request(`/api/collab${SESSION_CONTROL_COLLAB_PATHS.RENAME}?serverId=srv-a`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json', [SERVER_ID_HEADER]: 'srv-a' },
      body: JSON.stringify({ targetServer: 'sub-host', targetSession: 'deck_sub_only1', label: 'SharedSub2' }),
    }));
    expect(subOkByName.status).toBe(200);

    // Sub-session caller trying remote targetServer by name MUST still be 403
    const subRemoteDenied = await run(() => ctx.app.request(`/api/collab${SESSION_CONTROL_COLLAB_PATHS.RENAME}?serverId=srv-a`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json', [SERVER_ID_HEADER]: 'srv-a' },
      body: JSON.stringify({ targetServer: 'sub-host', targetSession: 'deck_sub_only1', label: 'No', callerSessionName: 'deck_sub_w1' }),
    }));
    expect(subRemoteDenied.status).toBe(403);

    const sibDenied = await run(() => ctx.app.request(`/api/collab${SESSION_CONTROL_COLLAB_PATHS.RENAME}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json', [SERVER_ID_HEADER]: 'srv-a' },
      body: JSON.stringify({ targetServerId: 'srv-sub', targetSession: 'deck_sub_sib2', label: 'No' }),
    }));
    expect(sibDenied.status).toBe(403);

    const viewerDenied = await run(() => ctx.app.request(`/api/collab${SESSION_CONTROL_COLLAB_PATHS.RENAME}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json', [SERVER_ID_HEADER]: 'srv-a' },
      body: JSON.stringify({ targetServerId: 'srv-sub', targetSession: 'deck_sub_view3', label: 'No' }),
    }));
    expect(viewerDenied.status).toBe(403);

    // P0 #5: local srv-a and remote srv-dup both named 'alpha' -> 409 TARGET_AMBIGUOUS even with ?serverId=srv-dup!
    const ambigRename = await run(() => ctx.app.request(`/api/collab${SESSION_CONTROL_COLLAB_PATHS.RENAME}?serverId=srv-dup`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json', [SERVER_ID_HEADER]: 'srv-a' },
      body: JSON.stringify({ targetServer: 'alpha', targetSession: 'deck_proj_brain', label: 'Ambig' }),
    }));
    expect(ambigRename.status).toBe(409);
    expect(await ambigRename.json()).toMatchObject({ error: COLLAB_ERRORS.TARGET_AMBIGUOUS });

    const ambigCreate = await run(() => ctx.app.request(`/api/collab${SESSION_CONTROL_COLLAB_PATHS.CREATE}?serverId=srv-dup`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json', [SERVER_ID_HEADER]: 'srv-a' },
      body: JSON.stringify({ targetServer: 'alpha', project: 'newproj' }),
    }));
    expect(ambigCreate.status).toBe(409);
    expect(await ambigCreate.json()).toMatchObject({ error: COLLAB_ERRORS.TARGET_AMBIGUOUS });

    // Disambiguated by exact targetServerId succeeds; mismatched query serverId rejected 400
    const disambig = await run(() => ctx.app.request(`/api/collab${SESSION_CONTROL_COLLAB_PATHS.RENAME}?serverId=srv-dup`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json', [SERVER_ID_HEADER]: 'srv-a' },
      body: JSON.stringify({ targetServer: 'alpha', targetServerId: 'srv-dup', targetSession: 'deck_proj_brain', label: 'ExactDup' }),
    }));
    expect(disambig.status).toBe(200);
    expect(ctx.sessions.find((s) => s.server_id === 'srv-dup')?.label).toBe('ExactDup');

    const mismatch = await run(() => ctx.app.request(`/api/collab${SESSION_CONTROL_COLLAB_PATHS.RENAME}?serverId=srv-a`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json', [SERVER_ID_HEADER]: 'srv-a' },
      body: JSON.stringify({ targetServerId: 'srv-dup', targetSession: 'deck_proj_brain', label: 'Mismatch' }),
    }));
    expect(mismatch.status).toBe(400);
  });

  it('Round 3 regressions: prepare->sync->commit, idempotent vs conflicting version, expired cross-pod commit guard, shared deadline, and share-policy scoping', async () => {
    const ctx = makeTestEnv();
    const bridgeB = makeConnectedBridge('srv-b');
    (bridgeB as unknown as { db: Database }).db = ctx.db;
    const broadcasts: Array<Record<string, unknown>> = [];
    vi.spyOn(bridgeB as unknown as { broadcastToBrowsers: (raw: string) => void }, 'broadcastToBrowsers')
      .mockImplementation((raw) => { broadcasts.push(JSON.parse(raw)); });

    // P0 #1: simulate ordinary subsession.sync carrying COMMITTED seq 0 while prepare allocated candidate seq 1
    const relayB = (bridgeB as unknown as { relayToBrowsers: (msg: Record<string, unknown>) => void }).relayToBrowsers.bind(bridgeB);
    relayB({ type: 'subsession.sync', id: 'w1', sessionType: 'claude-code-sdk', label: 'OldLabel', labelVersion: { epoch: 'epR', seq: 0 } });
    await new Promise((r) => setTimeout(r, 25));
    expect(ctx.subSessions.find((s) => s.id === 'w1')?.label).toBe('OldLabel');
    const commitAfterSync = await bridgeB.applyConfirmedSessionLabel(ctx.db, {
      sessionName: 'deck_sub_w1', sessionKind: 'sub', subId: 'w1', label: 'NewLabel', labelVersion: { epoch: 'epR', seq: 1 },
    });
    expect(commitAfterSync).toEqual({ applied: true });
    expect(ctx.subSessions.find((s) => s.id === 'w1')?.label).toBe('NewLabel');

    // Same (epoch, seq) with same label is idempotent; different label conflicts
    expect(await bridgeB.applyConfirmedSessionLabel(ctx.db, {
      sessionName: 'deck_sub_w1', sessionKind: 'sub', subId: 'w1', label: 'NewLabel', labelVersion: { epoch: 'epR', seq: 1 },
    })).toEqual({ applied: true });
    expect(await bridgeB.applyConfirmedSessionLabel(ctx.db, {
      sessionName: 'deck_sub_w1', sessionKind: 'sub', subId: 'w1', label: 'OtherLabel', labelVersion: { epoch: 'epR', seq: 1 },
    })).toEqual({ applied: false, stale: true, conflict: true });
    expect(ctx.subSessions.find((s) => s.id === 'w1')?.label).toBe('NewLabel');

    // P0 #2a: shared deadline reduces commit timeoutMs by time spent in prepare
    const timeoutBudgets: number[] = [];
    const slowPrepareAsk = vi.fn(async (_sid: string, msg: Record<string, unknown>, timeoutMs: number) => {
      timeoutBudgets.push(timeoutMs);
      if (msg.phase === 'prepare') {
        await new Promise((r) => setTimeout(r, 40));
      }
      return { reply: { ok: true, sessionName: String(msg.targetSession), sessionKind: 'sub', label: msg.label, labelVersion: { epoch: 'epT', seq: 2 } } };
    });
    const runSlow = <T,>(fn: () => Promise<T>) => withCollabPodRuntimeForTests({
      rebalancer: new DaemonPodRebalancer(),
      getBridge: (sid) => (sid === 'srv-b' ? bridgeB : makeConnectedBridge(sid)),
      askOwnedDaemonFn: slowPrepareAsk,
    }, fn);
    const slowRes = await runSlow(() => ctx.app.request(`/api/collab${SESSION_CONTROL_COLLAB_PATHS.RENAME}?serverId=srv-b`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json', [SERVER_ID_HEADER]: 'srv-a' },
      body: JSON.stringify({ targetServerId: 'srv-b', targetSession: 'deck_sub_w1', label: 'TimedOk' }),
    }));
    expect(slowRes.status).toBe(200);
    expect(timeoutBudgets.length).toBe(2);
    expect(timeoutBudgets[1]).toBeLessThan(timeoutBudgets[0]);

    // P0 #2b: cross-pod executor MUST NOT write Server DB when waiter already expired the request row
    const expiredId = 'rpc-expired-commit';
    ctx.rpcs.set(expiredId, {
      id: expiredId,
      target_server_id: 'srv-b',
      kind: 'session_rename',
      request_json: JSON.stringify({ kind: 'session_rename', phase: 'commit', targetSession: 'deck_sub_w1', label: 'MustNotWrite', labelVersion: { epoch: 'epT', seq: 99 }, timeoutMs: 5000 }),
      response_json: null,
      status: 'pending',
      expires_at: Date.now() + 30_000,
      completed_at: null,
    });
    const expireDuringDaemonAsk = vi.fn(async (_sid: string, msg: Record<string, unknown>) => {
      // Simulate waiter timing out and marking the row 'expired' while daemon was finishing commit
      ctx.rpcs.get(expiredId)!.status = 'expired';
      return { reply: { ok: true, sessionName: String(msg.targetSession), sessionKind: 'sub', label: msg.label, labelVersion: { epoch: 'epT', seq: 99 } } };
    });
    await withCollabPodRuntimeForTests({
      rebalancer: new DaemonPodRebalancer(),
      getBridge: (sid) => (sid === 'srv-b' ? bridgeB : WsBridge.createIsolatedForTests(sid)),
      askOwnedDaemonFn: expireDuringDaemonAsk,
    }, () => handleCollabRpcOnPod(ctx.db, { kind: 'req', requestId: expiredId, targetServerId: 'srv-b' }));
    expect(ctx.subSessions.find((s) => s.id === 'w1')?.label).toBe('TimedOk');

    // P0 #3: share-policy delivers SUBSESSION_LABEL_UPDATED (set + null clear) only to covering shares & blocks incognito
    const setMsg = { type: SESSION_CONTROL_RPC_MSG.SUBSESSION_LABEL_UPDATED, id: 'w1', sessionName: 'deck_sub_w1', label: 'SharedNew' };
    const clearMsg = { type: SESSION_CONTROL_RPC_MSG.SUBSESSION_LABEL_UPDATED, id: 'w1', sessionName: 'deck_sub_w1', label: null };
    const coveringSubState = {
      serverId: 'srv-b',
      target: { kind: 'subsession' as const, serverId: 'srv-b', subSessionId: 'w1' },
      role: 'viewer' as const,
      coveredSessions: new Set(['deck_sub_w1']),
    };
    const otherSubState = {
      serverId: 'srv-b',
      target: { kind: 'subsession' as const, serverId: 'srv-b', subSessionId: 'other' },
      role: 'participant' as const,
      coveredSessions: new Set(['deck_sub_other']),
    };
    const coveringServerState = {
      serverId: 'srv-b',
      target: { kind: 'server' as const, serverId: 'srv-b' },
      role: 'viewer' as const,
      coveredSessions: new Set<string>(),
    };
    expect(filterShareDaemonMessage(setMsg, coveringSubState as never)).toEqual(setMsg);
    expect(filterShareDaemonMessage(clearMsg, coveringSubState as never)).toEqual(clearMsg);
    expect(filterShareDaemonMessage(setMsg, coveringServerState as never)).toEqual(setMsg);
    expect(filterShareDaemonMessage(setMsg, otherSubState as never)).toBeNull();

    // Incognito sub-session blocked by WsBridge.filterShareOutgoingJson
    const filterJson = (bridgeB as unknown as {
      filterShareOutgoingJson: (ws: object, msg: Record<string, unknown> | null, json: string) => string | null;
      browserShareStates: Map<object, unknown>;
      incognitoSessions: Set<string>;
    });
    const fakeWs = {};
    filterJson.browserShareStates.set(fakeWs, coveringSubState);
    filterJson.incognitoSessions.add('deck_sub_w1');
    expect(filterJson.filterShareOutgoingJson(fakeWs, setMsg, JSON.stringify(setMsg))).toBeNull();
  });

  it('retries an unpersisted label commit across sub, main, null clear, missing row, subsession.sync, and RELABEL_SYNC', async () => {
    const ctx = makeTestEnv();
    const bridgeB = makeConnectedBridge('srv-b');
    (bridgeB as unknown as { db: Database }).db = ctx.db;
    const broadcasts: Array<Record<string, unknown>> = [];
    vi.spyOn(bridgeB as unknown as { broadcastToBrowsers: (raw: string) => void }, 'broadcastToBrowsers')
      .mockImplementation((raw) => { broadcasts.push(JSON.parse(raw)); });

    // Sub-session: fail first UPDATE, verify NO state advance or broadcast, then retry same (epoch, seq)
    const origQueryOne = ctx.db.queryOne.bind(ctx.db);
    let failNextSubUpdate = true;
    vi.spyOn(ctx.db, 'queryOne').mockImplementation(async (sql, params) => {
      if (failNextSubUpdate && sql.includes('UPDATE sub_sessions SET')) {
        failNextSubUpdate = false;
        throw new Error('transient pg error');
      }
      return origQueryOne(sql, params);
    });
    const oldSubLabel = ctx.subSessions.find((s) => s.id === 'w1')?.label;
    await expect(bridgeB.applyConfirmedSessionLabel(ctx.db, {
      sessionName: 'deck_sub_w1', sessionKind: 'sub', subId: 'w1', label: 'RetriedSub', labelVersion: { epoch: 'epF', seq: 1 },
    })).rejects.toThrow('transient pg error');
    expect(ctx.subSessions.find((s) => s.id === 'w1')?.label).toBe(oldSubLabel);
    expect(broadcasts).toHaveLength(0);

    const retrySub = await bridgeB.applyConfirmedSessionLabel(ctx.db, {
      sessionName: 'deck_sub_w1', sessionKind: 'sub', subId: 'w1', label: 'RetriedSub', labelVersion: { epoch: 'epF', seq: 1 },
    });
    expect(retrySub).toEqual({ applied: true });
    expect(ctx.subSessions.find((s) => s.id === 'w1')?.label).toBe('RetriedSub');
    expect(broadcasts).toHaveLength(1);

    // Null clear failure does NOT advance version; retry clears DB
    failNextSubUpdate = true;
    await expect(bridgeB.applyConfirmedSessionLabel(ctx.db, {
      sessionName: 'deck_sub_w1', sessionKind: 'sub', subId: 'w1', label: null, labelVersion: { epoch: 'epF', seq: 2 },
    })).rejects.toThrow('transient pg error');
    expect(ctx.subSessions.find((s) => s.id === 'w1')?.label).toBe('RetriedSub');
    expect(await bridgeB.applyConfirmedSessionLabel(ctx.db, {
      sessionName: 'deck_sub_w1', sessionKind: 'sub', subId: 'w1', label: null, labelVersion: { epoch: 'epF', seq: 2 },
    })).toEqual({ applied: true });
    expect(ctx.subSessions.find((s) => s.id === 'w1')?.label).toBeNull();

    // Missing row does NOT advance version or broadcast
    const missingRes = await bridgeB.applyConfirmedSessionLabel(ctx.db, {
      sessionName: 'deck_sub_missing', sessionKind: 'sub', subId: 'missing', label: 'Ghost', labelVersion: { epoch: 'epF', seq: 3 },
    });
    expect(missingRes).toEqual({ applied: false, notFound: true });
    expect(broadcasts).toHaveLength(2);

    // Main session: fail first UPDATE, retry persists
    const origExecute = ctx.db.execute.bind(ctx.db);
    let failNextMainUpdate = true;
    vi.spyOn(ctx.db, 'execute').mockImplementation(async (sql, params) => {
      if (failNextMainUpdate && sql.includes('UPDATE sessions SET label')) {
        failNextMainUpdate = false;
        throw new Error('main update failed');
      }
      return origExecute(sql, params);
    });
    await expect(bridgeB.applyConfirmedSessionLabel(ctx.db, {
      sessionName: 'deck_proj_brain', sessionKind: 'main', label: 'RetriedMain', labelVersion: { epoch: 'epM', seq: 1 },
    })).rejects.toThrow('main update failed');
    expect(ctx.sessions.find((s) => s.server_id === 'srv-b')?.label).not.toBe('RetriedMain');
    expect(await bridgeB.applyConfirmedSessionLabel(ctx.db, {
      sessionName: 'deck_proj_brain', sessionKind: 'main', label: 'RetriedMain', labelVersion: { epoch: 'epM', seq: 1 },
    })).toEqual({ applied: true });
    expect(ctx.sessions.find((s) => s.server_id === 'srv-b')?.label).toBe('RetriedMain');

    // Ordinary subsession.sync and RELABEL_SYNC also keep prior version on write failure
    const relayB = (bridgeB as unknown as { relayToBrowsers: (msg: Record<string, unknown>) => void }).relayToBrowsers.bind(bridgeB);
    failNextSubUpdate = true;
    relayB({ type: 'subsession.sync', id: 'w1', sessionType: 'claude-code-sdk', label: null, labelVersion: { epoch: 'epS', seq: 1 } });
    await new Promise((r) => setTimeout(r, 25));
    // Now retry the same (epS, 1) with a real value -> must NOT be falsely treated as idempotent!
    relayB({ type: 'subsession.sync', id: 'w1', sessionType: 'claude-code-sdk', label: 'AfterSyncRetry', labelVersion: { epoch: 'epS', seq: 1 } });
    await new Promise((r) => setTimeout(r, 25));
    expect(ctx.subSessions.find((s) => s.id === 'w1')?.label).toBe('AfterSyncRetry');

    failNextMainUpdate = true;
    relayB({ type: SESSION_CONTROL_RPC_MSG.RELABEL_SYNC, sessionName: 'deck_proj_brain', label: 'RelabelRetry', labelVersion: { epoch: 'epM', seq: 2 } });
    await new Promise((r) => setTimeout(r, 25));
    expect(ctx.sessions.find((s) => s.server_id === 'srv-b')?.label).toBe('RetriedMain');
    relayB({ type: SESSION_CONTROL_RPC_MSG.RELABEL_SYNC, sessionName: 'deck_proj_brain', label: 'RelabelRetry', labelVersion: { epoch: 'epM', seq: 2 } });
    await new Promise((r) => setTimeout(r, 25));
    expect(ctx.sessions.find((s) => s.server_id === 'srv-b')?.label).toBe('RelabelRetry');

    // Batch subsession.sync also keeps prior version when createSubSessionsBatch / updateSubSession fails
    const origQuery = ctx.db.query.bind(ctx.db);
    let failNextBatch = true;
    vi.spyOn(ctx.db, 'query').mockImplementation(async (sql, params) => {
      if (failNextBatch && sql.includes('INSERT INTO sub_sessions') && params?.includes('BatchRetry')) {
        failNextBatch = false;
        throw new Error('batch insert failed');
      }
      return origQuery(sql, params);
    });
    relayB({
      type: SUBSESSION_SYNC_BATCH_MSG,
      items: [{ id: 'w1', sessionType: 'claude-code-sdk', label: 'BatchRetry', labelVersion: { epoch: 'epB', seq: 1 } }],
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(ctx.subSessions.find((s) => s.id === 'w1')?.label).toBe('AfterSyncRetry');
    relayB({
      type: SUBSESSION_SYNC_BATCH_MSG,
      items: [{ id: 'w1', sessionType: 'claude-code-sdk', label: 'BatchRetry', labelVersion: { epoch: 'epB', seq: 1 } }],
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(ctx.subSessions.find((s) => s.id === 'w1')?.label).toBe('BatchRetry');
  });

  it('Round 4 regressions: committing row survives generic cleanup, waiter drains committing write past 500ms, and queued commit past expiry aborts with finalize=false', async () => {
    const ctx = makeTestEnv();
    const bridgeB = makeConnectedBridge('srv-b');
    (bridgeB as unknown as { db: Database }).db = ctx.db;
    const finalizes: Array<{ targetSession: string; committed: boolean; labelVersion?: unknown }> = [];
    vi.spyOn(bridgeB, 'sendSessionRenameFinalize').mockImplementation((p) => { finalizes.push(p); });

    // Case A: waiter expires row while commit is waiting in per-session serialized queue -> NO DB write + finalize(false)
    let releaseQueue!: () => void;
    const queueBlocker = new Promise<void>((r) => { releaseQueue = r; });
    const runSerialized = (bridgeB as unknown as { runSerializedSessionDbMutation: (name: string, fn: () => Promise<void>) => Promise<void> }).runSerializedSessionDbMutation.bind(bridgeB);
    const heldChain = runSerialized('deck_sub_w1', () => queueBlocker);

    const queuedId = 'rpc-queued-expire';
    ctx.rpcs.set(queuedId, {
      id: queuedId,
      target_server_id: 'srv-b',
      kind: 'session_rename',
      request_json: JSON.stringify({ kind: 'session_rename', phase: 'commit', targetSession: 'deck_sub_w1', label: 'ShouldAbort', labelVersion: { epoch: 'epQ', seq: 1 }, timeoutMs: 5000 }),
      response_json: null,
      status: 'pending',
      expires_at: Date.now() + 10_000,
      completed_at: null,
    });
    const execPromise = withCollabPodRuntimeForTests({
      rebalancer: new DaemonPodRebalancer(),
      getBridge: (sid) => (sid === 'srv-b' ? bridgeB : WsBridge.createIsolatedForTests(sid)),
      askOwnedDaemonFn: async (_sid, msg) => ({ reply: { ok: true, sessionName: String(msg.targetSession), sessionKind: 'sub', label: msg.label, labelVersion: { epoch: 'epQ', seq: 1 } } }),
    }, () => handleCollabRpcOnPod(ctx.db, { kind: 'req', requestId: queuedId, targetServerId: 'srv-b' }));
    await new Promise((r) => setTimeout(r, 20));
    // Waiter times out while commit is still waiting on the session queue
    ctx.rpcs.get(queuedId)!.status = 'expired';
    releaseQueue();
    await heldChain;
    await execPromise;
    expect(ctx.subSessions.find((s) => s.id === 'w1')?.label).not.toBe('ShouldAbort');
    expect(finalizes.at(-1)).toMatchObject({ targetSession: 'deck_sub_w1', committed: false });

    // Case B: real cross-pod HTTP waiter + executor simulating PostgreSQL READ COMMITTED MVCC:
    // - While executor's single transaction holds uncommitted 'committing' row lock (650ms > old 500ms cap),
    //   waiter's SELECT still reads committed 'claimed', and waiter's expire UPDATE / DELETE throw 55P03.
    // - Concurrent generic cleanup also runs while status='committing' -> must NOT delete this row.
    // - Waiter MUST treat 55P03 as in-flight, drain until COMMIT, return HTTP 200 (NOT 504), and finalize(true).
    const remoteBridge = WsBridge.createIsolatedForTests('srv-b');
    vi.spyOn(remoteBridge, 'isDaemonConnected').mockReturnValue(false); // force cross-pod path on initiating pod
    ctx.servers.find((s) => s.id === 'srv-b')!.last_heartbeat = Date.now();
    const rebalancer = new DaemonPodRebalancer();
    vi.spyOn(rebalancer, 'isPgListening').mockReturnValue(true);
    let capturedCommitRpcId = '';
    let executorHoldsUncommittedLock = false;
    vi.spyOn(rebalancer, 'publishCollabRpcNotify').mockImplementation(async (_db, note) => {
      if (note.kind === 'req' && note.targetServerId === 'srv-b') {
        const rpcRow = ctx.rpcs.get(note.requestId);
        const parsed = rpcRow ? JSON.parse(rpcRow.request_json) as { phase?: string } : {};
        if (parsed.phase === 'commit') capturedCommitRpcId = note.requestId;
        void withCollabPodRuntimeForTests({
          rebalancer,
          getBridge: (sid) => (sid === 'srv-b' ? bridgeB : WsBridge.createIsolatedForTests(sid)),
          askOwnedDaemonFn: async (_sid, msg) => ({ reply: { ok: true, sessionName: String(msg.targetSession), sessionKind: 'sub', label: msg.label, labelVersion: { epoch: 'epQ', seq: 2 } } }),
        }, () => handleCollabRpcOnPod(ctx.db, note));
      } else if (note.kind === 'res') {
        void rebalancer.handleCollabRpcPayload(JSON.stringify({ ...note, originPodId: 'pod-b', ts: Date.now() }));
      }
      return true;
    });
    let resolveCommitStarted!: () => void;
    const commitStarted = new Promise<void>((r) => { resolveCommitStarted = r; });
    const origRegisterWaiter = rebalancer.registerCollabRpcWaiter.bind(rebalancer);
    vi.spyOn(rebalancer, 'registerCollabRpcWaiter').mockImplementation((requestId, timeoutMs) => {
      const rpcRow = ctx.rpcs.get(requestId);
      const parsed = rpcRow ? JSON.parse(rpcRow.request_json) as { phase?: string } : {};
      if (parsed.phase === 'commit') {
        // Force the waiter to time out immediately AFTER executor enters its uncommitted transaction.
        return commitStarted.then(() => false);
      }
      return origRegisterWaiter(requestId, timeoutMs);
    });
    const makeLockTimeoutError = () => Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
    const origQueryOne = ctx.db.queryOne.bind(ctx.db);
    vi.spyOn(ctx.db, 'queryOne').mockImplementation(async (sql, params) => {
      if (executorHoldsUncommittedLock && params?.[0] === capturedCommitRpcId) {
        if (sql.includes('SELECT status, response_json FROM cross_server_collab_rpc')) {
          // MVCC READ COMMITTED: uncommitted 'committing' is NOT visible to another connection yet.
          return { status: 'claimed', response_json: null } as never;
        }
        if (sql.includes("SET status = 'expired'") || sql.includes('DELETE FROM cross_server_collab_rpc')) {
          // Row lock is held by executor's uncommitted transaction -> PostgreSQL throws 55P03.
          throw makeLockTimeoutError();
        }
      }
      if (sql.includes('UPDATE sub_sessions SET') && params?.[0] === 'SlowCommitted') {
        executorHoldsUncommittedLock = true;
        // Wake the waiter so it hits MVCC 'claimed' + 55P03 lock timeout while this tx is uncommitted
        resolveCommitStarted();
        // Simulate DB row lock lasting 650ms (past the old 20x25ms = 500ms polling limit)
        await new Promise((r) => setTimeout(r, 650));
        // Concurrent generic cleanup runs while status='committing' -> must NOT delete this row
        await ctx.db.execute(
          'DELETE FROM cross_server_collab_rpc WHERE expires_at < $1 AND (status <> $2 OR expires_at < $3)',
          [Date.now() + 20_000, 'committing', Date.now() - 60_000],
        );
        expect(ctx.rpcs.get(capturedCommitRpcId)?.status).toBe('committing');
        const out = await origQueryOne(sql, params);
        // Simulate commit completing right after receipt UPDATE in handleCollabRpcOnPod
        setImmediate(() => { executorHoldsUncommittedLock = false; });
        return out;
      }
      return origQueryOne(sql, params);
    });
    const waitRes = await withCollabPodRuntimeForTests({
      rebalancer,
      getBridge: (sid) => (sid === 'srv-b' ? remoteBridge : makeConnectedBridge(sid)),
      askOwnedDaemonFn: async (_sid, msg) => ({ reply: { ok: true, sessionName: String(msg.targetSession), sessionKind: 'sub', label: msg.label, labelVersion: { epoch: 'epQ', seq: 2 } } }),
    }, () => ctx.app.request(`/api/collab${SESSION_CONTROL_COLLAB_PATHS.RENAME}?serverId=srv-b`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json', [SERVER_ID_HEADER]: 'srv-a' },
      body: JSON.stringify({ targetServerId: 'srv-b', targetSession: 'deck_sub_w1', label: 'SlowCommitted' }),
    }));
    expect(waitRes.status).toBe(200);
    expect(ctx.subSessions.find((s) => s.id === 'w1')?.label).toBe('SlowCommitted');
    expect(finalizes.at(-1)).toMatchObject({ targetSession: 'deck_sub_w1', committed: true });
  });

  it('finalizes a remote main label without premature get_sessions, converges on dropped finalize, rolls back label when receipt write fails, and aligns client/server timeout budgets', async () => {
    // End-to-end timeout ordering invariant
    expect(SESSION_RENAME_COMMIT_LOCK_TIMEOUT_MS).toBeLessThan(SESSION_RENAME_COMMIT_STATEMENT_TIMEOUT_MS);
    expect(SESSION_RENAME_COMMIT_STATEMENT_TIMEOUT_MS).toBeLessThan(SESSION_RENAME_COMMIT_DRAIN_MS);
    expect(SESSION_RENAME_CLIENT_TIMEOUT_MS).toBeGreaterThan(
      SESSION_RENAME_RPC_TIMEOUT_MS + 5_000 + SESSION_RENAME_COMMIT_DRAIN_MS,
    );

    const ctx = makeTestEnv();
    const bridgeB = makeConnectedBridge('srv-b');
    (bridgeB as unknown as { db: Database }).db = ctx.db;
    const daemonFrames: Array<Record<string, unknown>> = [];
    vi.spyOn(bridgeB as unknown as { sendToDaemon: (raw: string) => void }, 'sendToDaemon')
      .mockImplementation((raw) => { daemonFrames.push(JSON.parse(raw)); });
    const broadcasts: Array<Record<string, unknown>> = [];
    vi.spyOn(bridgeB as unknown as { broadcastToBrowsers: (raw: string) => void }, 'broadcastToBrowsers')
      .mockImplementation((raw) => { broadcasts.push(JSON.parse(raw)); });

    const res = await withCollabPodRuntimeForTests({
      rebalancer: new DaemonPodRebalancer(),
      getBridge: (sid) => (sid === 'srv-b' ? bridgeB : makeConnectedBridge(sid)),
      askOwnedDaemonFn: async (_sid, msg) => ({
        reply: { ok: true, sessionName: String(msg.targetSession), sessionKind: 'main', label: msg.label, labelVersion: { epoch: 'epMain', seq: 1 } },
      }),
    }, () => ctx.app.request(`/api/collab${SESSION_CONTROL_COLLAB_PATHS.RENAME}?serverId=srv-b`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json', [SERVER_ID_HEADER]: 'srv-a' },
      body: JSON.stringify({ targetServerId: 'srv-b', targetSession: 'deck_proj_brain', label: 'FinalMain' }),
    }));
    expect(res.status).toBe(200);
    expect(ctx.sessions.find((s) => s.server_id === 'srv-b')?.label).toBe('FinalMain');
    // MUST send RENAME_FINALIZE first and NEVER emit a premature get_sessions before daemon persists SQLite.
    expect(daemonFrames.some((f) => f.type === 'get_sessions')).toBe(false);
    expect(daemonFrames).toEqual([
      expect.objectContaining({
        type: SESSION_CONTROL_RPC_MSG.RENAME_FINALIZE,
        targetSession: 'deck_proj_brain',
        label: 'FinalMain',
        labelVersion: { epoch: 'epMain', seq: 1 },
        committed: true,
      }),
    ]);

    // Simulate lost finalize / reconnect: daemon reports stale session_list with seq 0 from same epoch.
    // Server MUST keep 'FinalMain' in live projection/broadcast AND replay RENAME_FINALIZE.
    daemonFrames.length = 0;
    broadcasts.length = 0;
    const relayB = (bridgeB as unknown as { relayToBrowsers: (msg: Record<string, unknown>) => void }).relayToBrowsers.bind(bridgeB);
    relayB({
      type: 'session_list',
      sessions: [{ name: 'deck_proj_brain', projectName: 'proj', role: 'brain', label: 'OldMain', labelVersion: { epoch: 'epMain', seq: 0 } }],
    });
    expect(broadcasts[0]?.sessions).toEqual([
      expect.objectContaining({ name: 'deck_proj_brain', label: 'FinalMain', labelVersion: { epoch: 'epMain', seq: 1 } }),
    ]);
    expect(daemonFrames).toEqual([
      expect.objectContaining({
        type: SESSION_CONTROL_RPC_MSG.RENAME_FINALIZE,
        targetSession: 'deck_proj_brain',
        label: 'FinalMain',
        labelVersion: { epoch: 'epMain', seq: 1 },
        committed: true,
      }),
    ]);

    // Once daemon converges and reports seq 1 with 'FinalMain', pending replay is cleared.
    daemonFrames.length = 0;
    relayB({
      type: 'session_list',
      sessions: [{ name: 'deck_proj_brain', projectName: 'proj', role: 'brain', label: 'FinalMain', labelVersion: { epoch: 'epMain', seq: 1 } }],
    });
    expect(daemonFrames).toHaveLength(0);

    // Atomic transaction rollback: if writing `status = 'completed'` receipt fails inside tx,
    // the sub-session label UPDATE MUST roll back and NO broadcast may fire.
    const txCtx = makeTestEnv();
    const origSubLabel = txCtx.subSessions.find((s) => s.id === 'w1')?.label;
    let failReceiptOnce = true;
    const origExec = txCtx.db.execute.bind(txCtx.db);
    txCtx.db.execute = (async (sql, params) => {
      if (failReceiptOnce && sql.includes('UPDATE cross_server_collab_rpc') && sql.includes("SET status = 'completed'")) {
        failReceiptOnce = false;
        throw new Error('receipt write failed');
      }
      return origExec(sql, params);
    }) as Database['execute'];
    txCtx.db.transaction = (async (fn) => {
      const subSnap = txCtx.subSessions.map((r) => ({ ...r }));
      const rpcSnap = new Map([...txCtx.rpcs.entries()].map(([k, v]) => [k, { ...v }]));
      try {
        return await fn(txCtx.db);
      } catch (err) {
        txCtx.subSessions.splice(0, txCtx.subSessions.length, ...subSnap);
        txCtx.rpcs.clear();
        for (const [k, v] of rpcSnap) txCtx.rpcs.set(k, v);
        throw err;
      }
    }) as Database['transaction'];

    const txBridge = makeConnectedBridge('srv-b');
    (txBridge as unknown as { db: Database }).db = txCtx.db;
    const txBroadcasts: Array<Record<string, unknown>> = [];
    vi.spyOn(txBridge as unknown as { broadcastToBrowsers: (raw: string) => void }, 'broadcastToBrowsers')
      .mockImplementation((raw) => { txBroadcasts.push(JSON.parse(raw)); });
    const txFinalizes: Array<Record<string, unknown>> = [];
    vi.spyOn(txBridge, 'sendSessionRenameFinalize').mockImplementation((p) => { txFinalizes.push(p as Record<string, unknown>); });

    const txRpcId = 'rpc-receipt-fail';
    txCtx.rpcs.set(txRpcId, {
      id: txRpcId,
      target_server_id: 'srv-b',
      kind: 'session_rename',
      request_json: JSON.stringify({ kind: 'session_rename', phase: 'commit', targetSession: 'deck_sub_w1', label: 'MustRollback', labelVersion: { epoch: 'epTx', seq: 1 }, timeoutMs: 5000 }),
      response_json: null,
      status: 'pending',
      expires_at: Date.now() + 10_000,
      completed_at: null,
    });
    await withCollabPodRuntimeForTests({
      rebalancer: new DaemonPodRebalancer(),
      getBridge: (sid) => (sid === 'srv-b' ? txBridge : WsBridge.createIsolatedForTests(sid)),
      askOwnedDaemonFn: async (_sid, msg) => ({
        reply: { ok: true, sessionName: String(msg.targetSession), sessionKind: 'sub', label: msg.label, labelVersion: { epoch: 'epTx', seq: 1 } },
      }),
    }, () => handleCollabRpcOnPod(txCtx.db, { kind: 'req', requestId: txRpcId, targetServerId: 'srv-b' }));

    expect(txCtx.subSessions.find((s) => s.id === 'w1')?.label).toBe(origSubLabel);
    expect(txBroadcasts).toHaveLength(0);
    expect(txFinalizes.at(-1)).toMatchObject({ targetSession: 'deck_sub_w1', committed: false });
    expect(txCtx.rpcs.get(txRpcId)?.status).toBe('completed');
    expect(JSON.parse(txCtx.rpcs.get(txRpcId)?.response_json ?? '{}')).toMatchObject({ ok: false });
  });

  it('sets deadlines on the real Database transaction wrapper and isolates replaced sessions and post-restart null clears', async () => {
    const sqlLog: string[] = [];
    const fakeClient = {
      query: async (sql: string, params?: unknown[]) => {
        const norm = sql.replace(/\s+/g, ' ').trim();
        sqlLog.push(norm);
        if (norm.startsWith('UPDATE sub_sessions SET')) {
          return { rows: [{ updated_at: Date.now() }], rowCount: 1 };
        }
        if (norm.startsWith('UPDATE cross_server_collab_rpc') && norm.includes("SET status = 'committing'")) {
          return { rows: [{ id: String(params?.[0]) }], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      },
      release: () => {},
    };
    const fakePool = { connect: async () => fakeClient };
    const realDb = new Database(fakePool as never, fakePool as never);
    const txBridge = makeConnectedBridge('srv-real');
    vi.spyOn(txBridge as unknown as { broadcastToBrowsers: (raw: string) => void }, 'broadcastToBrowsers').mockImplementation(() => {});

    const res = await txBridge.applyConfirmedSessionLabel(realDb, {
      sessionName: 'deck_sub_w1',
      sessionKind: 'sub',
      subId: 'w1',
      label: 'RealTxLabel',
      labelVersion: { epoch: 'epReal', seq: 1 },
      sessionInstanceId: 'inst-real',
      transactional: true,
      beforeWrite: async (tx) => Boolean(await tx.queryOne(
        "UPDATE cross_server_collab_rpc SET status = 'committing' WHERE id = $1 AND status = 'claimed' AND expires_at > $2 RETURNING id",
        ['rpc-1', Date.now()],
      )),
      afterWrite: async (tx) => {
        await tx.execute(
          "UPDATE cross_server_collab_rpc SET status = 'completed', response_json = $2, completed_at = $3 WHERE id = $1 AND status IN ('claimed', 'committing')",
          ['rpc-1', '{}', Date.now()],
        );
      },
    });
    expect(res).toEqual({ applied: true });
    expect(sqlLog).toEqual([
      'BEGIN',
      `SET LOCAL lock_timeout = '${SESSION_RENAME_COMMIT_LOCK_TIMEOUT_MS}ms'`,
      `SET LOCAL statement_timeout = '${SESSION_RENAME_COMMIT_STATEMENT_TIMEOUT_MS}ms'`,
      expect.stringContaining("UPDATE cross_server_collab_rpc SET status = 'committing'"),
      expect.stringMatching(/^SET LOCAL lock_timeout = '\d+ms'$/),
      expect.stringMatching(/^SET LOCAL statement_timeout = '\d+ms'$/),
      expect.stringContaining('UPDATE sub_sessions SET label = $1'),
      expect.stringMatching(/^SET LOCAL lock_timeout = '\d+ms'$/),
      expect.stringMatching(/^SET LOCAL statement_timeout = '\d+ms'$/),
      expect.stringContaining("UPDATE cross_server_collab_rpc SET status = 'completed'"),
      'COMMIT',
    ]);

    // Lost finalize + daemon restart (new epoch, seq 0, same sessionInstanceId): explicit null clear MUST NOT revert to old non-null label
    const ctx = makeTestEnv();
    const bridgeB = makeConnectedBridge('srv-b');
    (bridgeB as unknown as { db: Database }).db = ctx.db;
    const daemonFrames: Array<Record<string, unknown>> = [];
    const broadcasts: Array<Record<string, unknown>> = [];
    vi.spyOn(bridgeB as unknown as { sendToDaemon: (raw: string) => void }, 'sendToDaemon').mockImplementation((raw) => { daemonFrames.push(JSON.parse(raw)); });
    vi.spyOn(bridgeB as unknown as { broadcastToBrowsers: (raw: string) => void }, 'broadcastToBrowsers').mockImplementation((raw) => { broadcasts.push(JSON.parse(raw)); });

    await bridgeB.applyConfirmedSessionLabel(ctx.db, {
      sessionName: 'deck_proj_brain', sessionKind: 'main', label: null, labelVersion: { epoch: 'epA', seq: 1 }, sessionInstanceId: 'inst-1',
    });
    bridgeB.sendSessionRenameFinalize({ targetSession: 'deck_proj_brain', label: null, labelVersion: { epoch: 'epA', seq: 1 }, sessionInstanceId: 'inst-1', committed: true });
    daemonFrames.length = 0;
    broadcasts.length = 0;
    const relayB = (bridgeB as unknown as { relayToBrowsers: (msg: Record<string, unknown>) => void }).relayToBrowsers.bind(bridgeB);
    relayB({
      type: 'session_list',
      sessions: [{ name: 'deck_proj_brain', projectName: 'proj', role: 'brain', label: 'StaleBeforeRestart', labelVersion: { epoch: 'epB', seq: 0 }, sessionInstanceId: 'inst-1' }],
    });
    expect((broadcasts[0]?.sessions as Array<Record<string, unknown>>)?.[0]?.label).toBeUndefined();
    expect(daemonFrames).toHaveLength(0);

    // Sub-session lost finalize (explicit null) + daemon restart (new epoch, seq 0, same sessionInstanceId) MUST NOT write stale label back to PG
    await bridgeB.applyConfirmedSessionLabel(ctx.db, {
      sessionName: 'deck_sub_w1', sessionKind: 'sub', subId: 'w1', label: null, labelVersion: { epoch: 'epA', seq: 1 }, sessionInstanceId: 'sub-inst-1',
    });
    bridgeB.sendSessionRenameFinalize({ targetSession: 'deck_sub_w1', label: null, labelVersion: { epoch: 'epA', seq: 1 }, sessionInstanceId: 'sub-inst-1', committed: true });
    relayB({
      type: 'subsession.sync', id: 'w1', sessionType: 'claude-code-sdk', label: 'StaleSubBeforeRestart', labelVersion: { epoch: 'epB', seq: 0 }, sessionInstanceId: 'sub-inst-1',
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(ctx.subSessions.find((s) => s.id === 'w1')?.label).toBeNull();

    // Replaced same-name session (different sessionInstanceId) clears obsolete pending finalize and NEVER receives old label
    daemonFrames.length = 0;
    broadcasts.length = 0;
    relayB({
      type: 'session_list',
      sessions: [{ name: 'deck_proj_brain', projectName: 'proj', role: 'brain', label: 'FreshInstance', labelVersion: { epoch: 'epB', seq: 0 }, sessionInstanceId: 'inst-2' }],
    });
    expect((broadcasts[0]?.sessions as Array<Record<string, unknown>>)?.[0]?.label).toBe('FreshInstance');
    expect(daemonFrames).toHaveLength(0);
  });
});
