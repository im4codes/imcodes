import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/index.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { sha256Hex, signJwt } from '../src/security/crypto.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import {
  QUICK_COLLAB_API_PATH,
  QUICK_COLLAB_LIMITS,
  QUICK_COLLAB_TARGET_KINDS,
} from '../../shared/quick-collab-agents.js';
import { __setQuickCollabRuntimeDepsForTests } from '../src/routes/quick-collab.js';
import { ensureSameProjectMainQuickCollabAgents } from '../src/routes/quick-collab-auto-sync.js';
import { activeUserAnswer } from './helpers/user-status.js';

interface ServerRow {
  id: string;
  node_id: string | null;
  user_id: string;
  team_id: string | null;
  name: string;
  token_hash: string;
  status: string;
  last_heartbeat_at: number | null;
  node_role: string | null;
  revoked_at: number | null;
  created_at: number;
}

interface SessionRow {
  id: string;
  server_id: string;
  name: string;
  project_name: string | null;
  project_dir: string | null;
  label: string | null;
  role: string;
  agent_type: string;
  state: string;
  created_at: number;
}

interface SubSessionRow {
  id: string;
  server_id: string;
  type: string;
  label: string | null;
  parent_session: string;
  closed_at: number | null;
  execution_clone_metadata: unknown;
  created_at: number;
}

interface AgentRow {
  id: string;
  user_id: string;
  host_server_id: string;
  host_session_key: string;
  target_server_id: string;
  target_session_key: string;
  target_session_id: string | null;
  target_kind: 'main' | 'sub';
  custom_alias: string | null;
  sort_order: number;
  created_at: number;
  updated_at: number;
}

interface DismissalRow {
  user_id: string;
  host_server_id: string;
  host_session_key: string;
  target_server_id: string;
  target_session_key: string;
  dismissed_at: number;
}

interface ShareRow {
  id: string;
  grantee_user_id: string;
  server_id: string;
  role: 'participant' | 'viewer';
  scope: 'server' | 'sessions';
  session_name: string | null;
  sub_session_id: string | null;
  revoked_at: number | null;
  expires_at: number | null;
}

function createFakeAutoSyncDb(nowMs: number) {
  const users = new Map<string, { id: string; role: string; status: string }>([
    ['u-1', { id: 'u-1', role: 'owner', status: 'active' }],
    ['u-2', { id: 'u-2', role: 'member', status: 'active' }],
  ]);

  const servers: ServerRow[] = [
    { id: 'srv-1', node_id: null, user_id: 'u-1', team_id: null, name: 'local-srv', token_hash: sha256Hex('tok-1'), status: 'online', last_heartbeat_at: nowMs, node_role: null, revoked_at: null, created_at: 1 },
    { id: 'srv-2', node_id: null, user_id: 'u-1', team_id: null, name: 'peer-online', token_hash: sha256Hex('tok-2'), status: 'online', last_heartbeat_at: nowMs, node_role: null, revoked_at: null, created_at: 2 },
    { id: 'srv-3', node_id: null, user_id: 'u-1', team_id: null, name: 'peer-offline', token_hash: sha256Hex('tok-3'), status: 'offline', last_heartbeat_at: nowMs - 600_000, node_role: null, revoked_at: null, created_at: 3 },
    { id: 'srv-revoked', node_id: null, user_id: 'u-1', team_id: null, name: 'revoked-srv', token_hash: sha256Hex('tok-rev'), status: 'online', last_heartbeat_at: nowMs, node_role: null, revoked_at: nowMs - 1000, created_at: 4 },
    { id: 'srv-ctrl', node_id: '1234567890', user_id: 'u-1', team_id: null, name: 'controlled-node', token_hash: sha256Hex('tok-ctrl'), status: 'online', last_heartbeat_at: nowMs, node_role: 'controlled', revoked_at: null, created_at: 5 },
    { id: 'srv-unauth', node_id: null, user_id: 'u-2', team_id: null, name: 'u2-private', token_hash: sha256Hex('tok-u2'), status: 'online', last_heartbeat_at: nowMs, node_role: null, revoked_at: null, created_at: 6 },
  ];

  const sessions: SessionRow[] = [
    // Host session on srv-1 (project imcodes)
    { id: 's-host', server_id: 'srv-1', name: 'deck_cd_brain', project_name: 'imcodes', project_dir: '/home/k/codedeck/codedeck', label: 'CD Host', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 1 },
    // Same-server same-project main session
    { id: 's-same-srv', server_id: 'srv-1', name: 'deck_cd2_brain', project_name: 'imcodes', project_dir: '/home/k/codedeck/codedeck', label: 'CD Local Peer', role: 'brain', agent_type: 'codex-sdk', state: 'idle', created_at: 2 },
    // Same-server legacy worker (must NEVER be auto-added)
    { id: 's-worker', server_id: 'srv-1', name: 'deck_cd_w1', project_name: 'imcodes', project_dir: '/home/k/codedeck/codedeck', label: 'Worker', role: 'w1', agent_type: 'codex-sdk', state: 'idle', created_at: 3 },
    // Cross-server same-project main (online)
    { id: 's-peer-on', server_id: 'srv-2', name: 'deck_cd_brain', project_name: 'imcodes', project_dir: '/Users/k/codes/codedeck/codedeck', label: 'CD Peer Online', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 4 },
    // Cross-server same-project main (offline)
    { id: 's-peer-off', server_id: 'srv-3', name: 'deck_cd_brain', project_name: 'imcodes', project_dir: '/home/k1/codedeck/codedeck', label: 'CD Peer Offline', role: 'brain', agent_type: 'codex-sdk', state: 'idle', created_at: 5 },
    // Cross-project main on srv-1 (must NEVER be auto-added)
    { id: 's-ops', server_id: 'srv-1', name: 'deck_ops_brain', project_name: 'ops', project_dir: '/home/k/ops', label: 'Ops', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 6 },
    // Revoked server same-project main (must NEVER be auto-added)
    { id: 's-rev', server_id: 'srv-revoked', name: 'deck_cd_brain', project_name: 'imcodes', project_dir: '/home/k/codedeck/codedeck', label: 'Revoked', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 7 },
    // Controlled node same-project main (must NEVER be auto-added)
    { id: 's-ctrl', server_id: 'srv-ctrl', name: 'deck_cd_brain', project_name: 'imcodes', project_dir: '/home/k/codedeck/codedeck', label: 'Ctrl', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 8 },
    // Unauthorized u-2 server same-project main (must NEVER be auto-added for u-1)
    { id: 's-u2', server_id: 'srv-unauth', name: 'deck_cd_brain', project_name: 'imcodes', project_dir: '/home/u2/codedeck/codedeck', label: 'U2 Private', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 9 },
    // Empty metadata host + empty metadata peer (must fail closed!)
    { id: 's-empty-host', server_id: 'srv-1', name: 'deck_empty_brain', project_name: '', project_dir: null, label: 'Empty Host', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 10 },
    { id: 's-empty-peer', server_id: 'srv-2', name: 'deck_empty_brain', project_name: '', project_dir: '', label: 'Empty Peer', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 11 },
  ];

  const subSessions: SubSessionRow[] = [
    { id: 'sub1', server_id: 'srv-1', type: 'codex-sdk', label: 'Own Sub', parent_session: 'deck_cd_brain', closed_at: null, execution_clone_metadata: null, created_at: 1 },
    { id: 'sub2', server_id: 'srv-2', type: 'claude-code-sdk', label: 'Peer Sub', parent_session: 'deck_cd_brain', closed_at: null, execution_clone_metadata: null, created_at: 2 },
  ];

  const agents: AgentRow[] = [];
  const dismissals: DismissalRow[] = [];
  const shares: ShareRow[] = [];
  let inFlightYieldCount = 0;
  let failNextDismissalInsert = false;
  let failNextDismissalDelete = false;
  let onAfterDiscoveryHook: (() => Promise<void>) | null = null;
  let lockChain: Promise<void> = Promise.resolve();
  const heldLocks = new Map<string, () => void>();
  let lockAcquireCount = 0;

  async function acquireFakeLock(key: string): Promise<() => void> {
    lockAcquireCount += 1;
    let release!: () => void;
    const prev = lockChain;
    lockChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    heldLocks.set(key, release);
    return release;
  }

  async function query<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
    txState?: {
      agents: AgentRow[];
      dismissals: DismissalRow[];
      releases: Array<() => void>;
    },
  ): Promise<T[]> {
    const s = sql.replace(/\s+/g, ' ').trim();
    const aStore = txState?.agents ?? agents;
    const dStore = txState?.dismissals ?? dismissals;
    const userStatus = activeUserAnswer(s);
    if (userStatus) return [userStatus] as T[];

    if (s.includes('pg_advisory_xact_lock')) {
      const release = await acquireFakeLock(String(params[0] ?? ''));
      if (txState) {
        txState.releases.push(release);
      } else {
        release();
      }
      return [{ pg_advisory_xact_lock: '' }] as T[];
    }

    if (s.includes('FROM users WHERE id = $1')) {
      const u = users.get(String(params[0]));
      return (u ? [{ id: u.id, role: u.role, status: u.status }] : []) as T[];
    }
    if (s.includes('SELECT EXISTS (SELECT 1 FROM servers WHERE id = $1) AS exists')) {
      return [{ exists: servers.some((r) => r.id === params[0]) }] as T[];
    }
    if (s.includes('FROM sessions WHERE server_id = $1 AND name = $2') && s.includes('EXISTS')) {
      return [{ exists: sessions.some((r) => r.server_id === params[0] && r.name === params[1]) }] as T[];
    }
    if (s.includes('FROM servers WHERE id = $1 AND token_hash = $2')) {
      const srv = servers.find((r) => r.id === params[0] && r.token_hash === params[1] && r.revoked_at == null);
      if (!srv) return [] as T[];
      return [{ ...srv, owner_status: users.get(srv.user_id)?.status ?? 'active' }] as T[];
    }
    if (s.includes('FROM servers WHERE id = $1')) {
      const srv = servers.find((r) => r.id === params[0]);
      if (!srv) return [] as T[];
      return [{ ...srv, owner_status: users.get(srv.user_id)?.status ?? 'active' }] as T[];
    }
    if (s.includes('FROM servers WHERE token_hash = $1')) {
      const srv = servers.find((r) => r.token_hash === params[0] && r.revoked_at == null);
      if (!srv) return [] as T[];
      return [{ ...srv, owner_status: users.get(srv.user_id)?.status ?? 'active' }] as T[];
    }
    if (s.includes('FROM servers WHERE user_id = $1')) {
      return servers
        .filter((r) => r.user_id === params[0] && r.revoked_at == null && r.node_role !== 'controlled')
        .map((r) => ({ ...r, owner_status: users.get(r.user_id)?.status ?? 'active' })) as T[];
    }
    if (s.includes('FROM servers WHERE id = ANY($1::text[])')) {
      const ids = new Set((params[0] as string[]) ?? []);
      return servers
        .filter((r) => ids.has(r.id) && r.revoked_at == null && r.node_role !== 'controlled')
        .map((r) => ({ ...r, owner_status: users.get(r.user_id)?.status ?? 'active' })) as T[];
    }
    if (s.includes('FROM server_shares') || s.includes('FROM session_shares') || s.includes('FROM sub_session_shares')) {
      if (s.includes('UNION ALL') && s.includes('FROM session_shares')) {
        const nowParam = Number(params[0]);
        const uid = String(params[1]);
        return shares
          .filter((sh) => sh.grantee_user_id === uid && sh.revoked_at == null && (sh.expires_at == null || sh.expires_at > nowParam))
          .map((sh) => ({
            ...sh,
            target_user_id: sh.grantee_user_id,
            target_kind: sh.scope === 'server' ? 'server' : 'main',
          })) as T[];
      }
      if (s.includes('sub_session_shares')) return [] as T[];
      if (s.includes("role = 'viewer'")) return [] as T[];
      const uid = String(params.find((p) => typeof p === 'string' && p.startsWith('u-')) ?? '');
      const sid = s.includes('server_id = $') ? String(params.find((p) => typeof p === 'string' && p.startsWith('srv-')) ?? '') : '';
      return shares
        .filter((sh) => (
          (!uid || sh.grantee_user_id === uid)
          && (!sid || sh.server_id === sid)
          && sh.revoked_at == null
          && (sh.expires_at == null || sh.expires_at > nowMs)
        ))
        .map((sh) => ({
          ...sh,
          target_user_id: sh.grantee_user_id,
          target_kind: sh.scope === 'server' ? 'server' : 'main',
        })) as T[];
    }
    if (s.includes('FROM team_memberships') || s.includes('FROM org_memberships') || s.includes('FROM team_members')) {
      return [] as T[];
    }
    if (s.includes('FROM machine_groups') || s.includes('FROM machine_group_members')) {
      return [] as T[];
    }
    if (s.includes('FROM sessions WHERE server_id = $1 AND name = $2')) {
      return sessions.filter((r) => r.server_id === params[0] && r.name === params[1]) as T[];
    }
    if (s.includes('FROM sessions WHERE server_id = $1 AND NOT starts_with(name, $2)')) {
      const prefix = String(params[1] ?? '');
      const matched = sessions
        .filter((r) => r.server_id === params[0] && !r.name.startsWith(prefix))
        .sort((a, b) => a.created_at - b.created_at);
      if (params[0] === 'srv-3' && onAfterDiscoveryHook) {
        const fn = onAfterDiscoveryHook;
        onAfterDiscoveryHook = null;
        await fn();
      }
      return matched as T[];
    }
    if (s.includes('FROM sessions WHERE server_id = ANY($1::text[]) AND name = ANY($2::text[])')) {
      const sIds = new Set(params[0] as string[]);
      const names = new Set(params[1] as string[]);
      return sessions.filter((r) => sIds.has(r.server_id) && names.has(r.name)) as T[];
    }
    if (s.includes('FROM sessions WHERE server_id = ANY($1::text[])')) {
      const sIds = new Set(params[0] as string[]);
      return sessions.filter((r) => sIds.has(r.server_id)) as T[];
    }
    if (s.includes('FROM sub_sessions WHERE server_id = $1 AND id = $2')) {
      return subSessions.filter((r) => r.server_id === params[0] && r.id === params[1]) as T[];
    }
    if (s.includes('FROM sub_sessions WHERE server_id = $1')) {
      return subSessions.filter((r) => r.server_id === params[0] && r.closed_at == null && r.execution_clone_metadata == null) as T[];
    }
    if (s.includes('FROM sub_sessions WHERE server_id = ANY($1::text[])')) {
      const sIds = new Set(params[0] as string[]);
      return subSessions.filter((r) => sIds.has(r.server_id) && r.closed_at == null) as T[];
    }
    if (s.includes('quick_collab_agent_dismissals')) {
      if (s.startsWith('SELECT ')) {
        return dStore
          .filter((d) => d.user_id === params[0] && d.host_server_id === params[1] && d.host_session_key === params[2])
          .map((d) => ({ target_server_id: d.target_server_id, target_session_key: d.target_session_key })) as T[];
      }
      if (s.startsWith('INSERT INTO quick_collab_agent_dismissals')) {
        if (failNextDismissalInsert) {
          failNextDismissalInsert = false;
          throw new Error('simulated dismissal write failure');
        }
        const existing = dStore.find((d) => (
          d.user_id === params[0]
          && d.host_server_id === params[1]
          && d.host_session_key === params[2]
          && d.target_server_id === params[3]
          && d.target_session_key === params[4]
        ));
        if (existing) {
          existing.dismissed_at = Number(params[5]);
        } else {
          dStore.push({
            user_id: String(params[0]),
            host_server_id: String(params[1]),
            host_session_key: String(params[2]),
            target_server_id: String(params[3]),
            target_session_key: String(params[4]),
            dismissed_at: Number(params[5]),
          });
        }
        return [] as T[];
      }
      if (s.startsWith('DELETE FROM quick_collab_agent_dismissals')) {
        if (failNextDismissalDelete) {
          failNextDismissalDelete = false;
          throw new Error('simulated dismissal clear failure');
        }
        const idx = dStore.findIndex((d) => (
          d.user_id === params[0]
          && d.host_server_id === params[1]
          && d.host_session_key === params[2]
          && d.target_server_id === params[3]
          && d.target_session_key === params[4]
        ));
        if (idx !== -1) dStore.splice(idx, 1);
        return [] as T[];
      }
    }
    if (s.startsWith('SELECT COUNT(*) AS cnt FROM quick_collab_agents')) {
      const cnt = aStore.filter(
        (r) => r.user_id === params[0] && r.host_server_id === params[1] && r.host_session_key === params[2],
      ).length;
      return [{ cnt }] as T[];
    }
    if (s.startsWith('SELECT target_server_id, target_session_key')) {
      return aStore
        .filter((r) => r.user_id === params[0] && r.host_server_id === params[1] && r.host_session_key === params[2])
        .map((r) => ({
          target_server_id: r.target_server_id,
          target_session_key: r.target_session_key,
          sort_order: r.sort_order,
        })) as T[];
    }
    if (s.startsWith('DELETE FROM quick_collab_agents')) {
      const idx = aStore.findIndex((r) => (
        r.id === params[0]
        && r.user_id === params[1]
        && (params.length < 4 || (r.host_server_id === params[2] && r.host_session_key === params[3]))
      ));
      if (idx === -1) return [] as T[];
      const [removed] = aStore.splice(idx, 1);
      return [removed!] as T[];
    }
    if (s.startsWith('SELECT ') && s.includes('FROM quick_collab_agents WHERE id = $1 AND user_id = $2 AND host_server_id = $3 AND host_session_key = $4')) {
      return aStore.filter(
        (r) => r.id === params[0] && r.user_id === params[1] && r.host_server_id === params[2] && r.host_session_key === params[3],
      ) as T[];
    }
    if (s.startsWith('SELECT ') && s.includes('FROM quick_collab_agents WHERE id = $1 AND user_id = $2')) {
      return aStore.filter((r) => r.id === params[0] && r.user_id === params[1]) as T[];
    }
    if (s.startsWith('SELECT ') && s.includes('FROM quick_collab_agents WHERE user_id = $1 AND host_server_id = $2 AND host_session_key = $3 AND target_server_id = $4 AND target_session_key = $5')) {
      return aStore.filter((r) => (
        r.user_id === params[0]
        && r.host_server_id === params[1]
        && r.host_session_key === params[2]
        && r.target_server_id === params[3]
        && r.target_session_key === params[4]
      )) as T[];
    }
    if (s.startsWith('SELECT ') && s.includes('FROM quick_collab_agents WHERE user_id = $1 AND host_server_id = $2 AND host_session_key = $3')) {
      return aStore
        .filter((r) => r.user_id === params[0] && r.host_server_id === params[1] && r.host_session_key === params[2])
        .sort((a, b) => a.sort_order - b.sort_order || a.created_at - b.created_at) as T[];
    }
    if (s.startsWith('INSERT INTO quick_collab_agents')) {
      if (inFlightYieldCount > 0) {
        await Promise.resolve();
      }
      // Enforce MAX_AGENTS_PER_WINDOW guard when present ($12)
      if (params.length >= 12) {
        const max = Number(params[11]);
        const currentCount = aStore.filter(
          (r) => r.user_id === params[1] && r.host_server_id === params[2] && r.host_session_key === params[3],
        ).length;
        if (currentCount >= max) return [] as T[];
      }
      // Enforce NOT EXISTS dismissal guard when present in SQL
      if (s.includes('NOT EXISTS') && s.includes('quick_collab_agent_dismissals')) {
        const isDismissed = dStore.some((d) => (
          d.user_id === params[1]
          && d.host_server_id === params[2]
          && d.host_session_key === params[3]
          && d.target_server_id === params[4]
          && d.target_session_key === params[5]
        ));
        if (isDismissed) return [] as T[];
      }
      // Enforce UNIQUE (user_id, host_server_id, host_session_key, target_server_id, target_session_key) ON CONFLICT DO NOTHING
      const duplicate = aStore.some((r) => (
        r.user_id === params[1]
        && r.host_server_id === params[2]
        && r.host_session_key === params[3]
        && r.target_server_id === params[4]
        && r.target_session_key === params[5]
      ));
      if (duplicate) return [] as T[];
      const row: AgentRow = {
        id: String(params[0]),
        user_id: String(params[1]),
        host_server_id: String(params[2]),
        host_session_key: String(params[3]),
        target_server_id: String(params[4]),
        target_session_key: String(params[5]),
        target_session_id: params[6] == null ? null : String(params[6]),
        target_kind: params[7] === 'sub' ? 'sub' : 'main',
        custom_alias: params[8] == null ? null : String(params[8]),
        sort_order: Number(params[9]),
        created_at: Number(params[10]),
        updated_at: Number(params[10]),
      };
      aStore.push(row);
      return [row] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_agents SET custom_alias = $1, target_session_id = COALESCE')) {
      const row = aStore.find((r) => r.id === params[3]);
      if (!row) return [] as T[];
      row.custom_alias = params[0] as string | null;
      if (params[1] != null) row.target_session_id = String(params[1]);
      row.updated_at = Number(params[2]);
      return [row] as T[];
    }
    return [] as T[];
  }

  const db = {
    query: (sql: string, params: unknown[] = []) => query(sql, params),
    async queryOne<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
      const rows = await query<T>(sql, params);
      return rows[0] ?? null;
    },
    async execute(sql: string, params: unknown[] = []): Promise<number> {
      await query(sql, params);
      return 1;
    },
    async transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
      // Snapshot & rollback semantics matching PostgreSQL READ COMMITTED + advisory locks.
      const staged = {
        agents: agents.map((r) => ({ ...r })),
        dismissals: dismissals.map((d) => ({ ...d })),
        releases: [] as Array<() => void>,
      };
      const txQuery = async <R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<R[]> => {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.includes('pg_advisory_xact_lock')) {
          const release = await acquireFakeLock(String(params[0] ?? ''));
          staged.releases.push(release);
          // Re-snapshot committed state AFTER acquiring the advisory lock (PostgreSQL READ COMMITTED behavior).
          staged.agents = agents.map((r) => ({ ...r }));
          staged.dismissals = dismissals.map((d) => ({ ...d }));
          return [{ pg_advisory_xact_lock: '' }] as R[];
        }
        return query<R>(sql, params, staged);
      };
      const txDb = {
        query: txQuery,
        async queryOne<R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<R | null> {
          const rows = await txQuery<R>(sql, params);
          return rows[0] ?? null;
        },
        async execute(sql: string, params: unknown[] = []): Promise<number> {
          await txQuery(sql, params);
          return 1;
        },
        async transaction<R>(inner: (t: Database) => Promise<R>): Promise<R> {
          return inner(txDb);
        },
      } as unknown as Database;
      try {
        const res = await fn(txDb);
        // Commit staged rows atomically before releasing lock.
        agents.length = 0;
        agents.push(...staged.agents);
        dismissals.length = 0;
        dismissals.push(...staged.dismissals);
        return res;
      } finally {
        for (const release of staged.releases) {
          release();
        }
      }
    },
  } as unknown as Database;

  return {
    db,
    servers,
    sessions,
    subSessions,
    agents,
    dismissals,
    shares,
    setInsertYield(enabled: boolean) {
      inFlightYieldCount = enabled ? 1 : 0;
    },
    setFailNextDismissalInsert(val: boolean) {
      failNextDismissalInsert = val;
    },
    setFailNextDismissalDelete(val: boolean) {
      failNextDismissalDelete = val;
    },
    setOnAfterDiscoveryHook(fn: (() => Promise<void>) | null) {
      onAfterDiscoveryHook = fn;
    },
    getLockAcquireCount() {
      return lockAcquireCount;
    },
    async runDiscoveryHookIfSet() {
      if (onAfterDiscoveryHook) {
        const fn = onAfterDiscoveryHook;
        onAfterDiscoveryHook = null;
        await fn();
      }
    },
  };
}

function makeEnv(db: Database): Env {
  return {
    NODE_ENV: 'test',
    DB: db,
    JWT_SIGNING_KEY: 'test-jwt-secret-key-at-least-32-bytes-long',
    BOT_ENCRYPTION_KEY: 'test-bot-key-0123456789abcdef012',
    PUBLIC_ORIGIN: 'https://test.example.com',
  } as unknown as Env;
}

describe('Quick-Collab auto same-project main-session sync & dismissal memory', () => {
  const nowMs = 1_760_000_000_000;
  let fake: ReturnType<typeof createFakeAutoSyncDb>;
  let app: ReturnType<typeof buildApp>;
  let env: Env;
  let jwtU1: string;
  let jwtU2: string;
  let broadcasts: Array<{ userId: string; hostServerId: string; hostSessionKey: string; count: number }>;

  beforeEach(() => {
    fake = createFakeAutoSyncDb(nowMs);
    env = makeEnv(fake.db);
    app = buildApp(env);
    jwtU1 = signJwt({ sub: 'u-1', role: 'owner', type: 'web' }, env.JWT_SIGNING_KEY, 3600);
    jwtU2 = signJwt({ sub: 'u-2', role: 'member', type: 'web' }, env.JWT_SIGNING_KEY, 3600);
    broadcasts = [];
    __setQuickCollabRuntimeDepsForTests({
      now: () => nowMs,
      getBridge: (serverId: string) => ({
        isDaemonConnected: () => serverId === 'srv-1' || serverId === 'srv-2' || serverId === 'srv-unauth',
        tryBroadcastToBrowsers: () => undefined,
        trySendQuickCollabFrame: () => true,
      }) as never,
      publishNotify: async (_db, payload) => {
        if ('count' in payload && typeof payload.count === 'number') {
          broadcasts.push({
            userId: payload.userId,
            hostServerId: payload.hostServerId,
            hostSessionKey: payload.hostSessionKey,
            count: payload.count,
          });
        }
        return true;
      },
    });
  });

  afterEach(() => {
    __setQuickCollabRuntimeDepsForTests(null);
  });

  it('auto-adds same-server and cross-server same-project main sessions while excluding subs, workers, cross-project, self, and unauthorized/revoked/controlled servers', async () => {
    const res = await app.request(
      `${QUICK_COLLAB_API_PATH}/agents?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: { Authorization: `Bearer ${jwtU1}` } },
      makeEnv(fake.db),
    );
    expect(res.status).toBe(200);
    const data = await res.json() as { agents: Array<{ targetServerId: string; targetSessionKey: string; targetKind: string; sortOrder: number }> };
    const keys = data.agents.map((a) => `${a.targetServerId}:${a.targetSessionKey}`);
    // Deterministic order: online first (srv-1, srv-2), then offline (srv-3)
    expect(keys).toEqual([
      'srv-1:deck_cd2_brain',
      'srv-2:deck_cd_brain',
      'srv-3:deck_cd_brain',
    ]);
    for (const agent of data.agents) {
      expect(agent.targetKind).toBe(QUICK_COLLAB_TARGET_KINDS.MAIN);
    }
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0]?.count).toBe(3);

    // Second read is idempotent and does NOT broadcast again
    const res2 = await app.request(
      `${QUICK_COLLAB_API_PATH}/agents?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: { Authorization: `Bearer ${jwtU1}` } },
      makeEnv(fake.db),
    );
    expect(res2.status).toBe(200);
    const data2 = await res2.json() as { agents: Array<{ targetServerId: string; targetSessionKey: string }> };
    expect(data2.agents).toHaveLength(3);
    expect(broadcasts).toHaveLength(1);
  });

  it('persists dismissal on DELETE /agents/:id and POST /mcp/remove, keeps target in GET /candidates, and clears dismissal on manual re-add', async () => {
    const listRes = await app.request(
      `${QUICK_COLLAB_API_PATH}/agents?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: { Authorization: `Bearer ${jwtU1}` } },
      makeEnv(fake.db),
    );
    const initial = (await listRes.json() as { agents: Array<{ id: string; targetServerId: string; targetSessionKey: string }> }).agents;
    const peerOnline = initial.find((a) => a.targetServerId === 'srv-2')!;
    const peerOffline = initial.find((a) => a.targetServerId === 'srv-3')!;

    // 1. Delete via HTTP DELETE /agents/:id
    const delRes = await app.request(
      `${QUICK_COLLAB_API_PATH}/agents/${peerOnline.id}`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${jwtU1}` } },
      makeEnv(fake.db),
    );
    expect(delRes.status).toBe(200);
    expect(fake.dismissals.some((d) => d.target_server_id === 'srv-2' && d.target_session_key === 'deck_cd_brain')).toBe(true);

    // 2. Delete via daemon MCP POST /mcp/remove
    const mcpRmRes = await app.request(
      `${QUICK_COLLAB_API_PATH}/mcp/remove`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer tok-1',
          'Content-Type': 'application/json',
          [SERVER_ID_HEADER]: 'srv-1',
        },
        body: JSON.stringify({
          hostSessionKey: 'deck_cd_brain',
          targetServerId: 'srv-3',
          targetSessionKey: peerOffline.targetSessionKey,
        }),
      },
      makeEnv(fake.db),
    );
    expect(mcpRmRes.status).toBe(200);
    expect(fake.dismissals.some((d) => d.target_server_id === 'srv-3' && d.target_session_key === 'deck_cd_brain')).toBe(true);

    // 3. Subsequent GET /agents and POST /mcp/list do NOT re-add dismissed targets
    const afterGet = await app.request(
      `${QUICK_COLLAB_API_PATH}/agents?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: { Authorization: `Bearer ${jwtU1}` } },
      makeEnv(fake.db),
    );
    const afterGetKeys = ((await afterGet.json()) as { agents: Array<{ targetServerId: string; targetSessionKey: string }> }).agents
      .map((a) => `${a.targetServerId}:${a.targetSessionKey}`);
    expect(afterGetKeys).toEqual(['srv-1:deck_cd2_brain']);

    const afterMcp = await app.request(
      `${QUICK_COLLAB_API_PATH}/mcp/list`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer tok-1',
          'Content-Type': 'application/json',
          [SERVER_ID_HEADER]: 'srv-1',
        },
        body: JSON.stringify({ hostSessionKey: 'deck_cd_brain' }),
      },
      makeEnv(fake.db),
    );
    expect(afterMcp.status).toBe(200);
    const afterMcpKeys = ((await afterMcp.json()) as { agents: Array<{ targetServerId: string; targetSessionKey: string }> }).agents
      .map((a) => `${a.targetServerId}:${a.targetSessionKey}`);
    expect(afterMcpKeys).toEqual(['srv-1:deck_cd2_brain']);

    // 4. GET /candidates STILL exposes dismissed targets with alreadyAdded: false
    const candRes = await app.request(
      `${QUICK_COLLAB_API_PATH}/candidates?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: { Authorization: `Bearer ${jwtU1}` } },
      makeEnv(fake.db),
    );
    expect(candRes.status).toBe(200);
    const cands = await candRes.json() as {
      remoteServers: Array<{ serverId: string; sessions: Array<{ sessionKey: string; alreadyAdded: boolean }> }>;
    };
    const srv2Cand = cands.remoteServers.find((s) => s.serverId === 'srv-2')?.sessions.find((x) => x.sessionKey === 'deck_cd_brain');
    expect(srv2Cand?.alreadyAdded).toBe(false);

    // 5. Manual re-add via POST /agents clears dismissal record
    const reAddRes = await app.request(
      `${QUICK_COLLAB_API_PATH}/agents`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwtU1}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hostServerId: 'srv-1',
          hostSessionKey: 'deck_cd_brain',
          targetServerId: 'srv-2',
          targetSessionKey: 'deck_cd_brain',
        }),
      },
      makeEnv(fake.db),
    );
    expect(reAddRes.status).toBe(201);
    expect(fake.dismissals.some((d) => d.target_server_id === 'srv-2')).toBe(false);
    expect(fake.dismissals.some((d) => d.target_server_id === 'srv-3')).toBe(true);

    // 6. Manual re-add via POST /mcp/add clears remaining dismissal record
    const mcpReAdd = await app.request(
      `${QUICK_COLLAB_API_PATH}/mcp/add`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer tok-1',
          'Content-Type': 'application/json',
          [SERVER_ID_HEADER]: 'srv-1',
        },
        body: JSON.stringify({
          hostSessionKey: 'deck_cd_brain',
          targetServerId: 'srv-3',
          targetSessionKey: 'deck_cd_brain',
        }),
      },
      makeEnv(fake.db),
    );
    expect(mcpReAdd.status).toBe(200);
    expect(fake.dismissals).toHaveLength(0);
  });

  it('auto-adds via POST /mcp/list on cold empty roster', async () => {
    const res = await app.request(
      `${QUICK_COLLAB_API_PATH}/mcp/list`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer tok-1',
          'Content-Type': 'application/json',
          [SERVER_ID_HEADER]: 'srv-1',
        },
        body: JSON.stringify({ hostSessionKey: 'deck_cd_brain' }),
      },
      makeEnv(fake.db),
    );
    expect(res.status).toBe(200);
    const data = await res.json() as { agents: Array<{ targetServerId: string; targetSessionKey: string }> };
    expect(data.agents.map((a) => `${a.targetServerId}:${a.targetSessionKey}`)).toEqual([
      'srv-1:deck_cd2_brain',
      'srv-2:deck_cd_brain',
      'srv-3:deck_cd_brain',
    ]);
  });

  it('does not auto-add for sub-session or worker hosts, and fails closed when host metadata is empty', async () => {
    const subRes = await ensureSameProjectMainQuickCollabAgents(fake.db, {
      userId: 'u-1',
      hostServerId: 'srv-1',
      hostSessionKey: 'deck_sub_sub1',
      now: nowMs,
    });
    expect(subRes.addedCount).toBe(0);

    const workerRes = await ensureSameProjectMainQuickCollabAgents(fake.db, {
      userId: 'u-1',
      hostServerId: 'srv-1',
      hostSessionKey: 'deck_cd_w1',
      now: nowMs,
    });
    expect(workerRes.addedCount).toBe(0);

    const emptyRes = await app.request(
      `${QUICK_COLLAB_API_PATH}/agents?hostServerId=srv-1&hostSessionKey=deck_empty_brain`,
      { headers: { Authorization: `Bearer ${jwtU1}` } },
      makeEnv(fake.db),
    );
    expect(emptyRes.status).toBe(200);
    const emptyData = await emptyRes.json() as { agents: unknown[] };
    expect(emptyData.agents).toEqual([]);
    expect(fake.agents).toHaveLength(0);
  });

  it('respects MAX_AGENTS_PER_WINDOW without overwriting existing pinned agents and adds deterministically by remaining quota', async () => {
    // Fill 49 existing manual pinned rows with custom aliases
    for (let i = 0; i < QUICK_COLLAB_LIMITS.MAX_AGENTS_PER_WINDOW - 1; i++) {
      fake.agents.push({
        id: `qca_manual_${i}`,
        user_id: 'u-1',
        host_server_id: 'srv-1',
        host_session_key: 'deck_cd_brain',
        target_server_id: 'srv-manual',
        target_session_key: `deck_m${i}_brain`,
        target_session_id: null,
        target_kind: 'main',
        custom_alias: `Manual ${i}`,
        sort_order: i,
        created_at: nowMs - 1000 + i,
        updated_at: nowMs - 1000 + i,
      });
    }

    const res = await app.request(
      `${QUICK_COLLAB_API_PATH}/agents?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: { Authorization: `Bearer ${jwtU1}` } },
      makeEnv(fake.db),
    );
    expect(res.status).toBe(200);
    const data = await res.json() as { agents: Array<{ targetServerId: string; targetSessionKey: string; customAlias: string | null; sortOrder: number }> };
    expect(data.agents).toHaveLength(QUICK_COLLAB_LIMITS.MAX_AGENTS_PER_WINDOW);
    expect(data.agents[0]?.customAlias).toBe('Manual-0');
    const added = data.agents[QUICK_COLLAB_LIMITS.MAX_AGENTS_PER_WINDOW - 1]!;
    expect(`${added.targetServerId}:${added.targetSessionKey}`).toBe('srv-1:deck_cd2_brain');
    expect(added.sortOrder).toBe(QUICK_COLLAB_LIMITS.MAX_AGENTS_PER_WINDOW - 1);

    // Already full -> 0 additional inserts on subsequent read
    const fullAgain = await ensureSameProjectMainQuickCollabAgents(fake.db, {
      userId: 'u-1',
      hostServerId: 'srv-1',
      hostSessionKey: 'deck_cd_brain',
      now: nowMs,
    });
    expect(fullAgain.addedCount).toBe(0);
    expect(fake.agents).toHaveLength(QUICK_COLLAB_LIMITS.MAX_AGENTS_PER_WINDOW);
  });

  it('handles concurrent GET /agents calls idempotently without duplicate rows or errors', async () => {
    fake.setInsertYield(true);
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => app.request(
        `${QUICK_COLLAB_API_PATH}/agents?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
        { headers: { Authorization: `Bearer ${jwtU1}` } },
        makeEnv(fake.db),
      )),
    );
    for (const r of responses) {
      expect(r.status).toBe(200);
    }
    expect(fake.agents).toHaveLength(3);
    const uniqueKeys = new Set(fake.agents.map((a) => `${a.target_server_id}:${a.target_session_key}`));
    expect(uniqueKeys.size).toBe(3);
  });

  it('isolates auto-sync and dismissal memory strictly per user_id', async () => {
    // Share srv-1 (host + deck_cd2_brain) and srv-2 (deck_cd_brain) with u-2 as participant
    fake.shares.push(
      { id: 'sh-1', grantee_user_id: 'u-2', server_id: 'srv-1', role: 'participant', scope: 'server', session_name: null, sub_session_id: null, revoked_at: null, expires_at: null },
      { id: 'sh-2', grantee_user_id: 'u-2', server_id: 'srv-2', role: 'participant', scope: 'server', session_name: null, sub_session_id: null, revoked_at: null, expires_at: null },
    );

    // User 1 loads and dismisses srv-2:deck_cd_brain
    const u1List = await app.request(
      `${QUICK_COLLAB_API_PATH}/agents?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: { Authorization: `Bearer ${jwtU1}` } },
      makeEnv(fake.db),
    );
    const u1Peer = ((await u1List.json()) as { agents: Array<{ id: string; targetServerId: string }> }).agents
      .find((a) => a.targetServerId === 'srv-2')!;
    const u1Del = await app.request(
      `${QUICK_COLLAB_API_PATH}/agents/${u1Peer.id}`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${jwtU1}` } },
      makeEnv(fake.db),
    );
    expect(u1Del.status).toBe(200);

    // User 2 loads the same host session and MUST still auto-receive srv-2:deck_cd_brain (and NOT srv-3 which is unshared!)
    const u2List = await app.request(
      `${QUICK_COLLAB_API_PATH}/agents?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: { Authorization: `Bearer ${jwtU2}` } },
      makeEnv(fake.db),
    );
    expect(u2List.status).toBe(200);
    const u2Keys = ((await u2List.json()) as { agents: Array<{ targetServerId: string; targetSessionKey: string }> }).agents
      .map((a) => `${a.targetServerId}:${a.targetSessionKey}`);
    expect(u2Keys).toContain('srv-2:deck_cd_brain');
    expect(u2Keys).toContain('srv-1:deck_cd2_brain');
    expect(u2Keys).not.toContain('srv-3:deck_cd_brain');
  });

  it('migration 182 follows no-transaction, IF NOT EXISTS, CONCURRENTLY, and INVALID-index self-healing conventions', () => {
    const sqlPath = resolve(process.cwd(), 'src/db/migrations/182_quick_collab_auto_same_project.sql');
    const sql = readFileSync(sqlPath, 'utf8');
    expect(sql).toContain('-- imcodes:no-transaction');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS quick_collab_agent_dismissals');
    expect(sql).toContain('PRIMARY KEY (user_id, host_server_id, host_session_key, target_server_id, target_session_key)');
    expect(sql).toContain('NOT i.indisvalid');
    expect(sql).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_quick_collab_agent_dismissals_host');
  });

  it('rolls back DELETE when dismissal write fails and rolls back manual re-add when dismissal clear fails', async () => {
    // Seed initial auto-added agents
    const initRes = await app.request(
      `${QUICK_COLLAB_API_PATH}/agents?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: { Authorization: `Bearer ${jwtU1}` } },
      env,
    );
    expect(initRes.status).toBe(200);
    const initial = (await initRes.json() as { agents: Array<{ id: string; targetServerId: string }> }).agents;
    const srv2Agent = initial.find((a) => a.targetServerId === 'srv-2')!;
    const broadcastsBefore = broadcasts.length;

    // 1. Force dismissal insert failure on DELETE /agents/:id -> agent row MUST remain committed!
    fake.setFailNextDismissalInsert(true);
    const failedDel = await app.request(
      `${QUICK_COLLAB_API_PATH}/agents/${srv2Agent.id}`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${jwtU1}` } },
      env,
    );
    expect(failedDel.status).toBe(500);
    expect(fake.agents.some((a) => a.id === srv2Agent.id)).toBe(true);
    expect(fake.dismissals).toHaveLength(0);
    expect(broadcasts).toHaveLength(broadcastsBefore);

    // 2. Force dismissal insert failure on POST /mcp/remove -> agent row MUST remain committed!
    fake.setFailNextDismissalInsert(true);
    const failedMcpDel = await app.request(
      `${QUICK_COLLAB_API_PATH}/mcp/remove`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer tok-1',
          'Content-Type': 'application/json',
          [SERVER_ID_HEADER]: 'srv-1',
        },
        body: JSON.stringify({
          hostSessionKey: 'deck_cd_brain',
          targetServerId: 'srv-2',
          targetSessionKey: 'deck_cd_brain',
        }),
      },
      env,
    );
    expect(failedMcpDel.status).toBe(500);
    expect(fake.agents.some((a) => a.id === srv2Agent.id)).toBe(true);
    expect(fake.dismissals).toHaveLength(0);

    // 3. Real delete succeeds atomically, then force dismissal clear failure on manual re-add -> insert rolls back!
    const okDel = await app.request(
      `${QUICK_COLLAB_API_PATH}/agents/${srv2Agent.id}`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${jwtU1}` } },
      env,
    );
    expect(okDel.status).toBe(200);
    expect(fake.dismissals.some((d) => d.target_server_id === 'srv-2')).toBe(true);

    fake.setFailNextDismissalDelete(true);
    const failedReAdd = await app.request(
      `${QUICK_COLLAB_API_PATH}/agents`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwtU1}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hostServerId: 'srv-1',
          hostSessionKey: 'deck_cd_brain',
          targetServerId: 'srv-2',
          targetSessionKey: 'deck_cd_brain',
        }),
      },
      env,
    );
    expect(failedReAdd.status).toBe(500);
    expect(fake.agents.some((a) => a.target_server_id === 'srv-2')).toBe(false);
    expect(fake.dismissals.some((d) => d.target_server_id === 'srv-2')).toBe(true);
  });

  it('prevents concurrent GET /agents from re-adding a target deleted between discovery and locked write', async () => {
    // Pre-add srv-1:deck_cd2_brain and srv-2:deck_cd_brain, then delete srv-2 right after GET discovery finishes
    const init = await app.request(
      `${QUICK_COLLAB_API_PATH}/agents?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: { Authorization: `Bearer ${jwtU1}` } },
      env,
    );
    expect(init.status).toBe(200);
    const initial = (await init.json() as { agents: Array<{ id: string; targetServerId: string }> }).agents;
    const srv2Agent = initial.find((a) => a.targetServerId === 'srv-2')!;
    // Remove srv-2 directly in DB as if it existed pre-GET; schedule DELETE right after discovery hook fires
    const srv2Idx = fake.agents.findIndex((a) => a.id === srv2Agent.id);
    expect(srv2Idx).toBeGreaterThanOrEqual(0);

    fake.setOnAfterDiscoveryHook(async () => {
      const delRes = await app.request(
        `${QUICK_COLLAB_API_PATH}/agents/${srv2Agent.id}`,
        { method: 'DELETE', headers: { Authorization: `Bearer ${jwtU1}` } },
        env,
      );
      expect(delRes.status).toBe(200);
    });

    const getRes = await app.request(
      `${QUICK_COLLAB_API_PATH}/agents?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: { Authorization: `Bearer ${jwtU1}` } },
      env,
    );
    expect(getRes.status).toBe(200);
    const agentsAfter = (await getRes.json() as { agents: Array<{ targetServerId: string; targetSessionKey: string }> }).agents;
    expect(agentsAfter.some((a) => a.targetServerId === 'srv-2')).toBe(false);
    expect(fake.dismissals.some((d) => d.target_server_id === 'srv-2')).toBe(true);
    expect(fake.getLockAcquireCount()).toBeGreaterThanOrEqual(2);
  });

  it('serializes the 50th slot between concurrent auto-sync and manual add for both different and identical targets without exceeding cap or throwing 500', async () => {
    // Fill 49 existing manual rows
    for (let i = 0; i < QUICK_COLLAB_LIMITS.MAX_AGENTS_PER_WINDOW - 1; i++) {
      fake.agents.push({
        id: `qca_m_${i}`,
        user_id: 'u-1',
        host_server_id: 'srv-1',
        host_session_key: 'deck_cd_brain',
        target_server_id: 'srv-manual',
        target_session_key: `deck_m${i}_brain`,
        target_session_id: null,
        target_kind: 'main',
        custom_alias: `Keep-${i}`,
        sort_order: i,
        created_at: nowMs - 1000 + i,
        updated_at: nowMs - 1000 + i,
      });
    }

    // 1. Different targets: auto-sync wants srv-1:deck_cd2_brain while manual POST /agents adds srv-1:deck_ops_brain
    fake.setOnAfterDiscoveryHook(async () => {
      const manualRes = await app.request(
        `${QUICK_COLLAB_API_PATH}/agents`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${jwtU1}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            hostServerId: 'srv-1',
            hostSessionKey: 'deck_cd_brain',
            targetServerId: 'srv-1',
            targetSessionKey: 'deck_ops_brain',
            customAlias: 'OpsAlias',
          }),
        },
        env,
      );
      expect(manualRes.status).toBe(201);
    });
    const autoDiffRes = await app.request(
      `${QUICK_COLLAB_API_PATH}/agents?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: { Authorization: `Bearer ${jwtU1}` } },
      env,
    );
    expect(autoDiffRes.status).toBe(200);
    expect(fake.agents).toHaveLength(QUICK_COLLAB_LIMITS.MAX_AGENTS_PER_WINDOW);
    expect(fake.agents.find((a) => a.target_session_key === 'deck_ops_brain')?.custom_alias).toBe('OpsAlias');
    expect(fake.agents.find((a) => a.target_session_key === 'deck_cd2_brain')).toBeUndefined();
    expect(fake.agents[0]?.custom_alias).toBe('Keep-0');

    // 2. Same target race: remove ops, keep 49 rows, race auto-sync & manual POST /agents on srv-1:deck_cd2_brain
    fake.agents.pop();
    expect(fake.agents).toHaveLength(QUICK_COLLAB_LIMITS.MAX_AGENTS_PER_WINDOW - 1);
    const [autoSame, manualSame] = await Promise.all([
      app.request(
        `${QUICK_COLLAB_API_PATH}/agents?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
        { headers: { Authorization: `Bearer ${jwtU1}` } },
        env,
      ),
      app.request(
        `${QUICK_COLLAB_API_PATH}/agents`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${jwtU1}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            hostServerId: 'srv-1',
            hostSessionKey: 'deck_cd_brain',
            targetServerId: 'srv-1',
            targetSessionKey: 'deck_cd2_brain',
            customAlias: 'PinnedAlias',
          }),
        },
        env,
      ),
    ]);
    expect(autoSame.status).toBe(200);
    expect([200, 201]).toContain(manualSame.status);
    expect(fake.agents).toHaveLength(QUICK_COLLAB_LIMITS.MAX_AGENTS_PER_WINDOW);
    expect(fake.agents.find((a) => a.target_session_key === 'deck_cd2_brain')?.custom_alias).toBe('PinnedAlias');
  });
});
