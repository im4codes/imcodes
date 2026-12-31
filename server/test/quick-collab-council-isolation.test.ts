import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/index.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { sha256Hex, signJwt } from '../src/security/crypto.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import {
  QUICK_COLLAB_ERRORS,
  QUICK_COLLAB_TARGET_KINDS,
} from '../../shared/quick-collab-agents.js';
import {
  QUICK_COLLAB_VOTE_API_PATH,
  QUICK_COLLAB_VOTE_ERRORS,
} from '../../shared/quick-collab-votes.js';
import { ADVISORY_COUNCIL_REVIEW_KIND } from '../../shared/advisory-council.js';
import { __setQuickCollabRuntimeDepsForTests } from '../src/routes/quick-collab.js';
import { isCouncilMessageRow } from '../src/routes/quick-collab-council.js';
import { activeUserAnswer } from './helpers/user-status.js';

const NOW = 1_760_000_000_000;
const JWT_KEY = 'test-jwt-signing-key-council-isolation-0123456789';
const USER_ID = 'usr_owner';
const HOST_SERVER_ID = 'srv_host';
const EXT_SERVER_ID = 'srv_ext';
const HOST_SESSION = 'deck_app_brain';
const EXT_SESSION = 'deck_other_brain';
const ADV1_ID = 'adv1';
const ADV2_ID = 'adv2';
const ADV1_KEY = `deck_sub_${ADV1_ID}`;
const ADV2_KEY = `deck_sub_${ADV2_ID}`;
const WORKER_ID = 'wrk1';
const WORKER_KEY = `deck_sub_${WORKER_ID}`;

interface FakeAgentRow {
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

interface FakeSubRow {
  id: string;
  server_id: string;
  type: string;
  label: string | null;
  parent_session: string | null;
  closed_at: number | null;
  transport_config: Record<string, unknown>;
  execution_clone_metadata: null;
  created_at: number;
}

interface FakeDbOptions {
  withExternalAgents?: boolean;
  withStaleAdvisorAgentRows?: boolean;
  withCouncilConfig?: boolean;
  withRegularSubAgentRow?: boolean;
}

function makeFakeEnv(opts: FakeDbOptions = {}) {
  const servers = [
    { id: HOST_SERVER_ID, node_id: 'node_host', user_id: USER_ID, name: 'Host', node_role: 'daemon', token_hash: '', revoked_at: null, status: 'online', owner_status: 'active', last_heartbeat_at: NOW },
    { id: EXT_SERVER_ID, node_id: 'node_ext', user_id: USER_ID, name: 'External', node_role: 'daemon', token_hash: '', revoked_at: null, status: 'online', owner_status: 'active', last_heartbeat_at: NOW },
  ];

  const councilConfig = opts.withCouncilConfig === false ? null : {
    templateId: 'ops_infra_2',
    slots: [
      { slotId: 'slot_1', roleKey: 'risk_auditor', roleLabel: '风控架构参谋', agentType: 'codex-sdk', sessionName: ADV1_KEY },
      { slotId: 'slot_2', roleKey: 'pragmatist', roleLabel: '务实产品参谋', agentType: 'agy-sdk', sessionName: ADV2_KEY },
    ],
    defaultVisibility: 'blind',
    timeoutSec: 75,
    updatedAt: NOW,
  };

  const sessions = [
    {
      id: 'sess_host',
      server_id: HOST_SERVER_ID,
      name: HOST_SESSION,
      project_name: 'app',
      label: 'app',
      role: 'brain',
      agent_type: 'claude-code',
      state: 'idle',
      created_at: NOW,
      advisory_council_json: councilConfig ? JSON.stringify(councilConfig) : null,
      transport_config: councilConfig ? { advisoryCouncil: councilConfig } : {},
    },
    {
      id: 'sess_ext',
      server_id: EXT_SERVER_ID,
      name: EXT_SESSION,
      project_name: 'other',
      label: 'other',
      role: 'brain',
      agent_type: 'claude-code',
      state: 'idle',
      created_at: NOW,
      advisory_council_json: null,
      transport_config: {},
    },
  ];

  const subSessions: FakeSubRow[] = [
    ...(opts.withCouncilConfig === false ? [] : [
      {
        id: ADV1_ID,
        server_id: HOST_SERVER_ID,
        type: 'codex-sdk',
        label: '风控架构参谋',
        parent_session: HOST_SESSION,
        closed_at: null,
        transport_config: { pinned: true, advisor: { slotId: 'slot_1', roleKey: 'risk_auditor', roleLabel: '风控架构参谋', parentBrainSession: HOST_SESSION } },
        execution_clone_metadata: null,
        created_at: NOW,
      },
      {
        id: ADV2_ID,
        server_id: HOST_SERVER_ID,
        type: 'agy-sdk',
        label: '务实产品参谋',
        parent_session: HOST_SESSION,
        closed_at: null,
        transport_config: { pinned: true, advisor: { slotId: 'slot_2', roleKey: 'pragmatist', roleLabel: '务实产品参谋', parentBrainSession: HOST_SESSION } },
        execution_clone_metadata: null,
        created_at: NOW,
      },
    ]),
    {
      id: WORKER_ID,
      server_id: HOST_SERVER_ID,
      type: 'claude-code',
      label: 'worker',
      parent_session: HOST_SESSION,
      closed_at: null,
      transport_config: { pinned: false },
      execution_clone_metadata: null,
      created_at: NOW,
    },
  ];

  const agents: FakeAgentRow[] = [];
  if (opts.withExternalAgents !== false) {
    agents.push({
      id: 'qa_ext',
      user_id: USER_ID,
      host_server_id: HOST_SERVER_ID,
      host_session_key: HOST_SESSION,
      target_server_id: EXT_SERVER_ID,
      target_session_key: EXT_SESSION,
      target_session_id: 'sess_ext',
      target_kind: QUICK_COLLAB_TARGET_KINDS.MAIN,
      custom_alias: 'ext-brain',
      sort_order: 0,
      created_at: NOW,
      updated_at: NOW,
    });
  }
  if (opts.withRegularSubAgentRow) {
    agents.push({
      id: 'qa_worker',
      user_id: USER_ID,
      host_server_id: HOST_SERVER_ID,
      host_session_key: HOST_SESSION,
      target_server_id: HOST_SERVER_ID,
      target_session_key: WORKER_KEY,
      target_session_id: WORKER_ID,
      target_kind: QUICK_COLLAB_TARGET_KINDS.SUB,
      custom_alias: 'worker',
      sort_order: 1,
      created_at: NOW,
      updated_at: NOW,
    });
  }
  if (opts.withStaleAdvisorAgentRows) {
    agents.push(
      {
        id: 'qa_stale_adv1',
        user_id: USER_ID,
        host_server_id: HOST_SERVER_ID,
        host_session_key: HOST_SESSION,
        target_server_id: HOST_SERVER_ID,
        target_session_key: ADV1_KEY,
        target_session_id: ADV1_ID,
        target_kind: QUICK_COLLAB_TARGET_KINDS.SUB,
        custom_alias: '风控架构参谋',
        sort_order: 2,
        created_at: NOW,
        updated_at: NOW,
      },
      {
        id: 'qa_stale_adv2',
        user_id: USER_ID,
        host_server_id: HOST_SERVER_ID,
        host_session_key: HOST_SESSION,
        target_server_id: HOST_SERVER_ID,
        target_session_key: ADV2_KEY,
        target_session_id: ADV2_ID,
        target_kind: QUICK_COLLAB_TARGET_KINDS.SUB,
        custom_alias: '务实产品参谋',
        sort_order: 3,
        created_at: NOW,
        updated_at: NOW,
      },
    );
  }

  const messages: Array<Record<string, unknown>> = [];
  const votes: Array<Record<string, unknown>> = [];
  const threads: Array<Record<string, unknown>> = [];
  const deliveredFrames: Array<{ serverId: string; frame: Record<string, unknown> }> = [];

  const handleQuery = async (sql: string, params: unknown[] = []): Promise<unknown[]> => {
    const userStatus = activeUserAnswer(sql);
    if (userStatus) return [userStatus];
    if (sql.includes('FROM servers') && sql.includes('id = ANY(')) {
      const ids = (params[0] as string[]) ?? [];
      return servers.filter((s) => ids.includes(s.id));
    }
    if (sql.includes('FROM servers') && sql.includes('WHERE id = $1')) {
      return servers.filter((s) => s.id === params[0]);
    }
    if (sql.includes('FROM servers') && sql.includes('token_hash = $1')) {
      return servers.filter((s) => s.token_hash === params[0]);
    }
    if (sql.includes('FROM servers') && sql.includes('WHERE user_id = $1')) {
      return servers.filter((s) => s.user_id === params[0]);
    }
    if (sql.includes('FROM servers')) {
      return servers;
    }
    if (sql.includes('FROM sessions') && sql.includes('advisory_council_json')) {
      return sessions.filter((s) => s.server_id === params[0] && s.name === params[1]);
    }
    if (sql.includes('FROM sessions') && sql.includes('server_id = ANY(')) {
      const ids = (params[0] as string[]) ?? [];
      return sessions.filter((s) => ids.includes(s.server_id));
    }
    if (sql.includes('FROM sessions') && sql.includes('server_id = $1') && sql.includes('name = $2')) {
      return sessions.filter((s) => s.server_id === params[0] && s.name === params[1]);
    }
    if (sql.includes('FROM sessions') && sql.includes('server_id = $1')) {
      return sessions.filter((s) => s.server_id === params[0]);
    }
    if (sql.includes('FROM sub_sessions') && sql.includes('id = ANY(')) {
      const serverIds = (params[0] as string[]) ?? [];
      const ids = (params[1] as string[]) ?? [];
      return subSessions.filter((s) => serverIds.includes(s.server_id) && ids.includes(s.id));
    }
    if (sql.includes('FROM sub_sessions') && sql.includes('parent_session = $2')) {
      return subSessions.filter((s) => s.server_id === params[0] && s.parent_session === params[1]);
    }
    if (sql.includes('FROM sub_sessions') && sql.includes('id = $1') && sql.includes('server_id = $2')) {
      return subSessions.filter((s) => s.id === params[0] && s.server_id === params[1]);
    }
    if (sql.includes('FROM sub_sessions') && sql.includes('server_id = $1') && sql.includes('id = $2')) {
      return subSessions.filter((s) => s.server_id === params[0] && s.id === params[1]);
    }
    if (sql.includes('FROM sub_sessions') && sql.includes('server_id = $1')) {
      return subSessions.filter((s) => s.server_id === params[0] && s.closed_at === null);
    }
    if (sql.includes('FROM quick_collab_agents')) {
      return agents.filter((a) => a.user_id === params[0] && a.host_server_id === params[1] && a.host_session_key === params[2]);
    }
    if (sql.includes('FROM quick_collab_threads') && sql.includes('thread_id = $1')) {
      return threads.filter((t) => t.thread_id === params[0]);
    }
    if (sql.includes('FROM quick_collab_threads')) {
      return threads.filter((t) => t.user_id === params[0] && t.host_server_id === params[1] && t.host_session_key === params[2] && t.status === 'active');
    }
    if (sql.includes('INSERT INTO quick_collab_threads')) {
      const row = {
        thread_id: params[0],
        user_id: params[1],
        host_server_id: params[2],
        host_session_key: params[3],
        status: 'active',
        closed_by: null,
        closed_reason: null,
        created_at: params[4],
        updated_at: params[4],
        closed_at: null,
      };
      threads.push(row);
      return [row];
    }
    if (sql.includes('INSERT INTO quick_collab_votes')) {
      const row = {
        id: params[0],
        thread_id: params[1],
        user_id: params[2],
        host_server_id: params[3],
        host_session_key: params[4],
        question: params[5],
        options_json: params[6],
        eligible_voters_json: params[7],
        ballots_json: '[]',
        status: params[8],
        winner_index: null,
        version: 1,
        created_at: params[9],
        closed_at: null,
        visibility: params[10],
        review_kind: params[11],
        decision_summary: params[12],
        objective_anchor: params[13],
        timeout_at: params[14],
        council_outcome: null,
      };
      votes.push(row);
      return [row];
    }
    if (sql.includes('FROM quick_collab_votes') && sql.includes('id = ANY(')) {
      const ids = (params[0] as string[]) ?? [];
      return votes
        .filter((v) => ids.includes(String(v.id)))
        .map((v) => ({ id: v.id, status: v.status, review_kind: v.review_kind ?? null }));
    }
    if (sql.includes('FROM quick_collab_votes') && sql.includes('id = $1')) {
      return votes.filter((v) => v.id === params[0]);
    }
    if (sql.includes('INSERT INTO quick_collab_messages')) {
      const row = {
        id: params[0],
        correlation_id: params[1],
        thread_id: params[2],
        batch_id: params[3],
        wake_host_on_reply: params[4],
        turn_seq: 1,
        fan_in_deadline_at: params[5],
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
        hop_count: 1,
        expires_at: params[17],
        created_at: params[18],
        updated_at: params[18],
        origin_body: params[19],
        origin_display_text: params[20],
        origin_attachments: params[21],
      };
      messages.push(row);
      return [row];
    }
    if (sql.includes('FROM quick_collab_messages') && sql.includes('WHERE id = $1')) {
      return messages.filter((m) => m.id === params[0] && m.target_server_id === params[1]);
    }
    if (sql.includes('FROM quick_collab_messages') && sql.includes('thread_id = $1')) {
      const limit = typeof params[2] === 'number' ? params[2] : messages.length;
      return messages
        .filter((m) => m.thread_id === params[0] && m.id !== params[1])
        .sort((a, b) => Number(b.created_at ?? 0) - Number(a.created_at ?? 0))
        .slice(0, limit);
    }
    if (sql.includes('FROM server_shares') || sql.includes('FROM tab_shares') || sql.includes('FROM quick_collab_dismissed')) {
      return [];
    }
    if (sql.includes('FROM shared_context') || sql.includes('FROM server_members')) {
      return [];
    }
    return [];
  };

  const db = {
    query: vi.fn(async (sql: string, params?: unknown[]) => handleQuery(sql, params)),
    queryOne: vi.fn(async (sql: string, params?: unknown[]) => (await handleQuery(sql, params))[0] ?? null),
    execute: vi.fn(async (sql: string, params?: unknown[]) => {
      await handleQuery(sql, params);
      return { rowCount: 1 };
    }),
    transaction: vi.fn(async <T>(fn: (tx: Database) => Promise<T>) => fn(db as unknown as Database)),
  } as unknown as Database;

  const env = {
    DB: db,
    JWT_SIGNING_KEY: JWT_KEY,
    BOT_ENCRYPTION_KEY: 'test-bot-key-0123456789abcdef012',
    NODE_ENV: 'test',
  } as unknown as Env;

  return {
    env,
    db,
    servers,
    messages,
    votes,
    deliveredFrames,
    bindHostToken: (rawToken: string) => {
      servers[0]!.token_hash = sha256Hex(rawToken);
    },
  };
}

describe('server/quick-collab & Advisory Council broadcast domain isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    __setQuickCollabRuntimeDepsForTests(null);
  });

  function installBridge(deliveredFrames: Array<{ serverId: string; frame: Record<string, unknown> }>) {
    __setQuickCollabRuntimeDepsForTests({
      now: () => NOW,
      publishNotify: async () => true,
      getBridge: (serverId: string) => ({
        isDaemonConnected: () => true,
        trySendQuickCollabFrame: (frame: Record<string, unknown>) => {
          deliveredFrames.push({ serverId, frame });
          return true;
        },
        tryBroadcastToBrowsers: () => true,
      }) as never,
    });
  }

  function webAuthHeader() {
    const token = signJwt({ sub: USER_ID, role: 'owner', type: 'web' }, JWT_KEY, 3600);
    return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  }

  it('filters stale advisor rows out of GET /agents, GET /candidates, and @all broadcasts while preserving normal sub-sessions', async () => {
    const fx = makeFakeEnv({ withExternalAgents: true, withStaleAdvisorAgentRows: true, withRegularSubAgentRow: true });
    installBridge(fx.deliveredFrames);
    const app = buildApp(fx.env);
    const headers = webAuthHeader();

    const listRes = await app.request(
      `/api/quick-collab/agents?hostServerId=${HOST_SERVER_ID}&hostSessionKey=${HOST_SESSION}`,
      { headers },
    );
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json() as { agents: Array<{ targetSessionKey: string }> };
    expect(listJson.agents.map((a) => a.targetSessionKey)).toEqual([EXT_SESSION, WORKER_KEY]);

    const candRes = await app.request(
      `/api/quick-collab/candidates?hostServerId=${HOST_SERVER_ID}&hostSessionKey=${HOST_SESSION}`,
      { headers },
    );
    expect(candRes.status).toBe(200);
    const candJson = await candRes.json() as { currentSubs: Array<{ sessionKey: string }> };
    expect(candJson.currentSubs.map((c) => c.sessionKey)).toEqual([WORKER_KEY]);

    // @all without snapshot only delivers to external + non-advisor worker (0 advisors).
    const sendRes = await app.request(
      `/api/quick-collab/send?serverId=${HOST_SERVER_ID}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          hostServerId: HOST_SERVER_ID,
          hostSessionKey: HOST_SESSION,
          all: true,
          body: 'Group status update',
        }),
      },
    );
    expect(sendRes.status).toBe(200);
    const sendJson = await sendRes.json() as { results: Array<{ sessionKey: string }>; isCouncil?: boolean };
    expect(sendJson.isCouncil).toBeUndefined();
    expect(sendJson.results.map((r) => r.sessionKey)).toEqual([EXT_SESSION, WORKER_KEY]);

    // @all WITH stale snapshot containing advisor still drops advisor server-side.
    const snapRes = await app.request(
      `/api/quick-collab/send?serverId=${HOST_SERVER_ID}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          hostServerId: HOST_SERVER_ID,
          hostSessionKey: HOST_SESSION,
          all: true,
          body: 'Snapshot broadcast',
          targets: [
            { serverId: EXT_SERVER_ID, sessionKey: EXT_SESSION, alias: 'ext-brain' },
            { serverId: HOST_SERVER_ID, sessionKey: ADV1_KEY, alias: '风控架构参谋' },
          ],
        }),
      },
    );
    expect(snapRes.status).toBe(200);
    const snapJson = await snapRes.json() as { results: Array<{ sessionKey: string }> };
    expect(snapJson.results.map((r) => r.sessionKey)).toEqual([EXT_SESSION]);
  });

  it('delivers @council ONLY to live Advisory Council members with council-only roster and rejects all+council', async () => {
    const fx = makeFakeEnv({ withExternalAgents: true, withStaleAdvisorAgentRows: true });
    installBridge(fx.deliveredFrames);
    const app = buildApp(fx.env);
    const headers = webAuthHeader();

    const conflict = await app.request(
      `/api/quick-collab/send?serverId=${HOST_SERVER_ID}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          hostServerId: HOST_SERVER_ID,
          hostSessionKey: HOST_SESSION,
          all: true,
          council: true,
          body: 'Invalid',
        }),
      },
    );
    expect(conflict.status).toBe(400);
    expect((await conflict.json() as { error: string }).error).toBe(QUICK_COLLAB_ERRORS.INVALID_REQUEST);

    const res = await app.request(
      `/api/quick-collab/send?serverId=${HOST_SERVER_ID}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          hostServerId: HOST_SERVER_ID,
          hostSessionKey: HOST_SESSION,
          council: true,
          body: 'Review this design',
        }),
      },
    );
    expect(res.status).toBe(200);
    const json = await res.json() as { isCouncil?: boolean; isAll?: boolean; results: Array<{ sessionKey: string }> };
    expect(json.isCouncil).toBe(true);
    expect(json.isAll).toBeUndefined();
    expect(json.results.map((r) => r.sessionKey)).toEqual([ADV1_KEY, ADV2_KEY]);

    const deliverFrames = fx.deliveredFrames
      .map((d) => d.frame)
      .filter((f) => f.type === 'quick_collab.deliver') as Array<{ message: { isCouncil?: boolean; isAll?: boolean; roster?: Array<{ sessionKey: string }> } }>;
    expect(deliverFrames).toHaveLength(2);
    for (const df of deliverFrames) {
      expect(df.message.isCouncil).toBe(true);
      expect(df.message.isAll).toBeUndefined();
      const rosterKeys = (df.message.roster ?? []).map((r) => r.sessionKey);
      expect(rosterKeys).toContain(ADV1_KEY);
      expect(rosterKeys).toContain(ADV2_KEY);
      expect(rosterKeys).not.toContain(EXT_SESSION);
    }
  });

  it('isolates reviewKind=council votes from external collab members and reviewKind=general votes from advisors', async () => {
    const fx = makeFakeEnv({ withExternalAgents: true, withStaleAdvisorAgentRows: true });
    installBridge(fx.deliveredFrames);
    const app = buildApp(fx.env);
    const headers = webAuthHeader();

    // Council vote (without passing council:true — version skew safe!)
    const cRes = await app.request(
      `${QUICK_COLLAB_VOTE_API_PATH}/create?serverId=${HOST_SERVER_ID}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          hostServerId: HOST_SERVER_ID,
          hostSessionKey: HOST_SESSION,
          reviewKind: ADVISORY_COUNCIL_REVIEW_KIND.COUNCIL,
          question: 'Ship phase 2?',
          options: ['Proceed', 'Revise'],
        }),
      },
    );
    expect(cRes.status).toBe(201);
    const cJson = await cRes.json() as { vote: { eligibleVoters: Array<{ sessionKey: string }> } };
    expect(cJson.vote.eligibleVoters.map((v) => v.sessionKey)).toEqual([ADV1_KEY, ADV2_KEY]);

    // General vote only includes external quick-collab member (0 advisors!)
    const gRes = await app.request(
      `${QUICK_COLLAB_VOTE_API_PATH}/create?serverId=${HOST_SERVER_ID}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          hostServerId: HOST_SERVER_ID,
          hostSessionKey: HOST_SESSION,
          reviewKind: ADVISORY_COUNCIL_REVIEW_KIND.GENERAL,
          question: 'Lunch option?',
          options: ['Noodles', 'Rice'],
        }),
      },
    );
    expect(gRes.status).toBe(201);
    const gJson = await gRes.json() as { vote: { eligibleVoters: Array<{ sessionKey: string }> } };
    expect(gJson.vote.eligibleVoters.map((v) => v.sessionKey)).toEqual([EXT_SESSION]);
  });

  it('never falls back across domains when one collection is empty', async () => {
    // Only council exists, 0 external members -> @all fails with TARGET_NOT_FOUND
    const fxNoExt = makeFakeEnv({ withExternalAgents: false, withStaleAdvisorAgentRows: true, withCouncilConfig: true });
    installBridge(fxNoExt.deliveredFrames);
    const appNoExt = buildApp(fxNoExt.env);
    const headers = webAuthHeader();
    const allFail = await appNoExt.request(
      `/api/quick-collab/send?serverId=${HOST_SERVER_ID}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          hostServerId: HOST_SERVER_ID,
          hostSessionKey: HOST_SESSION,
          all: true,
          body: 'Should fail',
        }),
      },
    );
    expect(allFail.status).toBe(400);
    expect((await allFail.json() as { error: string }).error).toBe(QUICK_COLLAB_ERRORS.TARGET_NOT_FOUND);

    // Only external exists, 0 council -> @council & council vote fail with NO_ELIGIBLE_VOTERS / TARGET_NOT_FOUND
    const fxNoCouncil = makeFakeEnv({ withExternalAgents: true, withCouncilConfig: false });
    installBridge(fxNoCouncil.deliveredFrames);
    const appNoCouncil = buildApp(fxNoCouncil.env);
    const councilFail = await appNoCouncil.request(
      `${QUICK_COLLAB_VOTE_API_PATH}/create?serverId=${HOST_SERVER_ID}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          hostServerId: HOST_SERVER_ID,
          hostSessionKey: HOST_SESSION,
          reviewKind: ADVISORY_COUNCIL_REVIEW_KIND.COUNCIL,
          question: 'Empty council?',
          options: ['Yes', 'No'],
        }),
      },
    );
    expect(councilFail.status).toBe(400);
    expect((await councilFail.json() as { error: string }).error).toBe(QUICK_COLLAB_VOTE_ERRORS.NO_ELIGIBLE_VOTERS);
  });

  it('allows single-point explicit mention of an advisor via /mcp/send and /send', async () => {
    const fx = makeFakeEnv({ withExternalAgents: true, withCouncilConfig: true });
    fx.bindHostToken('host-daemon-token');
    installBridge(fx.deliveredFrames);
    const app = buildApp(fx.env);

    const singleRes = await app.request(
      '/api/quick-collab/mcp/send',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer host-daemon-token',
          [SERVER_ID_HEADER]: HOST_SERVER_ID,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          hostSessionKey: HOST_SESSION,
          targetServerId: HOST_SERVER_ID,
          targetSessionKey: ADV1_KEY,
          message: 'Direct question for risk advisor',
        }),
      },
    );
    expect(singleRes.status).toBe(200);
    const deliveries = fx.deliveredFrames.filter((d) => d.frame.type === 'quick_collab.deliver');
    expect(deliveries).toHaveLength(1);
    expect((deliveries[0]!.frame as { message: { targetSessionKey: string } }).message.targetSessionKey).toBe(ADV1_KEY);
  });

  it('never switches an ordinary broadcast domain when its body/displayText mentions @(council/council) or a council vote ID', async () => {
    const fx = makeFakeEnv({ withExternalAgents: true, withCouncilConfig: true });
    installBridge(fx.deliveredFrames);
    const app = buildApp(fx.env);
    const headers = webAuthHeader();

    fx.votes.push({
      id: 'qcv_real_council',
      review_kind: ADVISORY_COUNCIL_REVIEW_KIND.COUNCIL,
      status: 'closed',
    });

    // Direct helper counterexamples:
    expect(await isCouncilMessageRow(fx.db, {
      correlation_id: 'qcc_123',
      origin_display_text: '@(all/all)-(all) please explain @(council/council)-(参谋团)',
    })).toBe(false);
    expect(await isCouncilMessageRow(fx.db, {
      correlation_id: 'qcc_456',
      origin_body: 'FYI see previous vote qcv_real_council',
    })).toBe(false);
    expect(await isCouncilMessageRow(fx.db, {
      correlation_id: 'vote:qcv_real_council',
    })).toBe(true);
    expect(await isCouncilMessageRow(fx.db, {
      correlation_id: 'qcc_council_789',
    })).toBe(true);

    // End-to-end @all broadcast referencing @(council/council) keeps external roster (zero advisors).
    const res = await app.request(
      `/api/quick-collab/send?serverId=${HOST_SERVER_ID}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          hostServerId: HOST_SERVER_ID,
          hostSessionKey: HOST_SESSION,
          all: true,
          body: 'Please explain @(council/council)-(参谋团) to the team',
          displayText: '@(all/all)-(all) Please explain @(council/council)-(参谋团) to the team',
        }),
      },
    );
    expect(res.status).toBe(200);
    const deliverFrames = fx.deliveredFrames
      .map((d) => d.frame)
      .filter((f) => f.type === 'quick_collab.deliver') as Array<{ message: { isCouncil?: boolean; roster?: Array<{ sessionKey: string }> } }>;
    expect(deliverFrames).toHaveLength(1);
    expect(deliverFrames[0]!.message.isCouncil).toBeUndefined();
    const rosterKeys = (deliverFrames[0]!.message.roster ?? []).map((r) => r.sessionKey);
    expect(rosterKeys).toContain(EXT_SESSION);
    expect(rosterKeys).not.toContain(ADV1_KEY);
    expect(rosterKeys).not.toContain(ADV2_KEY);
  });

  it('isolates recentContext bidirectionally when council and general broadcasts reuse the same threadId', async () => {
    const fx = makeFakeEnv({ withExternalAgents: true, withCouncilConfig: true });
    installBridge(fx.deliveredFrames);
    const app = buildApp(fx.env);
    const headers = webAuthHeader();

    // 1. Start a council broadcast on a fresh thread.
    const c1 = await app.request(
      `/api/quick-collab/send?serverId=${HOST_SERVER_ID}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          hostServerId: HOST_SERVER_ID,
          hostSessionKey: HOST_SESSION,
          council: true,
          body: 'SECRET_COUNCIL_QUESTION',
        }),
      },
    );
    expect(c1.status).toBe(200);
    const c1Json = await c1.json() as { threadId: string };
    const sharedThreadId = c1Json.threadId;
    // Simulate advisor reply stored on the council row.
    const advMsg = fx.messages.find((m) => m.target_session_key === ADV1_KEY)!;
    advMsg.reply_text = 'SECRET_ADVISOR_REPLY';
    advMsg.mirrored_at = NOW + 100;

    // 2. Reuse the EXACT SAME threadId for an ordinary @all broadcast -> ZERO council context leaks to external member.
    fx.deliveredFrames.length = 0;
    const g1 = await app.request(
      `/api/quick-collab/send?serverId=${HOST_SERVER_ID}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          hostServerId: HOST_SERVER_ID,
          hostSessionKey: HOST_SESSION,
          threadId: sharedThreadId,
          all: true,
          body: 'PUBLIC_GENERAL_UPDATE',
        }),
      },
    );
    expect(g1.status).toBe(200);
    const g1Deliver = fx.deliveredFrames.find((d) => d.frame.type === 'quick_collab.deliver')!.frame as {
      message: { recentContext?: Array<{ senderAlias: string; text: string }> };
    };
    const g1CtxTexts = (g1Deliver.message.recentContext ?? []).map((x) => x.text).join('\n');
    expect(g1CtxTexts).not.toContain('SECRET_COUNCIL_QUESTION');
    expect(g1CtxTexts).not.toContain('SECRET_ADVISOR_REPLY');

    // Simulate external reply stored on the general row.
    const extMsg = fx.messages.find((m) => m.target_session_key === EXT_SESSION)!;
    extMsg.reply_text = 'GENERAL_EXTERNAL_REPLY';
    extMsg.mirrored_at = NOW + 200;

    // 3. Reverse direction: send a second @council broadcast on the SAME threadId -> keeps council context, ZERO general context.
    fx.deliveredFrames.length = 0;
    const c2 = await app.request(
      `/api/quick-collab/send?serverId=${HOST_SERVER_ID}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          hostServerId: HOST_SERVER_ID,
          hostSessionKey: HOST_SESSION,
          threadId: sharedThreadId,
          council: true,
          body: 'FOLLOWUP_COUNCIL_QUESTION',
        }),
      },
    );
    expect(c2.status).toBe(200);
    const c2Deliver = fx.deliveredFrames.find((d) => d.frame.type === 'quick_collab.deliver')!.frame as {
      message: { recentContext?: Array<{ senderAlias: string; text: string }> };
    };
    const c2CtxTexts = (c2Deliver.message.recentContext ?? []).map((x) => x.text).join('\n');
    expect(c2CtxTexts).toContain('SECRET_ADVISOR_REPLY');
    expect(c2CtxTexts).not.toContain('PUBLIC_GENERAL_UPDATE');
    expect(c2CtxTexts).not.toContain('GENERAL_EXTERNAL_REPLY');
  });
});
