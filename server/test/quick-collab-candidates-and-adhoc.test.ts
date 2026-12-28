import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/index.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { sha256Hex, signJwt } from '../src/security/crypto.js';
import {
  QUICK_COLLAB_API_PATH,
  QUICK_COLLAB_SEND_STATUS,
  QUICK_COLLAB_WS_MSG,
} from '../../shared/quick-collab-agents.js';
import {
  __clearQuickCollabFanInTimersForTests,
  __setQuickCollabRuntimeDepsForTests,
} from '../src/routes/quick-collab.js';
import { activeUserAnswer } from './helpers/user-status.js';

interface ServerRow {
  id: string;
  node_id: string | null;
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
  id: string;
  server_id: string;
  name: string;
  project_name: string;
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
  parent_session: string | null;
  closed_at: number | null;
  execution_clone_metadata?: unknown;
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

function createMinimalQuickCollabDb() {
  const servers: ServerRow[] = [];
  const sessions: SessionRow[] = [];
  const subSessions: SubSessionRow[] = [];
  const agents: AgentRow[] = [];
  const messages: Array<Record<string, unknown>> = [];
  const threads: Array<Record<string, unknown>> = [];

  const handleQuery = async (sql: string, params: unknown[] = []): Promise<unknown[]> => {
    const s = sql.replace(/\s+/g, ' ').trim();
    const userRow = activeUserAnswer(s);
    if (userRow) {
      return [userRow];
    }
    if (s.includes('FROM servers')) {
      if (s.includes('WHERE id = ANY(')) {
        const ids = new Set(params[0] as string[]);
        return servers.filter((srv) => ids.has(srv.id));
      }
      if (s.includes('WHERE id = $1')) {
        return servers.filter((srv) => srv.id === params[0]);
      }
      if (s.includes('WHERE user_id = $1')) {
        return servers.filter((srv) => srv.user_id === params[0] && srv.revoked_at == null);
      }
      return servers.filter((srv) => srv.revoked_at == null);
    }
    if (s.includes('FROM server_members') || s.includes('FROM team_members') || s.includes('FROM session_shares') || s.includes('FROM sub_session_shares')) {
      return [];
    }
    if (s.includes('FROM sessions')) {
      if (s.includes('WHERE server_id = ANY(')) {
        const ids = new Set(params[0] as string[]);
        // Deliberately do NOT apply SQL starts_with filter here so application-level
        // isNavigableMainSession filtering is exercised even for leaked deck_sub_* rows.
        return sessions.filter((sess) => ids.has(sess.server_id));
      }
      if (s.includes('WHERE server_id = $1 AND name = $2')) {
        return sessions.filter((sess) => sess.server_id === params[0] && sess.name === params[1]);
      }
      if (s.includes('WHERE server_id = $1')) {
        return sessions.filter((sess) => sess.server_id === params[0]);
      }
      return sessions;
    }
    if (s.includes('FROM sub_sessions')) {
      if (s.includes('AND id = ANY(')) {
        const ids = new Set(params[1] as string[]);
        return subSessions.filter((sub) => sub.server_id === params[0] && ids.has(sub.id));
      }
      if (s.includes('WHERE server_id = ANY(') && s.includes('AND id = ANY(')) {
        const sids = new Set(params[0] as string[]);
        const ids = new Set(params[1] as string[]);
        return subSessions.filter((sub) => sids.has(sub.server_id) && ids.has(sub.id));
      }
      if (s.includes('WHERE server_id = $1 AND id = $2')) {
        return subSessions.filter((sub) => sub.server_id === params[0] && sub.id === params[1]);
      }
      if (s.includes('WHERE server_id = $1')) {
        return subSessions.filter((sub) => sub.server_id === params[0] && sub.closed_at == null);
      }
      return subSessions;
    }
    if (s.startsWith('SELECT') && s.includes('FROM quick_collab_agents')) {
      return agents
        .filter((a) => (
          a.user_id === params[0]
          && a.host_server_id === params[1]
          && a.host_session_key === params[2]
        ))
        .sort((a, b) => a.sort_order - b.sort_order || a.created_at - b.created_at);
    }
    if (s.startsWith('INSERT INTO quick_collab_threads')) {
      const existing = threads.find((t) => t.thread_id === params[0]);
      if (existing) return [existing];
      const row = {
        thread_id: params[0],
        user_id: params[1],
        host_server_id: params[2],
        host_session_key: params[3],
        status: 'active',
        closed_by: null,
        closed_reason: null,
        created_at: params[4],
        closed_at: null,
      };
      threads.push(row);
      return [row];
    }
    if (s.startsWith('SELECT') && s.includes('FROM quick_collab_threads')) {
      return threads.filter((t) => t.thread_id === params[0]);
    }
    if (s.startsWith('INSERT INTO quick_collab_messages')) {
      const row = {
        id: params[0],
        correlation_id: params[1],
        thread_id: params[2],
        batch_id: params[3],
        wake_host_on_reply: params[4],
        turn_seq: params[5],
        user_id: params[6],
        origin_server_id: params[7],
        origin_server_name: params[8],
        origin_session_key: params[9],
        origin_alias: params[10],
        target_server_id: params[11],
        target_session_key: params[12],
        target_kind: params[13],
        target_alias: params[14],
        body: params[15],
        status: params[16],
        hop_count: params[17],
        expires_at: params[18],
        created_at: params[19],
        updated_at: params[20],
        reply_text: null,
        mirrored_at: null,
        origin_reply_acked_at: null,
      };
      messages.push(row);
      return [row];
    }
    if (s.startsWith('SELECT') && s.includes('FROM quick_collab_messages')) {
      if (s.includes('WHERE id = $1')) {
        return messages.filter((m) => m.id === params[0]);
      }
      return [];
    }
    if (s.startsWith('UPDATE quick_collab_messages')) {
      const target = messages.find((m) => m.id === params[0] || m.id === params[params.length - 1]);
      if (target) return [target];
      return [];
    }
    return [];
  };

  const db = {
    query: async (sql: string, params?: unknown[]) => handleQuery(sql, params),
    queryOne: async (sql: string, params?: unknown[]) => (await handleQuery(sql, params))[0] ?? null,
    execute: async (sql: string, params?: unknown[]) => {
      await handleQuery(sql, params);
      return { changes: 1 };
    },
    transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db as unknown as Database),
  } as unknown as Database;

  return { db, servers, sessions, subSessions, agents, messages, threads };
}

describe('Quick-Collab strict main-session filtering & ad-hoc unpinned @ send', () => {
  const JWT_KEY = 'test-qc-candidates-jwt-key-32-chars-min!!';
  const now = 1_750_000_000_000;
  let fake: ReturnType<typeof createMinimalQuickCollabDb>;
  let app: ReturnType<typeof buildApp>;
  let userJwt = '';
  let framesByServer: Map<string, Array<Record<string, unknown>>>;

  beforeEach(() => {
    fake = createMinimalQuickCollabDb();
    framesByServer = new Map();

    fake.servers.push({
      id: 'srv-1',
      node_id: null,
      user_id: 'u1',
      team_id: null,
      name: 'mini',
      token_hash: sha256Hex('tok-srv-1'),
      node_role: 'full',
      revoked_at: null,
      status: 'online',
      last_heartbeat_at: now,
    });

    fake.sessions.push(
      { id: 's-host', server_id: 'srv-1', name: 'deck_cd_brain', project_name: 'cd', label: 'CD', role: 'brain', agent_type: 'claude-code', state: 'idle', created_at: 1 },
      { id: 's-ops', server_id: 'srv-1', name: 'deck_ops_brain', project_name: 'ops', label: 'Ops', role: 'brain', agent_type: 'codex-sdk', state: 'idle', created_at: 2 },
      { id: 's-submit', server_id: 'srv-1', name: 'deck_submit_brain', project_name: 'submit', label: 'Submit', role: 'brain', agent_type: 'codex-sdk', state: 'idle', created_at: 3 },
      { id: 's-subject', server_id: 'srv-1', name: 'deck_subject_brain', project_name: 'subject', label: 'Subject', role: 'brain', agent_type: 'claude-code', state: 'idle', created_at: 4 },
      // Fake/non-navigable rows that isEligibleCollabTargetSession previously admitted:
      { id: 's-w1', server_id: 'srv-1', name: 'deck_foo_w1', project_name: 'foo', label: null, role: 'w1', agent_type: 'claude-code', state: 'idle', created_at: 5 },
      { id: 's-w2', server_id: 'srv-1', name: 'deck_foo_w2', project_name: 'foo', label: 'Cx2', role: 'w2', agent_type: 'codex', state: 'idle', created_at: 6 },
      { id: 's-w3', server_id: 'srv-1', name: 'deck_cd_w132', project_name: 'cd', label: 'Auto-primary', role: 'w132', agent_type: 'codex-sdk', state: 'idle', created_at: 7 },
      { id: 's-emma', server_id: 'srv-1', name: 'deck_agent___emma', project_name: 'agent', label: 'emma', role: 'w1', agent_type: 'claude-code', state: 'idle', created_at: 8 },
      { id: 's-fake-brain', server_id: 'srv-1', name: 'deck_fake_brain', project_name: 'fake', label: 'Fake', role: 'w1', agent_type: 'claude-code', state: 'idle', created_at: 9 },
      { id: 's-sub-in-sessions', server_id: 'srv-1', name: 'deck_sub_leaked', project_name: 'sub', label: 'LeakedSub', role: 'brain', agent_type: 'codex-sdk', state: 'idle', created_at: 10 },
    );

    fake.subSessions.push(
      { id: 'ops_sub', server_id: 'srv-1', type: 'codex-sdk', label: 'OpsBot', parent_session: 'deck_ops_brain', closed_at: null, created_at: 1 },
    );

    __setQuickCollabRuntimeDepsForTests({
      getBridge: (serverId) => ({
        isDaemonConnected: () => serverId === 'srv-1',
        trySendQuickCollabFrame: (frame: Record<string, unknown>) => {
          const list = framesByServer.get(serverId) ?? [];
          list.push(frame);
          framesByServer.set(serverId, list);
          return true;
        },
        tryBroadcastToBrowsers: () => true,
      }) as any,
      publishNotify: async () => true,
      now: () => now,
    });

    const env = { DB: fake.db, JWT_SIGNING_KEY: JWT_KEY, BOT_ENCRYPTION_KEY: '', NODE_ENV: 'test' } as unknown as Env;
    app = buildApp(env);
    userJwt = signJwt({ sub: 'u1', role: 'owner', type: 'web' }, JWT_KEY, 3600);
  });

  afterEach(() => {
    __clearQuickCollabFanInTimersForTests();
    __setQuickCollabRuntimeDepsForTests(null);
    vi.restoreAllMocks();
  });

  const headers = () => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${userJwt}`,
  });

  it('returns only navigable brain main sessions in candidates and excludes labelled workers, non-brain rows, and deck_sub_* rows', async () => {
    const res = await app.request(
      `${QUICK_COLLAB_API_PATH}/candidates?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: headers() },
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      currentSubs: Array<{ sessionKey: string }>;
      sameServer: Array<{ sessionKey: string; kind: string }>;
    };
    const mains = json.sameServer.filter((s) => s.kind === 'main').map((s) => s.sessionKey);
    expect(mains).toEqual(['deck_ops_brain', 'deck_submit_brain', 'deck_subject_brain']);

    const allKeys = [...json.currentSubs, ...json.sameServer].map((s) => s.sessionKey);
    for (const fakeKey of ['deck_foo_w1', 'deck_foo_w2', 'deck_cd_w132', 'deck_agent___emma', 'deck_fake_brain', 'deck_sub_leaked']) {
      expect(allKeys).not.toContain(fakeKey);
    }
    expect(allKeys).toContain('deck_sub_ops_sub');
  });

  it('marks pre-existing pinned legacy workers and non-brain rows as missing in GET /agents and rejects them in POST /agents and /send', async () => {
    fake.agents.push(
      {
        id: 'ag-w2',
        user_id: 'u1',
        host_server_id: 'srv-1',
        host_session_key: 'deck_cd_brain',
        target_server_id: 'srv-1',
        target_session_key: 'deck_foo_w2',
        target_session_id: 's-w2',
        target_kind: 'main',
        custom_alias: 'Cx2',
        sort_order: 0,
        created_at: 1,
        updated_at: 1,
      },
      {
        id: 'ag-emma',
        user_id: 'u1',
        host_server_id: 'srv-1',
        host_session_key: 'deck_cd_brain',
        target_server_id: 'srv-1',
        target_session_key: 'deck_agent___emma',
        target_session_id: 's-emma',
        target_kind: 'main',
        custom_alias: 'emma',
        sort_order: 1,
        created_at: 2,
        updated_at: 2,
      },
    );

    const listRes = await app.request(
      `${QUICK_COLLAB_API_PATH}/agents?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: headers() },
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { agents: Array<{ id: string; missing: boolean }> };
    expect(listJson.agents.find((a) => a.id === 'ag-w2')?.missing).toBe(true);
    expect(listJson.agents.find((a) => a.id === 'ag-emma')?.missing).toBe(true);

    for (const targetSessionKey of ['deck_foo_w2', 'deck_agent___emma']) {
      const addRes = await app.request(`${QUICK_COLLAB_API_PATH}/agents`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({
          hostServerId: 'srv-1',
          hostSessionKey: 'deck_cd_brain',
          targetServerId: 'srv-1',
          targetSessionKey,
        }),
      });
      expect(addRes.status).toBe(404);

      const sendRes = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({
          hostServerId: 'srv-1',
          hostSessionKey: 'deck_cd_brain',
          body: 'hello',
          targets: [{ serverId: 'srv-1', sessionKey: targetSessionKey }],
        }),
      });
      expect(sendRes.status).toBe(404);
    }
  });

  it('allows POST /send to unpinned authorized main and sub targets when the host has 0 pinned agents', async () => {
    expect(fake.agents).toHaveLength(0);
    const res = await app.request(`${QUICK_COLLAB_API_PATH}/send?serverId=srv-1`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_cd_brain',
        body: 'please sync status',
        targets: [
          { serverId: 'srv-1', sessionKey: 'deck_ops_brain' },
          { serverId: 'srv-1', sessionKey: 'deck_sub_ops_sub' },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { results: Array<{ sessionKey: string; status: string }> };
    expect(json.results).toEqual([
      expect.objectContaining({ sessionKey: 'deck_ops_brain', status: QUICK_COLLAB_SEND_STATUS.DELIVERED }),
      expect.objectContaining({ sessionKey: 'deck_sub_ops_sub', status: QUICK_COLLAB_SEND_STATUS.DELIVERED }),
    ]);
    const deliverFrames = (framesByServer.get('srv-1') ?? []).filter(
      (f) => f.type === QUICK_COLLAB_WS_MSG.DELIVER,
    );
    expect(deliverFrames).toHaveLength(2);
    expect(fake.agents).toHaveLength(0);
  });
});
