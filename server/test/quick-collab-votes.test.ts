import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/index.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { sha256Hex, signJwt } from '../src/security/crypto.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import {
  QUICK_COLLAB_ERRORS,
  QUICK_COLLAB_NOTIFY_KINDS,
  type QuickCollabNotifyPayload,
} from '../../shared/quick-collab-agents.js';
import {
  QUICK_COLLAB_VOTE_API_PATH,
  QUICK_COLLAB_VOTE_ERRORS,
  QUICK_COLLAB_VOTE_STATUS,
  QUICK_COLLAB_VOTE_WS_MSG,
  quickCollabVoteOwnerKey,
  quickCollabVoteVoterKey,
  quickCollabVoteWakeupBatchId,
  type QuickCollabVoteRecord,
} from '../../shared/quick-collab-votes.js';
import { SHARED_MACHINE_AUTHORITY_HEADER } from '../../shared/shared-machine-authority.js';
import { issueSharedMachineAuthorityForSession } from '../src/share/shared-machine-authority.js';
import { __setQuickCollabRuntimeDepsForTests } from '../src/routes/quick-collab.js';
import { deliverQuickCollabVoteUpdatedOnPod } from '../src/routes/quick-collab-votes.js';
import { activeUserAnswer } from './helpers/user-status.js';

interface VoteRow {
  id: string;
  thread_id: string | null;
  user_id: string;
  host_server_id: string;
  host_session_key: string;
  question: string;
  options_json: string;
  eligible_voters_json: string;
  ballots_json: string;
  status: 'open' | 'closed';
  winner_index: number | null;
  version: number;
  created_at: number;
  closed_at: number | null;
}

interface SubSessionRow {
  id: string;
  server_id: string;
  type: string;
  label: string | null;
  parent_session: string | null;
  closed_at: number | null;
  created_at: number;
}

interface MessageRow {
  id: string;
  thread_id: string | null;
  batch_id: string | null;
  wake_host_on_reply: boolean;
  user_id: string;
  origin_server_id: string;
  origin_session_key: string;
  target_server_id: string;
  target_session_key: string;
  target_kind: 'main' | 'sub';
  target_alias: string;
  body: string;
  status: string;
}

interface ThreadRow {
  thread_id: string;
  user_id: string;
  host_server_id: string;
  host_session_key: string;
  status: 'active' | 'closed';
  closed_by: string | null;
  closed_reason: string | null;
  created_at: number;
  closed_at: number | null;
}

interface SessionShareRow {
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

function createFakeVoteDb() {
  const servers = new Map<string, {
    id: string;
    node_id: string | null;
    user_id: string;
    name: string;
    token_hash: string;
    node_role: string | null;
    revoked_at: number | null;
    status: string;
    last_heartbeat_at: number | null;
  }>();
  const sessions: Array<{
    id: string;
    server_id: string;
    name: string;
    project_name: string;
    label: string | null;
    role: string;
    agent_type: string;
    state: string;
    created_at: number;
  }> = [];
  const subSessions: SubSessionRow[] = [];
  const sessionShares: SessionShareRow[] = [];
  const agents: Array<{
    id: string;
    user_id: string;
    host_server_id: string;
    host_session_key: string;
    target_server_id: string;
    target_session_key: string;
    target_kind: 'main' | 'sub';
    custom_alias: string | null;
    sort_order: number;
    created_at: number;
  }> = [];
  const threads: ThreadRow[] = [];
  const votes: VoteRow[] = [];
  const messages: MessageRow[] = [];
  const wakeupBatchIds = new Set<string>();
  let txChain = Promise.resolve();
  let onBeforeThreadLock: (() => void) | null = null;
  let onBeforeInsertMessagesHook: (() => void) | null = null;

  const runQuery = async <T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
    txState?: { votes: VoteRow[]; messages: MessageRow[]; wakeupBatchIds: Set<string>; lockedVoteIds: Set<string> },
  ): Promise<T[]> => {
    const s = sql.replace(/\s+/g, ' ').trim();
    const voteStore = txState?.votes ?? votes;
    const msgStore = txState?.messages ?? messages;
    const batchStore = txState?.wakeupBatchIds ?? wakeupBatchIds;

    if (s.includes('FROM servers WHERE id = $1 AND token_hash = $2')) {
      const srv = servers.get(String(params[0]));
      return srv && srv.token_hash === params[1]
        ? [{ ...srv, team_id: null, owner_status: 'active' }] as T[]
        : [];
    }
    if (s.includes('FROM servers WHERE token_hash = $1')) {
      const match = [...servers.values()].find((r) => r.token_hash === params[0]);
      return match ? [{ ...match, team_id: null, owner_status: 'active' }] as T[] : [];
    }
    if (s.startsWith('SELECT id, user_id, token_hash') && s.includes('FROM servers')) {
      const srv = servers.get(String(params[0]));
      return srv ? [srv] as T[] : [];
    }
    if (s.includes('SELECT EXISTS (SELECT 1 FROM servers WHERE id = $1) AS exists')) {
      return [{ exists: servers.has(String(params[0])) }] as T[];
    }
    if (s.startsWith('SELECT user_id FROM servers WHERE id = $1')) {
      const srv = servers.get(String(params[0]));
      return srv ? [{ user_id: srv.user_id }] as T[] : [];
    }
    if (s.includes('SELECT EXISTS (SELECT 1 FROM sessions WHERE server_id = $1 AND name = $2) AS exists')) {
      return [{ exists: sessions.some((r) => r.server_id === params[0] && r.name === params[1]) }] as T[];
    }
    const userStatus = activeUserAnswer(s);
    if (userStatus) return [userStatus] as T[];

    if (s.includes('UNION ALL') && s.includes('FROM session_shares')) {
      const nowParam = Number(params[0]);
      const uid = String(params[1]);
      return sessionShares
        .filter((r) => r.target_user_id === uid && r.revoked_at == null && (r.expires_at == null || r.expires_at > nowParam))
        .map((r) => ({ target_kind: 'main', ...r, sub_session_id: null })) as T[];
    }
    if (s.includes('FROM session_shares') && s.includes("role = 'viewer'")) {
      return [] as T[];
    }
    if (s.includes('FROM session_shares') && s.includes('session_name = $4')) {
      const nowParam = Number(params[0]);
      const uid = String(params[1]);
      const sid = String(params[2]);
      const sessName = String(params[3]);
      return sessionShares
        .filter(
          (r) => r.server_id === sid
            && r.target_user_id === uid
            && r.session_name === sessName
            && r.revoked_at == null
            && (r.expires_at == null || r.expires_at > nowParam),
        )
        .map((r) => ({ target_kind: 'main', ...r, sub_session_id: null })) as T[];
    }
    if (
      s.includes('FROM server_shares')
      || s.includes('FROM session_shares')
      || s.includes('FROM sub_session_shares')
      || s.includes('FROM team_members')
      || s.includes('FROM server_members')
      || s.includes('FROM shares')
      || s.includes('FROM user_team_memberships')
      || s.includes('FROM user_settings')
      || s.includes('FROM server_cli_control')
    ) {
      return [] as T[];
    }
    if (s.startsWith('SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at FROM servers WHERE id = $1')) {
      const srv = servers.get(String(params[0]));
      return srv ? [srv] as T[] : [];
    }
    if (s.startsWith('SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at FROM servers WHERE id = ANY($1::text[])')) {
      const ids = params[0] as string[];
      return ids
        .map((id) => servers.get(id))
        .filter((srv): srv is NonNullable<typeof srv> => Boolean(srv) && (!s.includes('revoked_at IS NULL') || srv!.revoked_at == null)) as T[];
    }
    if (s.startsWith('SELECT name FROM servers WHERE id = $1')) {
      const srv = servers.get(String(params[0]));
      return srv ? [{ name: srv.name }] as T[] : [];
    }
    if (s.includes('FROM sessions') && s.includes('server_id = $1') && s.includes('name = $2')) {
      return sessions.filter((r) => r.server_id === params[0] && r.name === params[1]) as T[];
    }
    if (s.includes('FROM sessions') && s.includes('server_id = ANY($1::text[])')) {
      const ids = params[0] as string[];
      return sessions.filter((r) => ids.includes(r.server_id)) as T[];
    }
    if (s.includes('FROM sub_sessions') && s.includes('id = ANY($2::text[])')) {
      const subIds = params[1] as string[];
      return subSessions.filter((r) => r.server_id === params[0] && subIds.includes(r.id)) as T[];
    }
    if (s.includes('FROM sub_sessions') && s.includes('id = $2')) {
      return subSessions.filter((r) => r.server_id === params[0] && r.id === params[1]) as T[];
    }
    if (s.includes('FROM sub_sessions')) {
      return [] as T[];
    }
    if (s.includes('FROM quick_collab_agents')) {
      const [userId, hostServerId, hostSessionKey] = params as [string, string, string];
      return agents
        .filter((a) => a.user_id === userId && a.host_server_id === hostServerId && a.host_session_key === hostSessionKey)
        .sort((a, b) => a.sort_order - b.sort_order || a.created_at - b.created_at) as T[];
    }
    if (s.includes('FROM quick_collab_threads') && s.startsWith('SELECT')) {
      if (s.includes('FOR UPDATE') && onBeforeThreadLock) {
        const hook = onBeforeThreadLock;
        onBeforeThreadLock = null;
        hook();
      }
      if (s.includes('WHERE thread_id = $1')) {
        return threads.filter((t) => t.thread_id === params[0]) as T[];
      }
      const [userId, hostServerId, hostSessionKey] = params as [string, string, string];
      return threads.filter(
        (t) => t.user_id === userId && t.host_server_id === hostServerId && t.host_session_key === hostSessionKey && t.status === 'active',
      ) as T[];
    }
    if (s.startsWith('INSERT INTO quick_collab_threads')) {
      const row: ThreadRow = {
        thread_id: String(params[0]),
        user_id: String(params[1]),
        host_server_id: String(params[2]),
        host_session_key: String(params[3]),
        status: 'active',
        closed_by: null,
        closed_reason: null,
        created_at: Number(params[4]),
        closed_at: null,
      };
      threads.push(row);
      return [row] as T[];
    }
    if (s.startsWith('INSERT INTO quick_collab_votes')) {
      const row: VoteRow = {
        id: String(params[0]),
        thread_id: params[1] == null ? null : String(params[1]),
        user_id: String(params[2]),
        host_server_id: String(params[3]),
        host_session_key: String(params[4]),
        question: String(params[5]),
        options_json: String(params[6]),
        eligible_voters_json: String(params[7]),
        ballots_json: '[]',
        status: 'open',
        winner_index: null,
        version: 1,
        created_at: Number(params[9]),
        closed_at: null,
      };
      voteStore.push(row);
      return [{ ...row }] as T[];
    }
    if (s.startsWith('SELECT * FROM quick_collab_votes WHERE id = $1 AND host_server_id = $2')) {
      return voteStore.filter((v) => v.id === params[0] && v.host_server_id === params[1]).map((v) => ({ ...v })) as T[];
    }
    if (s.startsWith('SELECT * FROM quick_collab_votes WHERE id = $1')) {
      if (txState && /FOR\s+UPDATE/i.test(s)) {
        txState.lockedVoteIds.add(String(params[0]));
      }
      return voteStore.filter((v) => v.id === params[0]).map((v) => ({ ...v })) as T[];
    }
    if (s.startsWith('UPDATE quick_collab_votes SET ballots_json = $1')) {
      const [ballotsJson, status, winnerIndex, closedAt, id] = params as [string, 'open' | 'closed', number | null, number | null, string];
      if (!txState?.lockedVoteIds.has(id)) {
        throw new Error(`Missing SELECT ... FOR UPDATE lock before updating vote ${id}`);
      }
      const target = voteStore.find((v) => v.id === id);
      if (!target) return [] as T[];
      target.ballots_json = ballotsJson;
      target.status = status;
      target.winner_index = winnerIndex;
      target.closed_at = closedAt;
      target.version += 1;
      return [{ ...target }] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_votes SET status = $1')) {
      const [status, winnerIndex, closedAt, id] = params as ['open' | 'closed', number | null, number | null, string];
      if (!txState?.lockedVoteIds.has(id)) {
        throw new Error(`Missing SELECT ... FOR UPDATE lock before closing vote ${id}`);
      }
      const target = voteStore.find((v) => v.id === id);
      if (!target) return [] as T[];
      target.status = status;
      target.winner_index = winnerIndex;
      target.closed_at = closedAt;
      target.version += 1;
      return [{ ...target }] as T[];
    }
    if (s.startsWith('INSERT INTO quick_collab_messages')) {
      if (s.includes('FALSE, 1,')) {
        const batchId = params[3] == null ? null : String(params[3]);
        if (batchId && batchStore.has(batchId)) {
          return [] as T[];
        }
        if (batchId) batchStore.add(batchId);
        const row: MessageRow = {
          id: String(params[0]),
          thread_id: params[2] == null ? null : String(params[2]),
          batch_id: batchId,
          wake_host_on_reply: false,
          user_id: String(params[4]),
          origin_server_id: String(params[5]),
          origin_session_key: String(params[7]),
          target_server_id: String(params[9]),
          target_session_key: String(params[10]),
          target_kind: params[11] === 'sub' ? 'sub' : 'main',
          target_alias: String(params[12]),
          body: String(params[13]),
          status: String(params[14]),
        };
        msgStore.push(row);
        return [{ id: row.id }] as T[];
      }
      if (onBeforeInsertMessagesHook) {
        const hook = onBeforeInsertMessagesHook;
        onBeforeInsertMessagesHook = null;
        hook();
      }
      const row: MessageRow = {
        id: String(params[0]),
        thread_id: params[2] == null ? null : String(params[2]),
        batch_id: params[3] == null ? null : String(params[3]),
        wake_host_on_reply: Boolean(params[4]),
        user_id: String(params[6]),
        origin_server_id: String(params[7]),
        origin_session_key: String(params[9]),
        target_server_id: String(params[11]),
        target_session_key: String(params[12]),
        target_kind: params[13] === 'sub' ? 'sub' : 'main',
        target_alias: String(params[14]),
        body: String(params[15]),
        status: String(params[16]),
      };
      msgStore.push(row);
      return [row] as T[];
    }
    if (s.includes('FROM quick_collab_messages WHERE id = $1')) {
      return msgStore.filter((m) => m.id === params[0]) as T[];
    }
    if (s.includes('FROM quick_collab_messages') && s.includes('COUNT(*)')) {
      return [{ cnt: msgStore.length, count: msgStore.length }] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_messages')) {
      return [] as T[];
    }
    return [] as T[];
  };

  const db = {
    query: (sql: string, params: unknown[] = []) => runQuery(sql, params),
    queryOne: async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const rows = await runQuery<T>(sql, params);
      return rows[0] ?? null;
    },
    execute: async (sql: string, params: unknown[] = []): Promise<void> => {
      await runQuery(sql, params);
    },
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => {
      const prev = txChain;
      let release!: () => void;
      txChain = new Promise<void>((res) => { release = res; });
      await prev;
      // Clone arrays so thrown errors inside the transaction truly roll back writes.
      const staged = {
        votes: votes.map((v) => ({ ...v })),
        messages: messages.map((m) => ({ ...m })),
        wakeupBatchIds: new Set(wakeupBatchIds),
        lockedVoteIds: new Set<string>(),
      };
      const tx = {
        query: (sql: string, params: unknown[] = []) => runQuery(sql, params, staged),
        queryOne: async <R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<R | null> => {
          const rows = await runQuery<R>(sql, params, staged);
          return rows[0] ?? null;
        },
        execute: async (sql: string, params: unknown[] = []): Promise<void> => {
          await runQuery(sql, params, staged);
        },
      } as unknown as Database;
      try {
        await Promise.resolve();
        const result = await fn(tx);
        votes.splice(0, votes.length, ...staged.votes);
        messages.splice(0, messages.length, ...staged.messages);
        wakeupBatchIds.clear();
        for (const id of staged.wakeupBatchIds) wakeupBatchIds.add(id);
        return result;
      } finally {
        release();
      }
    },
    listen: async () => ({ unlisten: async () => {} }),
  } as unknown as Database;

  return {
    db,
    servers,
    sessions,
    subSessions,
    sessionShares,
    agents,
    threads,
    votes,
    messages,
    setOnBeforeThreadLock: (fn: () => void) => { onBeforeThreadLock = fn; },
    setOnBeforeInsertMessages: (fn: () => void) => { onBeforeInsertMessagesHook = fn; },
  };
}

describe('quick-collab votes API', () => {
  const jwtKey = 'test-jwt-signing-key-for-votes-123456';
  const serverToken = 'daemon-vote-secret-token';
  const peerToken = 'daemon-peer-secret-token';
  let fake: ReturnType<typeof createFakeVoteDb>;
  let app: ReturnType<typeof buildApp>;
  let browserFrames: Array<Record<string, unknown>>;
  let daemonFrames: Array<Record<string, unknown>>;
  let notifies: QuickCollabNotifyPayload[];
  let nowMs: number;
  let ownerJwt: string;
  let otherJwt: string;

  beforeEach(() => {
    nowMs = 1_750_000_000_000;
    browserFrames = [];
    daemonFrames = [];
    notifies = [];
    fake = createFakeVoteDb();
    ownerJwt = signJwt({ sub: 'u_owner', role: 'owner', type: 'web' }, jwtKey, 3600);
    otherJwt = signJwt({ sub: 'u_other', role: 'owner', type: 'web' }, jwtKey, 3600);

    fake.servers.set('srv_host', {
      id: 'srv_host',
      node_id: null,
      user_id: 'u_owner',
      name: 'host-box',
      token_hash: sha256Hex(serverToken),
      node_role: 'full',
      revoked_at: null,
      status: 'online',
      last_heartbeat_at: nowMs,
    });
    fake.servers.set('srv_peer', {
      id: 'srv_peer',
      node_id: null,
      user_id: 'u_owner',
      name: 'peer-box',
      token_hash: sha256Hex(peerToken),
      node_role: 'full',
      revoked_at: null,
      status: 'online',
      last_heartbeat_at: nowMs,
    });
    fake.sessions.push(
      {
        id: 'sess_host',
        server_id: 'srv_host',
        name: 'deck_proj_brain',
        project_name: 'proj',
        label: 'Host',
        role: 'brain',
        agent_type: 'claude-code',
        state: 'idle',
        created_at: nowMs,
      },
      {
        id: 'sess_other_root',
        server_id: 'srv_host',
        name: 'deck_other_brain',
        project_name: 'other',
        label: 'Other Root',
        role: 'brain',
        agent_type: 'claude-code',
        state: 'idle',
        created_at: nowMs,
      },
      {
        id: 'sess_a',
        server_id: 'srv_host',
        name: 'deck_alpha_brain',
        project_name: 'alpha',
        label: 'Alpha',
        role: 'brain',
        agent_type: 'codex-sdk',
        state: 'idle',
        created_at: nowMs,
      },
      {
        id: 'sess_b',
        server_id: 'srv_peer',
        name: 'deck_beta_brain',
        project_name: 'beta',
        label: 'Beta',
        role: 'brain',
        agent_type: 'claude-code-sdk',
        state: 'idle',
        created_at: nowMs,
      },
    );
    fake.agents.push(
      {
        id: 'ag_a',
        user_id: 'u_owner',
        host_server_id: 'srv_host',
        host_session_key: 'deck_proj_brain',
        target_server_id: 'srv_host',
        target_session_key: 'deck_alpha_brain',
        target_kind: 'main',
        custom_alias: 'Alice',
        sort_order: 1,
        created_at: nowMs,
      },
      {
        id: 'ag_b',
        user_id: 'u_owner',
        host_server_id: 'srv_host',
        host_session_key: 'deck_proj_brain',
        target_server_id: 'srv_peer',
        target_session_key: 'deck_beta_brain',
        target_kind: 'main',
        custom_alias: 'Bob',
        sort_order: 2,
        created_at: nowMs,
      },
    );

    __setQuickCollabRuntimeDepsForTests({
      now: () => nowMs,
      getBridge: () => ({
        isDaemonConnected: () => false,
        tryBroadcastToBrowsers: (frame: Record<string, unknown>) => {
          browserFrames.push(frame);
        },
        trySendQuickCollabFrame: (frame: Record<string, unknown>) => {
          daemonFrames.push(frame);
          return true;
        },
      }) as never,
      publishNotify: async (_db, payload) => {
        notifies.push(payload);
        return true;
      },
    });

    app = buildApp({
      NODE_ENV: 'test',
      JWT_SIGNING_KEY: jwtKey,
      BOT_ENCRYPTION_KEY: 'test-bot-encryption-key-0123456789abcdef',
      DB: fake.db,
    } as unknown as Env);
  });

  afterEach(() => {
    __setQuickCollabRuntimeDepsForTests(null);
    vi.restoreAllMocks();
  });

  const daemonHeaders = (serverId = 'srv_host', token = serverToken, authority?: string) => ({
    'Content-Type': 'application/json',
    [SERVER_ID_HEADER]: serverId,
    Authorization: `Bearer ${token}`,
    ...(authority ? { [SHARED_MACHINE_AUTHORITY_HEADER]: authority } : {}),
  });

  const webHeaders = (jwt = ownerJwt) => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${jwt}`,
  });

  it('strictly validates question, option count/emptiness/lengths, and reason without silent filtering or truncation', async () => {
    const cases: Array<Record<string, unknown>> = [
      { hostSessionKey: 'deck_proj_brain', question: 'Q?', options: ['only-one'] },
      { hostSessionKey: 'deck_proj_brain', question: 'Q?', options: Array.from({ length: 9 }, (_, i) => `O${i}`) },
      { hostSessionKey: 'deck_proj_brain', question: 'Q?', options: ['A', '   ', 'B'] },
      { hostSessionKey: 'deck_proj_brain', question: 'x'.repeat(301), options: ['A', 'B'] },
      { hostSessionKey: 'deck_proj_brain', question: 'Q?', options: ['A', 'y'.repeat(121)] },
    ];
    for (const payload of cases) {
      const res = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
        method: 'POST',
        headers: daemonHeaders(),
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe(QUICK_COLLAB_VOTE_ERRORS.INVALID_REQUEST);
    }
    expect(fake.votes).toHaveLength(0);

    // 2 and 8 non-empty options are accepted.
    const eightRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({
        hostSessionKey: 'deck_proj_brain',
        question: 'Pick 1 of 8',
        options: Array.from({ length: 8 }, (_, i) => `Opt ${i}`),
      }),
    });
    expect(eightRes.status).toBe(201);
    const eightVote = ((await eightRes.json()) as { vote: QuickCollabVoteRecord }).vote;

    // Overlong reason rejected without truncation.
    const badReason = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${eightVote.id}/cast`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ voterSessionKey: 'deck_alpha_brain', optionIndex: 0, reason: 'r'.repeat(241) }),
    });
    expect(badReason.status).toBe(400);
    expect(((await badReason.json()) as { error: string }).error).toBe(QUICK_COLLAB_VOTE_ERRORS.INVALID_REQUEST);
  });

  it('filters out deleted roster members, rejects all-deleted roster, and rolls back on concurrent thread close or insert error', async () => {
    // 1 active + 1 deleted member: creates vote for active member ONLY and broadcasts ONLY to active member.
    fake.agents.push({
      id: 'ag_ghost',
      user_id: 'u_owner',
      host_server_id: 'srv_host',
      host_session_key: 'deck_proj_brain',
      target_server_id: 'srv_host',
      target_session_key: 'deck_deleted_brain',
      target_kind: 'main',
      custom_alias: 'Ghost',
      sort_order: 3,
      created_at: nowMs,
    });
    const partialRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_proj_brain', question: 'Live only?', options: ['Yes', 'No'] }),
    });
    expect(partialRes.status).toBe(201);
    const partialVote = ((await partialRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(partialVote.eligibleVoters.map((v) => v.sessionKey)).toEqual(['deck_alpha_brain', 'deck_beta_brain']);
    expect(fake.messages).toHaveLength(2);
    expect(fake.messages.some((m) => m.target_session_key === 'deck_deleted_brain')).toBe(false);

    // Thread closes concurrently right before Phase A lock: returns 409 and leaves NO orphan vote row.
    const votesBefore = fake.votes.length;
    fake.setOnBeforeThreadLock(() => {
      for (const t of fake.threads) t.status = 'closed';
    });
    const raceRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_proj_brain', question: 'Race?', options: ['A', 'B'] }),
    });
    expect(raceRes.status).toBe(409);
    expect(((await raceRes.json()) as { error: string }).error).toBe(QUICK_COLLAB_ERRORS.THREAD_CLOSED);
    expect(fake.votes).toHaveLength(votesBefore);

    // Message insert throws inside Phase A: rolls back vote row cleanly.
    for (const t of fake.threads) t.status = 'active';
    fake.setOnBeforeInsertMessages(() => {
      throw new Error('simulated message insert failure');
    });
    const rollbackRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_proj_brain', question: 'Rollback?', options: ['A', 'B'] }),
    });
    expect(rollbackRes.status).toBe(500);
    expect(fake.votes).toHaveLength(votesBefore);

    // All members deleted -> 400 NO_ELIGIBLE_VOTERS and zero new votes.
    fake.agents.length = 0;
    fake.agents.push({
      id: 'ag_only_ghost',
      user_id: 'u_owner',
      host_server_id: 'srv_host',
      host_session_key: 'deck_proj_brain',
      target_server_id: 'srv_host',
      target_session_key: 'deck_deleted_brain',
      target_kind: 'main',
      custom_alias: 'Ghost',
      sort_order: 1,
      created_at: nowMs,
    });
    const emptyRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_proj_brain', question: 'None?', options: ['A', 'B'] }),
    });
    expect(emptyRes.status).toBe(400);
    expect(((await emptyRes.json()) as { error: string }).error).toBe(QUICK_COLLAB_VOTE_ERRORS.NO_ELIGIBLE_VOTERS);
    expect(fake.votes).toHaveLength(votesBefore);
  });

  it('authorizes member/host before returning 409 vote_closed or 400 bounds errors, and handles full lifecycle with monotonic version', async () => {
    const createRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({
        hostSessionKey: 'deck_proj_brain',
        question: 'Which deployment window?',
        options: ['Tonight', 'Tomorrow'],
      }),
    });
    expect(createRes.status).toBe(201);
    const { vote } = (await createRes.json()) as { vote: QuickCollabVoteRecord };
    expect(vote.version).toBe(1);
    expect(vote.status).toBe(QUICK_COLLAB_VOTE_STATUS.OPEN);
    expect(fake.messages.every((m) => m.wake_host_on_reply === false)).toBe(true);
    expect(browserFrames.some((f) => f.type === QUICK_COLLAB_VOTE_WS_MSG)).toBe(true);
    expect(daemonFrames.some((f) => f.type === QUICK_COLLAB_VOTE_WS_MSG)).toBe(true);
    expect(notifies.some((n) => n.kind === QUICK_COLLAB_NOTIFY_KINDS.VOTE_UPDATED && n.voteId === vote.id)).toBe(true);

    // Cross-tenant 403.
    expect((await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}`, { headers: webHeaders(otherJwt) })).status).toBe(403);
    expect((await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
      method: 'POST',
      headers: webHeaders(otherJwt),
      body: JSON.stringify({ optionIndex: 0 }),
    })).status).toBe(403);

    // Same-user non-member on OPEN vote with OOB optionIndex MUST return 403 (not 400).
    expect((await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ voterSessionKey: 'deck_intruder', optionIndex: 99 }),
    })).status).toBe(403);

    // Non-host eligible voter cannot close.
    expect((await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/close`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_alpha_brain' }),
    })).status).toBe(403);

    // Web owner ballot bumps version to 2 without closing eligible AI voters.
    const ownerVoteRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
      method: 'POST',
      headers: webHeaders(),
      body: JSON.stringify({ optionIndex: 1, reason: 'Safer window' }),
    });
    expect(ownerVoteRes.status).toBe(200);
    const afterOwner = ((await ownerVoteRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(afterOwner.version).toBe(2);
    expect(afterOwner.status).toBe(QUICK_COLLAB_VOTE_STATUS.OPEN);
    expect(afterOwner.ballots[0]).toMatchObject({ voterKey: quickCollabVoteOwnerKey('u_owner'), isHuman: true });

    // Same voter votes option 0, then recasts to option 1 BEFORE closing vote.
    const aliceFirstRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ voterSessionKey: 'deck_alpha_brain', optionIndex: 0, reason: 'Initial' }),
    });
    expect(aliceFirstRes.status).toBe(200);
    const afterAliceFirst = ((await aliceFirstRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(afterAliceFirst.version).toBe(3);
    expect(afterAliceFirst.status).toBe(QUICK_COLLAB_VOTE_STATUS.OPEN);
    expect(afterAliceFirst.tally.totalVotes).toBe(2);

    const aliceRecastRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ voterSessionKey: 'deck_alpha_brain', optionIndex: 1, reason: 'Changed mind' }),
    });
    expect(aliceRecastRes.status).toBe(200);
    const afterAliceRecast = ((await aliceRecastRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(afterAliceRecast.version).toBe(4);
    expect(afterAliceRecast.status).toBe(QUICK_COLLAB_VOTE_STATUS.OPEN);
    expect(afterAliceRecast.tally.totalVotes).toBe(2);
    expect(afterAliceRecast.ballots.filter((b) => b.voterKey === quickCollabVoteVoterKey('srv_host', 'deck_alpha_brain'))).toEqual([
      expect.objectContaining({ optionIndex: 1, reason: 'Changed mind' }),
    ]);

    // Bob's final vote auto-closes (version 5) and emits exactly ONE wakeup.
    const bobRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
      method: 'POST',
      headers: daemonHeaders('srv_peer', peerToken),
      body: JSON.stringify({ voterSessionKey: 'deck_beta_brain', optionIndex: 0 }),
    });
    expect(bobRes.status).toBe(200);

    const finalVote = ((await (await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}`, { headers: webHeaders() })).json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(finalVote.status).toBe(QUICK_COLLAB_VOTE_STATUS.CLOSED);
    expect(finalVote.version).toBe(5);
    expect(finalVote.tally.totalVotes).toBe(3);
    expect(finalVote.winnerIndex).toBe(1);
    expect(fake.messages.filter((m) => m.batch_id === quickCollabVoteWakeupBatchId(vote.id))).toHaveLength(1);

    // Same-user non-member on CLOSED vote MUST still return 403 (never leak 409 vote_closed).
    expect((await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ voterSessionKey: 'deck_intruder', optionIndex: 0 }),
    })).status).toBe(403);

    // Legitimate eligible member on CLOSED vote returns 409 vote_closed.
    const lateMember = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ voterSessionKey: 'deck_alpha_brain', optionIndex: 0 }),
    });
    expect(lateMember.status).toBe(409);
    expect(((await lateMember.json()) as { error: string }).error).toBe(QUICK_COLLAB_VOTE_ERRORS.CLOSED);

    // Double close is idempotent and does not bump version or add wakeup.
    const closeAgain = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/close`, {
      method: 'POST',
      headers: webHeaders(),
      body: JSON.stringify({}),
    });
    expect(closeAgain.status).toBe(200);
    expect(((await closeAgain.json()) as { vote: QuickCollabVoteRecord }).vote.version).toBe(5);
    expect(fake.messages.filter((m) => m.batch_id === quickCollabVoteWakeupBatchId(vote.id))).toHaveLength(1);

    // Cross-pod notify helper delivers the stored versioned frame locally.
    browserFrames.length = 0;
    daemonFrames.length = 0;
    expect(await deliverQuickCollabVoteUpdatedOnPod(fake.db, vote.id, 'srv_host')).toBe(true);
    expect(browserFrames).toHaveLength(1);
    expect((browserFrames[0] as { vote: QuickCollabVoteRecord }).vote.version).toBe(5);
    expect(daemonFrames).toHaveLength(1);
  });

  it('allows authorized participant sub-session to create, GET, cast, and close, while denying sub-session under another root', async () => {
    fake.sessionShares.push({
      id: 'share_p',
      server_id: 'srv_host',
      session_name: 'deck_proj_brain',
      target_user_id: 'u_part',
      role: 'participant',
      created_by: 'u_owner',
      created_at: nowMs,
      updated_at: nowMs,
      expires_at: null,
      revoked_at: null,
    });
    fake.subSessions.push(
      {
        id: 'valid',
        server_id: 'srv_host',
        type: 'claude-code',
        label: 'Valid Sub',
        parent_session: 'deck_proj_brain',
        closed_at: null,
        created_at: nowMs,
      },
      {
        id: 'wrong',
        server_id: 'srv_host',
        type: 'claude-code',
        label: 'Other Root Sub',
        parent_session: 'deck_other_brain',
        closed_at: null,
        created_at: nowMs,
      },
    );
    // Add an eligible voter belonging to u_part under the valid sub-session host.
    fake.agents.push({
      id: 'ag_part_a',
      user_id: 'u_part',
      host_server_id: 'srv_host',
      host_session_key: 'deck_sub_valid',
      target_server_id: 'srv_host',
      target_session_key: 'deck_proj_brain',
      target_kind: 'main',
      custom_alias: 'Root',
      sort_order: 1,
      created_at: nowMs,
    });

    const partToken = await issueSharedMachineAuthorityForSession(fake.db, {
      actorUserId: 'u_part',
      sourceServerId: 'srv_host',
      sessionName: 'deck_proj_brain',
      shareTarget: { kind: 'main', serverId: 'srv_host', sessionName: 'deck_proj_brain' },
      actionId: 'act-qc-vote-sub',
    });
    expect(partToken).toBeTruthy();

    // Valid participant sub-session creates vote.
    const createRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers: daemonHeaders('srv_host', serverToken, partToken!),
      body: JSON.stringify({
        hostSessionKey: 'deck_sub_valid',
        question: 'Sub vote?',
        options: ['Go', 'Wait'],
      }),
    });
    expect(createRes.status).toBe(201);
    const vote = ((await createRes.json()) as { vote: QuickCollabVoteRecord }).vote;

    // Valid participant sub-session GET, cast, close ALL succeed.
    expect((await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}?sessionKey=deck_sub_valid`, {
      headers: daemonHeaders('srv_host', serverToken, partToken!),
    })).status).toBe(200);
    expect((await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
      method: 'POST',
      headers: daemonHeaders('srv_host', serverToken, partToken!),
      body: JSON.stringify({ voterSessionKey: 'deck_sub_valid', optionIndex: 0 }),
    })).status).toBe(200);

    // Sub-session under a DIFFERENT root session is rejected with 403 on GET/cast/close.
    expect((await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}?sessionKey=deck_sub_wrong`, {
      headers: daemonHeaders('srv_host', serverToken, partToken!),
    })).status).toBe(403);
    expect((await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
      method: 'POST',
      headers: daemonHeaders('srv_host', serverToken, partToken!),
      body: JSON.stringify({ voterSessionKey: 'deck_sub_wrong', optionIndex: 0 }),
    })).status).toBe(403);
    expect((await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/close`, {
      method: 'POST',
      headers: daemonHeaders('srv_host', serverToken, partToken!),
      body: JSON.stringify({ hostSessionKey: 'deck_sub_wrong' }),
    })).status).toBe(403);

    // Valid participant sub-session closes cleanly.
    expect((await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/close`, {
      method: 'POST',
      headers: daemonHeaders('srv_host', serverToken, partToken!),
      body: JSON.stringify({ hostSessionKey: 'deck_sub_valid' }),
    })).status).toBe(200);
  });

  it('triggers Host wakeup on Web owner early close, but not on Host daemon close', async () => {
    const c1 = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_proj_brain', question: 'Q1?', options: ['A', 'B'] }),
    });
    const vote1 = ((await c1.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect((await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote1.id}/close`, {
      method: 'POST',
      headers: webHeaders(),
      body: JSON.stringify({}),
    })).status).toBe(200);
    expect(fake.messages.filter((m) => m.batch_id === quickCollabVoteWakeupBatchId(vote1.id))).toHaveLength(1);

    const c2 = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_proj_brain', question: 'Q2?', options: ['A', 'B'] }),
    });
    const vote2 = ((await c2.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect((await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote2.id}/close`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_proj_brain' }),
    })).status).toBe(200);
    expect(fake.messages.filter((m) => m.batch_id === quickCollabVoteWakeupBatchId(vote2.id))).toHaveLength(0);
  });
});
