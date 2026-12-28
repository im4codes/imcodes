import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/index.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { sha256Hex, signJwt } from '../src/security/crypto.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import {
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
  created_at: number;
  closed_at: number | null;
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

  const runQuery = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => {
    const s = sql.replace(/\s+/g, ' ').trim();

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
    if (s.includes('FROM sub_sessions')) {
      return [] as T[];
    }
    if (s.includes('FROM quick_collab_agents a')) {
      const [userId, hostServerId, hostSessionKey] = params as [string, string, string];
      const rows = agents
        .filter((a) => a.user_id === userId && a.host_server_id === hostServerId && a.host_session_key === hostSessionKey)
        .sort((a, b) => a.sort_order - b.sort_order || a.created_at - b.created_at)
        .map((a) => ({
          ...a,
          server_name: servers.get(a.target_server_id)?.name ?? null,
        }));
      return rows as T[];
    }
    if (s.includes('FROM quick_collab_agents')) {
      const [userId, hostServerId, hostSessionKey] = params as [string, string, string];
      return agents.filter(
        (a) => a.user_id === userId && a.host_server_id === hostServerId && a.host_session_key === hostSessionKey,
      ) as T[];
    }
    if (s.includes('FROM quick_collab_threads') && s.startsWith('SELECT')) {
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
        created_at: Number(params[9]),
        closed_at: null,
      };
      votes.push(row);
      return [row] as T[];
    }
    if (s.startsWith('SELECT * FROM quick_collab_votes WHERE id = $1 AND host_server_id = $2')) {
      return votes.filter((v) => v.id === params[0] && v.host_server_id === params[1]).map((v) => ({ ...v })) as T[];
    }
    if (s.startsWith('SELECT * FROM quick_collab_votes WHERE id = $1')) {
      return votes.filter((v) => v.id === params[0]).map((v) => ({ ...v })) as T[];
    }
    if (s.startsWith('UPDATE quick_collab_votes SET ballots_json = $1')) {
      const [ballotsJson, status, winnerIndex, closedAt, id] = params as [string, 'open' | 'closed', number | null, number | null, string];
      const target = votes.find((v) => v.id === id);
      if (!target) return [] as T[];
      target.ballots_json = ballotsJson;
      target.status = status;
      target.winner_index = winnerIndex;
      target.closed_at = closedAt;
      return [{ ...target }] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_votes SET status = $1')) {
      const [status, winnerIndex, closedAt, id] = params as ['open' | 'closed', number | null, number | null, string];
      const target = votes.find((v) => v.id === id);
      if (!target) return [] as T[];
      target.status = status;
      target.winner_index = winnerIndex;
      target.closed_at = closedAt;
      return [{ ...target }] as T[];
    }
    if (s.startsWith('INSERT INTO quick_collab_messages')) {
      // Wakeup insert: ($1..$17) with FALSE wake_host_on_reply and batch_id = $4
      if (s.includes('FALSE, 1,')) {
        const batchId = params[3] == null ? null : String(params[3]);
        if (batchId && wakeupBatchIds.has(batchId)) {
          return [] as T[];
        }
        if (batchId) wakeupBatchIds.add(batchId);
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
        messages.push(row);
        return [{ id: row.id }] as T[];
      }
      // executeQuickCollabSendBatch insert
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
      messages.push(row);
      return [row] as T[];
    }
    if (s.includes('FROM quick_collab_messages WHERE id = $1')) {
      return messages.filter((m) => m.id === params[0]) as T[];
    }
    if (s.includes('FROM quick_collab_messages') && s.includes('COUNT(*)')) {
      return [{ cnt: messages.length, count: messages.length }] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_messages')) {
      return [] as T[];
    }
    return [] as T[];
  };

  const db = {
    query: runQuery,
    queryOne: async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const rows = await runQuery<T>(sql, params);
      return rows[0] ?? null;
    },
    execute: async (sql: string, params: unknown[] = []): Promise<void> => {
      await runQuery(sql, params);
    },
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => {
      // Serialize transactions just like PostgreSQL SELECT ... FOR UPDATE row locking.
      const prev = txChain;
      let release!: () => void;
      txChain = new Promise<void>((res) => { release = res; });
      await prev;
      try {
        // Yield once so concurrent callers genuinely queue behind the row lock.
        await Promise.resolve();
        return await fn(db as unknown as Database);
      } finally {
        release();
      }
    },
    listen: async () => ({ unlisten: async () => {} }),
  } as unknown as Database;

  return { db, servers, sessions, agents, threads, votes, messages };
}

describe('quick-collab votes API & migration 170', () => {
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

  beforeEach(async () => {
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

  const daemonHeaders = (serverId = 'srv_host', token = serverToken) => ({
    'Content-Type': 'application/json',
    [SERVER_ID_HEADER]: serverId,
    Authorization: `Bearer ${token}`,
  });

  const webHeaders = (jwt = ownerJwt) => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${jwt}`,
  });

  it('defines idempotent migration 170_quick_collab_votes.sql', () => {
    const sql = readFileSync(
      resolve(import.meta.dirname, '../src/db/migrations/170_quick_collab_votes.sql'),
      'utf8',
    );
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS quick_collab_votes');
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS idx_quick_collab_votes_host_created');
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS idx_quick_collab_votes_thread');
    expect(sql).toContain("CHECK (status IN ('open', 'closed'))");
  });

  it('validates create inputs, rejects windows with no group members, and broadcasts prompts with wakeHostOnReply=false', async () => {
    const badRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_proj_brain', question: 'Q?', options: ['only-one'] }),
    });
    expect(badRes.status).toBe(400);
    expect(((await badRes.json()) as { error: string }).error).toBe(QUICK_COLLAB_VOTE_ERRORS.INVALID_REQUEST);

    fake.agents.length = 0;
    const emptyRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_proj_brain', question: 'Pick?', options: ['A', 'B'] }),
    });
    expect(emptyRes.status).toBe(400);
    expect(((await emptyRes.json()) as { error: string }).error).toBe(QUICK_COLLAB_VOTE_ERRORS.NO_ELIGIBLE_VOTERS);
  });

  it('handles full vote lifecycle, recast, concurrent auto-close single wakeup, 409 after close, and cross-pod notify', async () => {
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
    expect(vote.status).toBe(QUICK_COLLAB_VOTE_STATUS.OPEN);
    expect(vote.eligibleVoters).toHaveLength(2);
    expect(fake.messages.filter((m) => !m.batch_id?.startsWith('wakeup:'))).toHaveLength(2);
    expect(fake.messages.every((m) => m.wake_host_on_reply === false)).toBe(true);
    expect(browserFrames.some((f) => f.type === QUICK_COLLAB_VOTE_WS_MSG)).toBe(true);
    expect(daemonFrames.some((f) => f.type === QUICK_COLLAB_VOTE_WS_MSG)).toBe(true);
    expect(notifies.some((n) => n.kind === QUICK_COLLAB_NOTIFY_KINDS.VOTE_UPDATED && n.voteId === vote.id)).toBe(true);

    // Cross-tenant GET/cast/close rejected with 403.
    expect((await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}`, { headers: webHeaders(otherJwt) })).status).toBe(403);
    expect((await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
      method: 'POST',
      headers: webHeaders(otherJwt),
      body: JSON.stringify({ optionIndex: 0 }),
    })).status).toBe(403);
    expect((await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/close`, {
      method: 'POST',
      headers: webHeaders(otherJwt),
      body: JSON.stringify({}),
    })).status).toBe(403);

    // Non-member daemon rejected with 403.
    expect((await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ voterSessionKey: 'deck_intruder', optionIndex: 0 }),
    })).status).toBe(403);

    // Non-host eligible voter cannot close the vote.
    expect((await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/close`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_alpha_brain' }),
    })).status).toBe(403);

    // Web owner casts human ballot (does NOT auto-close eligible AI voters).
    const ownerVoteRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
      method: 'POST',
      headers: webHeaders(),
      body: JSON.stringify({ optionIndex: 1, reason: 'Safer window' }),
    });
    expect(ownerVoteRes.status).toBe(200);
    const afterOwner = ((await ownerVoteRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(afterOwner.status).toBe(QUICK_COLLAB_VOTE_STATUS.OPEN);
    expect(afterOwner.tally.eligibleVotedCount).toBe(0);
    expect(afterOwner.tally.totalVotes).toBe(1);
    expect(afterOwner.ballots[0]).toMatchObject({
      voterKey: quickCollabVoteOwnerKey('u_owner'),
      isHuman: true,
      optionIndex: 1,
      reason: 'Safer window',
    });

    // Alice votes then recasts concurrently alongside Bob's final vote.
    const [r1, r2] = await Promise.all([
      app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
        method: 'POST',
        headers: daemonHeaders(),
        body: JSON.stringify({ voterSessionKey: 'deck_alpha_brain', optionIndex: 1, reason: 'Matches owner' }),
      }),
      app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
        method: 'POST',
        headers: daemonHeaders('srv_peer', peerToken),
        body: JSON.stringify({ voterSessionKey: 'deck_beta_brain', optionIndex: 0, reason: 'Faster rollout' }),
      }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);

    const getRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}`, { headers: webHeaders() });
    expect(getRes.status).toBe(200);
    const finalVote = ((await getRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(finalVote.status).toBe(QUICK_COLLAB_VOTE_STATUS.CLOSED);
    expect(finalVote.winnerIndex).toBe(1);
    expect(finalVote.tally.eligibleVotedCount).toBe(2);
    expect(finalVote.tally.totalVotes).toBe(3);
    expect(finalVote.ballots.some((b) => b.voterKey === quickCollabVoteVoterKey('srv_host', 'deck_alpha_brain'))).toBe(true);
    expect(finalVote.ballots.some((b) => b.voterKey === quickCollabVoteVoterKey('srv_peer', 'deck_beta_brain'))).toBe(true);

    // Exactly ONE Host wakeup message inserted for this vote.
    const wakeups = fake.messages.filter((m) => m.batch_id === quickCollabVoteWakeupBatchId(vote.id));
    expect(wakeups).toHaveLength(1);
    expect(wakeups[0]!.body).toContain('Winner is [1] Tomorrow.');

    // Subsequent cast returns 409 vote_closed.
    const lateCast = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ voterSessionKey: 'deck_alpha_brain', optionIndex: 0 }),
    });
    expect(lateCast.status).toBe(409);
    expect(((await lateCast.json()) as { error: string }).error).toBe(QUICK_COLLAB_VOTE_ERRORS.CLOSED);

    // Double close is idempotent and inserts no extra wakeup.
    const closeAgain = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/close`, {
      method: 'POST',
      headers: webHeaders(),
      body: JSON.stringify({}),
    });
    expect(closeAgain.status).toBe(200);
    expect(fake.messages.filter((m) => m.batch_id === quickCollabVoteWakeupBatchId(vote.id))).toHaveLength(1);

    // Cross-pod notify helper delivers the stored vote frame locally.
    browserFrames.length = 0;
    daemonFrames.length = 0;
    const delivered = await deliverQuickCollabVoteUpdatedOnPod(fake.db, vote.id, 'srv_host');
    expect(delivered).toBe(true);
    expect(browserFrames).toHaveLength(1);
    expect(daemonFrames).toHaveLength(1);
  });

  it('triggers Host wakeup on Web owner early close, but not on Host daemon close', async () => {
    const c1 = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_proj_brain', question: 'Q1?', options: ['A', 'B'] }),
    });
    const vote1 = ((await c1.json()) as { vote: QuickCollabVoteRecord }).vote;
    const closeWeb = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote1.id}/close`, {
      method: 'POST',
      headers: webHeaders(),
      body: JSON.stringify({}),
    });
    expect(closeWeb.status).toBe(200);
    expect(fake.messages.filter((m) => m.batch_id === quickCollabVoteWakeupBatchId(vote1.id))).toHaveLength(1);

    const c2 = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_proj_brain', question: 'Q2?', options: ['A', 'B'] }),
    });
    const vote2 = ((await c2.json()) as { vote: QuickCollabVoteRecord }).vote;
    const closeDaemon = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote2.id}/close`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_proj_brain' }),
    });
    expect(closeDaemon.status).toBe(200);
    expect(fake.messages.filter((m) => m.batch_id === quickCollabVoteWakeupBatchId(vote2.id))).toHaveLength(0);
  });
});
