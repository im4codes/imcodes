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
  QUICK_COLLAB_VOTE_VISIBILITY,
  QUICK_COLLAB_VOTE_WS_MSG,
  quickCollabVoteOwnerKey,
  quickCollabVoteVoterKey,
  quickCollabVoteWakeupBatchId,
  type QuickCollabVoteRecord,
} from '../../shared/quick-collab-votes.js';
import { SHARED_MACHINE_AUTHORITY_HEADER } from '../../shared/shared-machine-authority.js';
import { issueSharedMachineAuthorityForSession } from '../src/share/shared-machine-authority.js';
import { __setQuickCollabRuntimeDepsForTests, deliverQuickCollabMessageOnPod } from '../src/routes/quick-collab.js';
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
  visibility?: 'blind' | 'public';
  review_kind?: 'general' | 'council' | null;
  timeout_at?: number | null;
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
  transport_config?: Record<string, unknown>;
  execution_clone_metadata?: unknown;
}

interface MessageRow {
  id: string;
  correlation_id?: string | null;
  thread_id: string | null;
  batch_id: string | null;
  wake_host_on_reply: boolean;
  user_id: string;
  origin_server_id: string;
  origin_server_name?: string;
  origin_session_key: string;
  origin_alias?: string;
  target_server_id: string;
  target_session_key: string;
  target_kind: 'main' | 'sub';
  target_alias: string;
  body: string;
  origin_body?: string | null;
  reply_text?: string | null;
  status: string;
  expires_at?: number;
  created_at?: number;
  updated_at?: number;
  mirrored_at?: number | null;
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
    advisory_council_json?: string | null;
    transport_config?: Record<string, unknown> | null;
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
    if (s.includes('FROM sub_sessions') && s.includes('server_id = $1') && s.includes('closed_at IS NULL')) {
      return subSessions.filter((r) => r.server_id === params[0] && r.closed_at === null && !r.execution_clone_metadata) as T[];
    }
    if (s.includes('FROM sub_sessions') && s.includes('server_id = $1') && s.includes('parent_session = $2')) {
      return subSessions.filter((r) => r.server_id === params[0] && r.parent_session === params[1]) as T[];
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
    if (s.startsWith('SELECT advisory_council_json, transport_config FROM sessions WHERE server_id = $1 AND name = $2')) {
      const row = sessions.find((r) => r.server_id === params[0] && r.name === params[1]);
      return (row ? [{ advisory_council_json: row.advisory_council_json ?? null, transport_config: row.transport_config ?? null }] : []) as T[];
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
        visibility: params[10] === 'public' ? 'public' : 'blind',
        review_kind: params[11] === 'council' ? 'council' : 'general',
        timeout_at: params[14] == null ? null : Number(params[14]),
        winner_index: null,
        version: 1,
        created_at: Number(params[9]),
        closed_at: null,
      };
      voteStore.push(row);
      return [{ ...row }] as T[];
    }
    if (s.startsWith('SELECT id, status') && s.includes('FROM quick_collab_votes WHERE id = ANY($1::text[])')) {
      const ids = params[0] as string[];
      return voteStore.filter((v) => ids.includes(v.id)).map((v) => ({ id: v.id, status: v.status, review_kind: v.review_kind ?? null })) as T[];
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
      const [ballotsJson, status, winnerIndex, closedAt, councilOutcome, id] = params as [string, 'open' | 'closed', number | null, number | null, string | null, string];
      if (!txState?.lockedVoteIds.has(id)) {
        throw new Error(`Missing SELECT ... FOR UPDATE lock before updating vote ${id}`);
      }
      const target = voteStore.find((v) => v.id === id);
      if (!target) return [] as T[];
      target.ballots_json = ballotsJson;
      target.status = status;
      target.winner_index = winnerIndex;
      target.closed_at = closedAt;
      (target as VoteRow & { council_outcome?: string | null }).council_outcome = councilOutcome;
      target.version += 1;
      return [{ ...target }] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_votes SET status = $1')) {
      const [status, winnerIndex, closedAt, councilOutcome, id] = params as ['open' | 'closed', number | null, number | null, string | null, string];
      if (!txState?.lockedVoteIds.has(id)) {
        throw new Error(`Missing SELECT ... FOR UPDATE lock before closing vote ${id}`);
      }
      const target = voteStore.find((v) => v.id === id);
      if (!target) return [] as T[];
      target.status = status;
      target.winner_index = winnerIndex;
      target.closed_at = closedAt;
      (target as VoteRow & { council_outcome?: string | null }).council_outcome = councilOutcome;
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
          correlation_id: params[1] == null ? null : String(params[1]),
          thread_id: params[2] == null ? null : String(params[2]),
          batch_id: batchId,
          wake_host_on_reply: false,
          user_id: String(params[4]),
          origin_server_id: String(params[5]),
          origin_server_name: String(params[6]),
          origin_session_key: String(params[7]),
          origin_alias: String(params[8]),
          target_server_id: String(params[9]),
          target_session_key: String(params[10]),
          target_kind: params[11] === 'sub' ? 'sub' : 'main',
          target_alias: String(params[12]),
          body: String(params[13]),
          origin_body: String(params[13]),
          status: String(params[14]),
          expires_at: Number(params[15]),
          created_at: Number(params[16]),
          updated_at: Number(params[16]),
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
        correlation_id: params[1] == null ? null : String(params[1]),
        thread_id: params[2] == null ? null : String(params[2]),
        batch_id: params[3] == null ? null : String(params[3]),
        wake_host_on_reply: Boolean(params[4]),
        user_id: String(params[6]),
        origin_server_id: String(params[7]),
        origin_server_name: String(params[8]),
        origin_session_key: String(params[9]),
        origin_alias: String(params[10]),
        target_server_id: String(params[11]),
        target_session_key: String(params[12]),
        target_kind: params[13] === 'sub' ? 'sub' : 'main',
        target_alias: String(params[14]),
        body: String(params[15]),
        origin_body: params[19] == null ? String(params[15]) : String(params[19]),
        status: String(params[16]),
        expires_at: Number(params[17]),
        created_at: Number(params[18]),
        updated_at: Number(params[18]),
      };
      msgStore.push(row);
      return [row] as T[];
    }
    if (s.includes('FROM quick_collab_messages WHERE thread_id = $1 AND id <> $2')) {
      return msgStore
        .filter((m) => m.thread_id === params[0] && m.id !== params[1])
        .sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0))
        .slice(0, Number(params[2])) as T[];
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

    // Web owner ballot bumps version to 2 without requiring a reason (1-tap UX preserved).
    const ownerVoteRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
      method: 'POST',
      headers: webHeaders(),
      body: JSON.stringify({ optionIndex: 1 }),
    });
    expect(ownerVoteRes.status).toBe(200);
    const afterOwner = ((await ownerVoteRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(afterOwner.version).toBe(2);
    expect(afterOwner.status).toBe(QUICK_COLLAB_VOTE_STATUS.OPEN);
    expect(afterOwner.blindRedacted).toBeUndefined();
    expect(afterOwner.ballots[0]).toMatchObject({ voterKey: quickCollabVoteOwnerKey('u_owner'), isHuman: true });

    // AI daemon cast rejects missing or rubber-stamp reasons with 400.
    for (const bad of [undefined, '   ', 'ok', 'agree', '同意', '同上']) {
      const badCast = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
        method: 'POST',
        headers: daemonHeaders(),
        body: JSON.stringify({ voterSessionKey: 'deck_alpha_brain', optionIndex: 0, ...(bad !== undefined ? { reason: bad } : {}) }),
      });
      expect(badCast.status).toBe(400);
    }

    // Same voter votes option 0, then recasts to option 1 BEFORE closing vote.
    // Daemon HTTP response MUST be blind-redacted (only caller's own ballot visible),
    // while WS broadcast to Web UI stays FULL unredacted.
    const aliceFirstRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ voterSessionKey: 'deck_alpha_brain', optionIndex: 0, reason: 'Initial check showed lower blast radius' }),
    });
    expect(aliceFirstRes.status).toBe(200);
    const afterAliceFirst = ((await aliceFirstRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(afterAliceFirst.version).toBe(3);
    expect(afterAliceFirst.status).toBe(QUICK_COLLAB_VOTE_STATUS.OPEN);
    expect(afterAliceFirst.blindRedacted).toBe(true);
    expect(afterAliceFirst.tally.totalVotes).toBe(2);
    expect(afterAliceFirst.ballots.map((b) => b.voterKey)).toEqual([quickCollabVoteVoterKey('srv_host', 'deck_alpha_brain')]);
    expect(afterAliceFirst.tally.options.every((o) => o.count === 0 && o.percent === 0 && o.ballots.length === 0)).toBe(true);
    const wsAfterAlice = (browserFrames[browserFrames.length - 1] as { vote: QuickCollabVoteRecord }).vote;
    expect(wsAfterAlice.blindRedacted).toBeUndefined();
    expect(wsAfterAlice.ballots).toHaveLength(2);
    expect(wsAfterAlice.tally.options[0]?.count).toBe(1);
    expect(wsAfterAlice.tally.options[1]?.count).toBe(1);

    // Bob GET while OPEN must NOT see Owner's or Alice's ballot or reason.
    const bobStatusOpen = ((await (await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}?sessionKey=deck_beta_brain`, {
      headers: daemonHeaders('srv_peer', peerToken),
    })).json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(bobStatusOpen.blindRedacted).toBe(true);
    expect(bobStatusOpen.ballots).toEqual([]);
    expect(bobStatusOpen.tally.totalVotes).toBe(2);
    expect(bobStatusOpen.tally.options.every((o) => o.count === 0 && o.ballots.length === 0)).toBe(true);

    // Web owner GET while OPEN still sees FULL unredacted state.
    const webStatusOpen = ((await (await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}`, {
      headers: webHeaders(),
    })).json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(webStatusOpen.blindRedacted).toBeUndefined();
    expect(webStatusOpen.ballots).toHaveLength(2);

    const aliceRecastRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ voterSessionKey: 'deck_alpha_brain', optionIndex: 1, reason: 'Changed mind after checking deploy freeze' }),
    });
    expect(aliceRecastRes.status).toBe(200);
    const afterAliceRecast = ((await aliceRecastRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(afterAliceRecast.version).toBe(4);
    expect(afterAliceRecast.status).toBe(QUICK_COLLAB_VOTE_STATUS.OPEN);
    expect(afterAliceRecast.blindRedacted).toBe(true);
    expect(afterAliceRecast.tally.totalVotes).toBe(2);
    expect(afterAliceRecast.ballots.filter((b) => b.voterKey === quickCollabVoteVoterKey('srv_host', 'deck_alpha_brain'))).toEqual([
      expect.objectContaining({ optionIndex: 1, reason: 'Changed mind after checking deploy freeze' }),
    ]);

    // Bob's final vote auto-closes (version 5), returns FULL revealed tally, and emits exactly ONE wakeup.
    const bobRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
      method: 'POST',
      headers: daemonHeaders('srv_peer', peerToken),
      body: JSON.stringify({ voterSessionKey: 'deck_beta_brain', optionIndex: 0, reason: 'Tonight avoids weekend on-call gap' }),
    });
    expect(bobRes.status).toBe(200);
    const bobFinal = ((await bobRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(bobFinal.status).toBe(QUICK_COLLAB_VOTE_STATUS.CLOSED);
    expect(bobFinal.blindRedacted).toBeUndefined();
    expect(bobFinal.ballots).toHaveLength(3);
    expect(bobFinal.winnerIndex).toBe(1);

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
      body: JSON.stringify({ voterSessionKey: 'deck_sub_valid', optionIndex: 0, reason: 'Checks passed with clean rollback' }),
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

  it('supports includeHost=true in quorum without sending a self-delivery prompt to Host', async () => {
    const badInclude = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_proj_brain', question: 'Quorum?', options: ['A', 'B'], includeHost: 'yes' }),
    });
    expect(badInclude.status).toBe(400);

    const createRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_proj_brain', question: 'N-party quorum?', options: ['Ship', 'Hold'], includeHost: true }),
    });
    expect(createRes.status).toBe(201);
    const vote = ((await createRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(vote.blindRedacted).toBe(true);
    expect(vote.eligibleVoters.map((v) => v.sessionKey)).toEqual([
      'deck_alpha_brain',
      'deck_beta_brain',
      'deck_proj_brain',
    ]);
    // No self-delivery message to Host!
    expect(fake.messages.some((m) => m.target_session_key === 'deck_proj_brain')).toBe(false);

    // Both peers vote -> MUST stay OPEN (2/3) with 0 wakeups.
    const aRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ voterSessionKey: 'deck_alpha_brain', optionIndex: 0, reason: 'All unit tests pass cleanly' }),
    });
    expect(aRes.status).toBe(200);
    expect(((await aRes.json()) as { vote: QuickCollabVoteRecord }).vote.status).toBe(QUICK_COLLAB_VOTE_STATUS.OPEN);

    const bRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
      method: 'POST',
      headers: daemonHeaders('srv_peer', peerToken),
      body: JSON.stringify({ voterSessionKey: 'deck_beta_brain', optionIndex: 1, reason: 'Risk of migration lock on peak load' }),
    });
    expect(bRes.status).toBe(200);
    const afterPeers = ((await bRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(afterPeers.status).toBe(QUICK_COLLAB_VOTE_STATUS.OPEN);
    expect(afterPeers.blindRedacted).toBe(true);
    expect(afterPeers.tally.eligibleVotedCount).toBe(2);
    expect(afterPeers.tally.eligibleCount).toBe(3);
    expect(afterPeers.tally.allEligibleVoted).toBe(false);
    expect(fake.messages.filter((m) => m.batch_id === quickCollabVoteWakeupBatchId(vote.id))).toHaveLength(0);

    // Host casts the 3rd ballot -> auto-closes (3/3), reveals all ballots, emits 1 wakeup.
    const hRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ voterSessionKey: 'deck_proj_brain', optionIndex: 1, reason: 'Defer until off-peak maintenance window' }),
    });
    expect(hRes.status).toBe(200);
    const finalVote = ((await hRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(finalVote.status).toBe(QUICK_COLLAB_VOTE_STATUS.CLOSED);
    expect(finalVote.blindRedacted).toBeUndefined();
    expect(finalVote.tally.eligibleVotedCount).toBe(3);
    expect(finalVote.winnerIndex).toBe(1);
    expect(finalVote.ballots).toHaveLength(3);
    expect(fake.messages.filter((m) => m.batch_id === quickCollabVoteWakeupBatchId(vote.id))).toHaveLength(1);
  });

  it('serializes concurrent Host and final Peer casts under includeHost=true (N-1 blind, Nth reveals, 1 wakeup)', async () => {
    const createRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({
        hostSessionKey: 'deck_proj_brain',
        question: 'Concurrent quorum?',
        options: ['Ship', 'Hold'],
        includeHost: true,
      }),
    });
    expect(createRes.status).toBe(201);
    const vote = ((await createRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(vote.version).toBe(1);
    expect(vote.eligibleVoters).toHaveLength(3);
    expect(fake.messages.some((m) => m.target_session_key === 'deck_proj_brain')).toBe(false);

    // First peer votes sequentially -> 1/3 open & blind.
    const firstPeerRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({
        voterSessionKey: 'deck_alpha_brain',
        optionIndex: 0,
        reason: 'Unit tests pass cleanly on target branch',
      }),
    });
    expect(firstPeerRes.status).toBe(200);
    const firstPeerVote = ((await firstPeerRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(firstPeerVote.version).toBe(2);
    expect(firstPeerVote.status).toBe(QUICK_COLLAB_VOTE_STATUS.OPEN);
    expect(firstPeerVote.blindRedacted).toBe(true);

    // Host and final Peer cast concurrently via Promise.all against the serialized transaction.
    const [hostRes, bobRes] = await Promise.all([
      app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
        method: 'POST',
        headers: daemonHeaders(),
        body: JSON.stringify({
          voterSessionKey: 'deck_proj_brain',
          optionIndex: 1,
          reason: 'Rollback procedure still needs dry run',
        }),
      }),
      app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
        method: 'POST',
        headers: daemonHeaders('srv_peer', peerToken),
        body: JSON.stringify({
          voterSessionKey: 'deck_beta_brain',
          optionIndex: 1,
          reason: 'Peak traffic window raises lock risk',
        }),
      }),
    ]);
    expect([hostRes.status, bobRes.status]).toEqual([200, 200]);

    const hostBody = ((await hostRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    const bobBody = ((await bobRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    const ordered = [
      { voterKey: 'srv_host/deck_proj_brain', vote: hostBody },
      { voterKey: 'srv_peer/deck_beta_brain', vote: bobBody },
    ].sort((a, b) => (a.vote.version ?? 0) - (b.vote.version ?? 0));

    // Version 3 (N-1): MUST stay OPEN & blind-redacted, exposing only caller's own ballot.
    expect(ordered[0]!.vote.version).toBe(3);
    expect(ordered[0]!.vote.status).toBe(QUICK_COLLAB_VOTE_STATUS.OPEN);
    expect(ordered[0]!.vote.blindRedacted).toBe(true);
    expect(ordered[0]!.vote.tally.eligibleVotedCount).toBe(2);
    expect(ordered[0]!.vote.tally.eligibleCount).toBe(3);
    expect(ordered[0]!.vote.tally.allEligibleVoted).toBe(false);
    expect(ordered[0]!.vote.tally.options.every((o) => o.count === 0 && o.percent === 0 && o.ballots.length === 0)).toBe(true);
    expect(ordered[0]!.vote.ballots).toHaveLength(1);
    expect(ordered[0]!.vote.ballots[0]?.voterKey).toBe(ordered[0]!.voterKey);

    // Version 4 (Nth): MUST auto-close and reveal all 3 ballots cleanly.
    expect(ordered[1]!.vote.version).toBe(4);
    expect(ordered[1]!.vote.status).toBe(QUICK_COLLAB_VOTE_STATUS.CLOSED);
    expect(ordered[1]!.vote.blindRedacted).toBeUndefined();
    expect(ordered[1]!.vote.tally.eligibleVotedCount).toBe(3);
    expect(ordered[1]!.vote.tally.eligibleCount).toBe(3);
    expect(ordered[1]!.vote.tally.allEligibleVoted).toBe(true);
    expect(ordered[1]!.vote.tally.options[0]?.count).toBe(1);
    expect(ordered[1]!.vote.tally.options[1]?.count).toBe(2);
    expect(ordered[1]!.vote.ballots).toHaveLength(3);
    expect(ordered[1]!.vote.winnerIndex).toBe(1);

    // Exactly 1 wakeup message emitted.
    expect(fake.messages.filter((m) => m.batch_id === quickCollabVoteWakeupBatchId(vote.id))).toHaveLength(1);

    // Subsequent daemon GET /:id reveals the full closed vote.
    const finalStatusRes = await app.request(
      `${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}?sessionKey=deck_proj_brain`,
      { headers: daemonHeaders() },
    );
    expect(finalStatusRes.status).toBe(200);
    const finalStatus = ((await finalStatusRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(finalStatus.status).toBe(QUICK_COLLAB_VOTE_STATUS.CLOSED);
    expect(finalStatus.blindRedacted).toBeUndefined();
    expect(finalStatus.ballots).toHaveLength(3);
  });

  it('filters open-vote replies even when a multiline question quotes a closed previous voteId', async () => {
    const dispatchedFrames: Array<Record<string, unknown>> = [];
    __setQuickCollabRuntimeDepsForTests({
      now: () => nowMs,
      getBridge: () => ({
        isDaemonConnected: () => true,
        tryBroadcastToBrowsers: () => {},
        trySendQuickCollabFrame: (frame: Record<string, unknown>) => {
          dispatchedFrames.push(frame);
          return true;
        },
      }) as never,
      publishNotify: async () => true,
    });

    // Seed a previously CLOSED vote in the same thread.
    const prevCreate = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_proj_brain', question: 'Previous decision?', options: ['A', 'B'] }),
    });
    expect(prevCreate.status).toBe(201);
    const prevVote = ((await prevCreate.json()) as { vote: QuickCollabVoteRecord }).vote;
    const prevClose = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${prevVote.id}/close`, {
      method: 'POST',
      headers: webHeaders(),
      body: JSON.stringify({}),
    });
    expect(prevClose.status).toBe(200);

    // Create the NEW open vote whose multiline question quotes `voteId: <prevVote.id>`.
    const curCreate = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({
        hostSessionKey: 'deck_proj_brain',
        threadId: prevVote.threadId!,
        question: `Reconsider previous decision?\nvoteId: ${prevVote.id}`,
        options: ['Keep', 'Change'],
      }),
    });
    expect(curCreate.status).toBe(201);
    const curVote = ((await curCreate.json()) as { vote: QuickCollabVoteRecord }).vote;

    const curMsgAlice = fake.messages.find((m) => m.target_session_key === 'deck_alpha_brain' && m.origin_body?.includes(curVote.id))!;
    expect(curMsgAlice).toBeDefined();
    curMsgAlice.reply_text = 'MULTILINE_OPEN_SPOILER: chose Change';
    curMsgAlice.mirrored_at = nowMs + 15;

    fake.messages.push({
      id: 'qcm_later_multiline_open',
      correlation_id: 'corr_later_multiline_open',
      thread_id: prevVote.threadId!,
      batch_id: null,
      wake_host_on_reply: false,
      user_id: 'u_owner',
      origin_server_id: 'srv_host',
      origin_server_name: 'host-box',
      origin_session_key: 'deck_proj_brain',
      origin_alias: 'Host',
      target_server_id: 'srv_peer',
      target_session_key: 'deck_beta_brain',
      target_kind: 'main',
      target_alias: 'Bob',
      body: 'UNRELATED_FOLLOWUP_WHILE_OPEN',
      origin_body: 'UNRELATED_FOLLOWUP_WHILE_OPEN',
      status: 'pending',
      created_at: nowMs + 30,
      updated_at: nowMs + 30,
      expires_at: nowMs + 60_000,
    });

    // While current vote is OPEN, unrelated later delivery MUST exclude Alice's spoiler.
    dispatchedFrames.length = 0;
    await deliverQuickCollabMessageOnPod(fake.db, 'qcm_later_multiline_open', 'srv_peer', nowMs);
    const openDelivery = dispatchedFrames.find((f) => f.type === 'quick_collab.deliver') as {
      message?: { recentContext?: Array<{ text: string }> };
    } | undefined;
    expect(openDelivery?.message?.recentContext?.some((item) => item.text.includes('MULTILINE_OPEN_SPOILER'))).toBe(false);

    // Once current vote CLOSES, subsequent delivery MAY include it.
    await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${curVote.id}/close`, {
      method: 'POST',
      headers: webHeaders(),
      body: JSON.stringify({}),
    });
    fake.messages.push({
      id: 'qcm_later_multiline_closed',
      correlation_id: 'corr_later_multiline_closed',
      thread_id: prevVote.threadId!,
      batch_id: null,
      wake_host_on_reply: false,
      user_id: 'u_owner',
      origin_server_id: 'srv_host',
      origin_server_name: 'host-box',
      origin_session_key: 'deck_proj_brain',
      origin_alias: 'Host',
      target_server_id: 'srv_peer',
      target_session_key: 'deck_beta_brain',
      target_kind: 'main',
      target_alias: 'Bob',
      body: 'UNRELATED_FOLLOWUP_AFTER_CLOSE',
      origin_body: 'UNRELATED_FOLLOWUP_AFTER_CLOSE',
      status: 'pending',
      created_at: nowMs + 60,
      updated_at: nowMs + 60,
      expires_at: nowMs + 60_000,
    });
    dispatchedFrames.length = 0;
    await deliverQuickCollabMessageOnPod(fake.db, 'qcm_later_multiline_closed', 'srv_peer', nowMs);
    const closedDelivery = dispatchedFrames.find((f) => f.type === 'quick_collab.deliver') as {
      message?: { recentContext?: Array<{ text: string }> };
    } | undefined;
    expect(closedDelivery?.message?.recentContext?.some((item) => item.text.includes('MULTILINE_OPEN_SPOILER'))).toBe(true);
  });

  it('filters same-correlation siblings and open-vote replies out of recentContext while preserving normal chat and closed votes', async () => {
    const dispatchedFrames: Array<Record<string, unknown>> = [];
    __setQuickCollabRuntimeDepsForTests({
      now: () => nowMs,
      getBridge: () => ({
        isDaemonConnected: () => true,
        tryBroadcastToBrowsers: () => {},
        trySendQuickCollabFrame: (frame: Record<string, unknown>) => {
          dispatchedFrames.push(frame);
          return true;
        },
      }) as never,
      publishNotify: async () => true,
    });

    const createRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_proj_brain', question: 'Leak test?', options: ['Opt0', 'Opt1'] }),
    });
    expect(createRes.status).toBe(201);
    const vote = ((await createRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    const threadId = vote.threadId!;

    // Seed normal chat message + simulate Alice having already replied to the open vote prompt.
    const voteMsgAlice = fake.messages.find((m) => m.target_session_key === 'deck_alpha_brain')!;
    const voteMsgBob = fake.messages.find((m) => m.target_session_key === 'deck_beta_brain')!;
    voteMsgAlice.reply_text = 'SECRET_SPOILER: I chose option 0';
    voteMsgAlice.mirrored_at = nowMs + 10;
    voteMsgBob.status = 'pending';
    fake.messages.push(
      {
        id: 'qcm_normal_chat',
        correlation_id: 'corr_normal',
        thread_id: threadId,
        batch_id: null,
        wake_host_on_reply: false,
        user_id: 'u_owner',
        origin_server_id: 'srv_host',
        origin_server_name: 'host-box',
        origin_session_key: 'deck_proj_brain',
        origin_alias: 'Host',
        target_server_id: 'srv_host',
        target_session_key: 'deck_alpha_brain',
        target_kind: 'main',
        target_alias: 'Alice',
        body: 'NORMAL_DISCUSSION_CONTEXT',
        origin_body: 'NORMAL_DISCUSSION_CONTEXT',
        status: 'replied',
        created_at: nowMs - 500,
        updated_at: nowMs - 500,
        expires_at: nowMs + 60_000,
      },
      {
        id: 'qcm_later_unrelated',
        correlation_id: 'corr_later_unrelated',
        thread_id: threadId,
        batch_id: null,
        wake_host_on_reply: false,
        user_id: 'u_owner',
        origin_server_id: 'srv_host',
        origin_server_name: 'host-box',
        origin_session_key: 'deck_proj_brain',
        origin_alias: 'Host',
        target_server_id: 'srv_peer',
        target_session_key: 'deck_beta_brain',
        target_kind: 'main',
        target_alias: 'Bob',
        body: 'FOLLOWUP_QUESTION_WHILE_OPEN',
        origin_body: 'FOLLOWUP_QUESTION_WHILE_OPEN',
        status: 'pending',
        created_at: nowMs + 20,
        updated_at: nowMs + 20,
        expires_at: nowMs + 60_000,
      },
    );

    // 1. Delivering Bob's vote sibling row must exclude Alice's spoiler (same correlation_id).
    dispatchedFrames.length = 0;
    await deliverQuickCollabMessageOnPod(fake.db, voteMsgBob.id, 'srv_peer', nowMs);
    const bobDelivery = dispatchedFrames.find((f) => f.type === 'quick_collab.deliver') as {
      message?: { recentContext?: Array<{ text: string }> };
    } | undefined;
    expect(bobDelivery?.message?.recentContext).toBeDefined();
    expect(bobDelivery?.message?.recentContext?.some((item) => item.text.includes('SECRET_SPOILER'))).toBe(false);
    expect(bobDelivery?.message?.recentContext?.some((item) => item.text.includes('NORMAL_DISCUSSION_CONTEXT'))).toBe(true);

    // 2. Delivering an UNRELATED later message while the vote is still OPEN must STILL exclude open-vote reply.
    dispatchedFrames.length = 0;
    await deliverQuickCollabMessageOnPod(fake.db, 'qcm_later_unrelated', 'srv_peer', nowMs);
    const laterDeliveryOpen = dispatchedFrames.find((f) => f.type === 'quick_collab.deliver') as {
      message?: { recentContext?: Array<{ text: string }> };
    } | undefined;
    expect(laterDeliveryOpen?.message?.recentContext?.some((item) => item.text.includes('SECRET_SPOILER'))).toBe(false);
    expect(laterDeliveryOpen?.message?.recentContext?.some((item) => item.text.includes('NORMAL_DISCUSSION_CONTEXT'))).toBe(true);

    // 3. Once the vote is CLOSED, subsequent context may include it normally.
    await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/close`, {
      method: 'POST',
      headers: webHeaders(),
      body: JSON.stringify({}),
    });
    fake.messages.push({
      id: 'qcm_after_close',
      correlation_id: 'corr_after_close',
      thread_id: threadId,
      batch_id: null,
      wake_host_on_reply: false,
      user_id: 'u_owner',
      origin_server_id: 'srv_host',
      origin_server_name: 'host-box',
      origin_session_key: 'deck_proj_brain',
      origin_alias: 'Host',
      target_server_id: 'srv_peer',
      target_session_key: 'deck_beta_brain',
      target_kind: 'main',
      target_alias: 'Bob',
      body: 'POST_CLOSE_CHAT',
      origin_body: 'POST_CLOSE_CHAT',
      status: 'pending',
      created_at: nowMs + 50,
      updated_at: nowMs + 50,
      expires_at: nowMs + 60_000,
    });
    dispatchedFrames.length = 0;
    await deliverQuickCollabMessageOnPod(fake.db, 'qcm_after_close', 'srv_peer', nowMs);
    const afterCloseDelivery = dispatchedFrames.find((f) => f.type === 'quick_collab.deliver') as {
      message?: { recentContext?: Array<{ text: string }> };
    } | undefined;
    expect(afterCloseDelivery?.message?.recentContext?.some((item) => item.text.includes('SECRET_SPOILER'))).toBe(true);
  });

  it('defaults omitted visibility to blind, rejects invalid visibility with 400, serves live unredacted public ballots, and falls back legacy rows to blind', async () => {
    // 1. Invalid visibility values must return HTTP 400 without silently coercing.
    for (const badVisibility of ['secret', 'PUBLIC', '', 123, true]) {
      const badRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
        method: 'POST',
        headers: daemonHeaders(),
        body: JSON.stringify({
          hostSessionKey: 'deck_proj_brain',
          question: 'Bad visibility?',
          options: ['A', 'B'],
          visibility: badVisibility,
        }),
      });
      expect(badRes.status).toBe(400);
      expect(((await badRes.json()) as { error: string }).error).toBe(QUICK_COLLAB_VOTE_ERRORS.INVALID_REQUEST);
    }

    // 2. Default (omitted visibility) is blind and hides peer ballots while open.
    const blindCreateRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({
        hostSessionKey: 'deck_proj_brain',
        question: 'Default blind poll?',
        options: ['Alpha', 'Beta'],
      }),
    });
    expect(blindCreateRes.status).toBe(201);
    const blindVote = ((await blindCreateRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(blindVote.visibility).toBe(QUICK_COLLAB_VOTE_VISIBILITY.BLIND);
    expect(blindVote.blindRedacted).toBe(true);
    const blindPrompt = fake.messages.find((m) => m.body.includes(blindVote.id))?.body ?? '';
    expect(blindPrompt).toContain('Blind ballot');

    const aliceBlindCast = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${blindVote.id}/cast`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({
        voterSessionKey: 'deck_alpha_brain',
        optionIndex: 0,
        reason: 'Blind choice rationale',
      }),
    });
    expect(aliceBlindCast.status).toBe(200);

    const bobBlindGet = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${blindVote.id}?sessionKey=deck_beta_brain`, {
      method: 'GET',
      headers: daemonHeaders('srv_peer', peerToken),
    });
    expect(bobBlindGet.status).toBe(200);
    const bobBlindView = ((await bobBlindGet.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(bobBlindView.visibility).toBe(QUICK_COLLAB_VOTE_VISIBILITY.BLIND);
    expect(bobBlindView.blindRedacted).toBe(true);
    expect(bobBlindView.ballots).toHaveLength(0);
    expect(bobBlindView.tally.totalVotes).toBe(1);
    expect(bobBlindView.tally.options.every((o) => o.count === 0 && o.percent === 0 && o.ballots.length === 0)).toBe(true);

    // 3. Explicit public visibility reveals live peer ballots/counts/percentages/reasons while open.
    const pubCreateRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({
        hostSessionKey: 'deck_proj_brain',
        question: 'Public live poll?',
        options: ['Ship now', 'Wait'],
        visibility: QUICK_COLLAB_VOTE_VISIBILITY.PUBLIC,
      }),
    });
    expect(pubCreateRes.status).toBe(201);
    const pubVote = ((await pubCreateRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(pubVote.visibility).toBe(QUICK_COLLAB_VOTE_VISIBILITY.PUBLIC);
    expect(pubVote.blindRedacted).toBe(false);
    const pubPrompt = fake.messages.find((m) => m.body.includes(pubVote.id))?.body ?? '';
    expect(pubPrompt).toContain('Public ballot');
    expect(pubPrompt).not.toContain('Blind ballot');

    const alicePubCast = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${pubVote.id}/cast`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({
        voterSessionKey: 'deck_alpha_brain',
        optionIndex: 0,
        reason: 'Tests green and rollback ready',
      }),
    });
    expect(alicePubCast.status).toBe(200);
    const alicePubView = ((await alicePubCast.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(alicePubView.blindRedacted).toBe(false);
    expect(alicePubView.tally.options[0]?.count).toBe(1);
    expect(alicePubView.tally.options[0]?.percent).toBe(100);

    const bobPubGet = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${pubVote.id}?sessionKey=deck_beta_brain`, {
      method: 'GET',
      headers: daemonHeaders('srv_peer', peerToken),
    });
    expect(bobPubGet.status).toBe(200);
    const bobPubView = ((await bobPubGet.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(bobPubView.visibility).toBe(QUICK_COLLAB_VOTE_VISIBILITY.PUBLIC);
    expect(bobPubView.blindRedacted).toBe(false);
    expect(bobPubView.ballots).toHaveLength(1);
    expect(bobPubView.ballots[0]?.alias).toBe('Alice');
    expect(bobPubView.ballots[0]?.reason).toBe('Tests green and rollback ready');
    expect(bobPubView.tally.options[0]?.count).toBe(1);
    expect(bobPubView.tally.options[0]?.percent).toBe(100);

    // 4. Legacy DB row missing visibility column falls back safely to blind while open.
    const storedBlind = fake.votes.find((v) => v.id === blindVote.id)!;
    delete storedBlind.visibility;
    const legacyGet = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${blindVote.id}?sessionKey=deck_beta_brain`, {
      method: 'GET',
      headers: daemonHeaders('srv_peer', peerToken),
    });
    expect(legacyGet.status).toBe(200);
    const legacyView = ((await legacyGet.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(legacyView.visibility).toBe(QUICK_COLLAB_VOTE_VISIBILITY.BLIND);
    expect(legacyView.blindRedacted).toBe(true);
    expect(legacyView.ballots).toHaveLength(0);

    // 5. Closing either blind or public vote reveals full authoritative tally/winner.
    const closeBlindRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${blindVote.id}/close`, {
      method: 'POST',
      headers: webHeaders(),
      body: JSON.stringify({}),
    });
    expect(closeBlindRes.status).toBe(200);
    const closedBlind = ((await closeBlindRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(closedBlind.status).toBe(QUICK_COLLAB_VOTE_STATUS.CLOSED);
    expect(closedBlind.tally.winnerIndex).toBe(0);
    expect(closedBlind.ballots).toHaveLength(1);

    const closePubRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${pubVote.id}/close`, {
      method: 'POST',
      headers: webHeaders(),
      body: JSON.stringify({}),
    });
    expect(closePubRes.status).toBe(200);
    const closedPub = ((await closePubRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(closedPub.status).toBe(QUICK_COLLAB_VOTE_STATUS.CLOSED);
    expect(closedPub.tally.winnerIndex).toBe(0);
    expect(closedPub.ballots).toHaveLength(1);
  });

  it('applies host Advisory Council defaultVisibility and timeoutSec when omitted on council votes while honoring explicit overrides and keeping general votes unchanged', async () => {
    fake.subSessions.push(
      {
        id: 'adv_default_1',
        server_id: 'srv_host',
        type: 'codex-sdk',
        label: 'Risk Advisor',
        parent_session: 'deck_proj_brain',
        closed_at: null,
        created_at: 4000,
        transport_config: { pinned: true, advisor: { slotId: 'slot_1', roleKey: 'risk_auditor', roleLabel: 'Risk Advisor', parentBrainSession: 'deck_proj_brain' } },
      },
      {
        id: 'adv_default_2',
        server_id: 'srv_host',
        type: 'agy-sdk',
        label: 'Pragmatist',
        parent_session: 'deck_proj_brain',
        closed_at: null,
        created_at: 4001,
        transport_config: { pinned: true, advisor: { slotId: 'slot_2', roleKey: 'pragmatist', roleLabel: 'Pragmatist', parentBrainSession: 'deck_proj_brain' } },
      },
    );
    const hostSession = fake.sessions.find((s) => s.server_id === 'srv_host' && s.name === 'deck_proj_brain')!;
    hostSession.advisory_council_json = JSON.stringify({
      templateId: 'general_3',
      slots: [
        { slotId: 'slot_1', roleKey: 'risk_auditor', roleLabel: 'Risk Advisor', agentType: 'codex-sdk', sessionName: 'deck_sub_adv_default_1' },
        { slotId: 'slot_2', roleKey: 'pragmatist', roleLabel: 'Pragmatist', agentType: 'agy-sdk', sessionName: 'deck_sub_adv_default_2' },
      ],
      defaultVisibility: 'public',
      timeoutSec: 300,
      updatedAt: 5000,
    });

    // Omitted visibility and timeoutSec on council vote inherit host config (public + 300s).
    const councilDefaultRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({
        hostSessionKey: 'deck_proj_brain',
        question: 'Council review using host defaults?',
        options: ['Approve', 'Revise'],
        reviewKind: 'council',
      }),
    });
    expect(councilDefaultRes.status).toBe(201);
    const councilDefault = ((await councilDefaultRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(councilDefault.visibility).toBe(QUICK_COLLAB_VOTE_VISIBILITY.PUBLIC);
    expect(councilDefault.timeoutAt).toBe(councilDefault.createdAt + 300 * 1000);

    // Explicit overrides on council vote take precedence over host config.
    const councilOverrideRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({
        hostSessionKey: 'deck_proj_brain',
        question: 'Council review with explicit overrides?',
        options: ['Approve', 'Revise'],
        reviewKind: 'council',
        visibility: QUICK_COLLAB_VOTE_VISIBILITY.BLIND,
        timeoutSec: 45,
      }),
    });
    expect(councilOverrideRes.status).toBe(201);
    const councilOverride = ((await councilOverrideRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(councilOverride.visibility).toBe(QUICK_COLLAB_VOTE_VISIBILITY.BLIND);
    expect(councilOverride.timeoutAt).toBe(councilOverride.createdAt + 45 * 1000);

    // General votes remain blind and ignore host council defaults.
    const generalRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({
        hostSessionKey: 'deck_proj_brain',
        question: 'General poll?',
        options: ['Yes', 'No'],
      }),
    });
    expect(generalRes.status).toBe(201);
    const generalVote = ((await generalRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(generalVote.visibility).toBe(QUICK_COLLAB_VOTE_VISIBILITY.BLIND);
    expect(generalVote.timeoutAt ?? null).toBeNull();
  });
});
