import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/index.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { sha256Hex, signJwt } from '../src/security/crypto.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import { QUICK_COLLAB_API_PATH } from '../../shared/quick-collab-agents.js';
import {
  QUICK_COLLAB_ADD_APPROVAL_API_PATH,
  QUICK_COLLAB_ADD_APPROVAL_ERRORS,
  QUICK_COLLAB_ADD_APPROVAL_LIMITS,
  QUICK_COLLAB_ADD_APPROVAL_STATUS,
  QUICK_COLLAB_ADD_APPROVAL_WS_MSG,
  quickCollabAddApprovalWakeupBatchId,
  type QuickCollabAddApprovalRecord,
} from '../../shared/quick-collab-approvals.js';
import { __setQuickCollabRuntimeDepsForTests } from '../src/routes/quick-collab.js';
import {
  filterDefaultMcpCandidates,
  isSameProjectMainSession,
} from '../src/routes/quick-collab-mcp-policy.js';
import {
  __setQuickCollabApprovalPushSenderForTests,
} from '../src/routes/quick-collab-approvals.js';
import type { PushPayload } from '../src/routes/push.js';

interface ServerRow { id: string; user_id: string; name: string; token_hash: string; status: string; last_heartbeat_at: number | null; team_id: string | null; node_role: string | null; revoked_at: number | null; owner_status: string; }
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
interface ApprovalRow {
  id: string;
  user_id: string;
  host_server_id: string;
  host_server_name: string | null;
  host_session_key: string;
  host_label: string | null;
  target_server_id: string;
  target_server_name: string | null;
  target_session_key: string;
  target_kind: 'main' | 'sub';
  target_project_name: string | null;
  target_label: string | null;
  custom_alias: string | null;
  reason: string | null;
  status: string;
  version: number;
  created_at: number;
  updated_at: number;
  expires_at: number;
  decided_at: number | null;
  decided_by: string | null;
}

function createFakeApprovalDb(nowMs: number) {
  const servers: ServerRow[] = [
    { id: 'srv-1', user_id: 'u-1', name: 'local-box', token_hash: sha256Hex('tok-1'), status: 'online', last_heartbeat_at: nowMs, team_id: null, node_role: null, revoked_at: null, owner_status: 'active' },
    { id: 'srv-2', user_id: 'u-1', name: 'peer-box', token_hash: sha256Hex('tok-2'), status: 'online', last_heartbeat_at: nowMs, team_id: null, node_role: null, revoked_at: null, owner_status: 'active' },
    { id: 'srv-other', user_id: 'u-2', name: 'other-box', token_hash: sha256Hex('tok-u2'), status: 'online', last_heartbeat_at: nowMs, team_id: null, node_role: null, revoked_at: null, owner_status: 'active' },
  ];
  const sessions: SessionRow[] = [
    { id: 's-cd-1', server_id: 'srv-1', name: 'deck_cd_brain', project_name: 'imcodes', project_dir: '/home/k/codedeck/codedeck', label: 'CD Host', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 1 },
    { id: 's-cd-2', server_id: 'srv-2', name: 'deck_cd_brain', project_name: 'imcodes', project_dir: '/Users/k/codes/codedeck/codedeck', label: 'CD Peer', role: 'brain', agent_type: 'codex-sdk', state: 'idle', created_at: 2 },
    { id: 's-ops-1', server_id: 'srv-1', name: 'deck_ops_brain', project_name: 'ops', project_dir: '/home/k/ops', label: 'Ops Brain', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 3 },
    { id: 's-empty-host', server_id: 'srv-1', name: 'deck_empty_brain', project_name: '', project_dir: '', label: 'Empty', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 4 },
    { id: 's-priv-u2', server_id: 'srv-other', name: 'deck_priv_brain', project_name: 'priv', project_dir: '/priv', label: 'Private', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: 5 },
  ];
  const subSessions: SubSessionRow[] = [
    { id: 'own1', server_id: 'srv-1', type: 'codex-sdk', label: 'OwnSub', parent_session: 'deck_cd_brain', closed_at: null, execution_clone_metadata: null, created_at: 1 },
    { id: 'own2', server_id: 'srv-1', type: 'codex-sdk', label: 'OwnSibling', parent_session: 'deck_cd_brain', closed_at: null, execution_clone_metadata: null, created_at: 2 },
    { id: 'opschild', server_id: 'srv-1', type: 'codex-sdk', label: 'OpsChild', parent_session: 'deck_ops_brain', closed_at: null, execution_clone_metadata: null, created_at: 3 },
    // Sub-session under a SAME-PROJECT peer main session on srv-2 -> MUST still require Tier-3 approval!
    { id: 'peersub', server_id: 'srv-2', type: 'agy-sdk', label: 'PeerSub', parent_session: 'deck_cd_brain', closed_at: null, execution_clone_metadata: null, created_at: 4 },
  ];
  const apiKeys: Array<{ id: string; key_hash: string; user_id: string; scope: string; revoked_at: number | null; grace_expires_at: number | null }> = [
    { id: 'k-1', key_hash: sha256Hex('deck_api-key-u1'), user_id: 'u-1', scope: 'full', revoked_at: null, grace_expires_at: null },
  ];
  const agents: AgentRow[] = [];
  const approvals: ApprovalRow[] = [];
  const messages: Array<Record<string, unknown>> = [];
  const wakeupBatches = new Set<string>();
  const sessionQueryLog: string[] = [];
  let txChain = Promise.resolve();
  let failNextWakeupInsert: Error | null = null;
  let onBeforeTxCommit: ((staged: { agents: AgentRow[]; approvals: ApprovalRow[]; messages: Array<Record<string, unknown>> }) => void) | null = null;
  let onApprovalRowLocked: (() => void) | null = null;
  let onLockAcquire: ((sql: string) => void) | null = null;

  const runQuery = async <T>(
    sql: string,
    params: unknown[] = [],
    staged?: { agents: AgentRow[]; approvals: ApprovalRow[]; messages: Array<Record<string, unknown>>; wakeupBatches: Set<string> },
  ): Promise<T[]> => {
    const s = sql.replace(/\s+/g, ' ').trim();
    const aStore = staged?.agents ?? agents;
    const apStore = staged?.approvals ?? approvals;
    const mStore = staged?.messages ?? messages;
    const wStore = staged?.wakeupBatches ?? wakeupBatches;

    if (s.includes('FROM api_keys')) {
      return apiKeys
        .filter((k) => k.key_hash === params[0] && k.revoked_at === null)
        .map((k) => ({ ...k, user_status: 'active', password_must_change: false, sessions_valid_after: 0 })) as T[];
    }
    if (s.includes('pg_advisory_xact_lock')) {
      onLockAcquire?.(s);
      return [{ pg_advisory_xact_lock: '' }] as T[];
    }
    if (s.includes('FROM servers WHERE id = $1 AND token_hash = $2')) {
      return servers.filter((r) => r.id === params[0] && r.token_hash === params[1]) as T[];
    }
    if (s.includes('FROM servers WHERE token_hash = $1')) {
      return servers.filter((r) => r.token_hash === params[0]) as T[];
    }
    if (s.includes('FROM servers WHERE id = $1')) {
      return servers.filter((r) => r.id === params[0]) as T[];
    }
    if (s.includes('SELECT EXISTS (SELECT 1 FROM servers WHERE id = $1) AS exists')) {
      return [{ exists: servers.some((r) => r.id === params[0]) }] as T[];
    }
    if (s.includes('SELECT EXISTS (SELECT 1 FROM sessions WHERE server_id = $1 AND name = $2) AS exists')) {
      return [{ exists: sessions.some((r) => r.server_id === params[0] && r.name === params[1]) }] as T[];
    }
    if (s.includes('FROM servers WHERE user_id = $1')) {
      return servers.filter((r) => r.user_id === params[0]) as T[];
    }
    if (s.includes('FROM users') && s.includes('status')) {
      return [{ id: params[0], role: 'owner', status: 'active' }] as T[];
    }
    if (s.includes('FROM sessions WHERE server_id = $1 AND name = $2')) {
      return sessions.filter((r) => r.server_id === params[0] && r.name === params[1]) as T[];
    }
    if (s.includes('FROM sessions WHERE server_id = $1 AND NOT starts_with(name, $2)')) {
      return sessions.filter((r) => r.server_id === params[0] && !r.name.startsWith(String(params[1]))) as T[];
    }
    if (s.includes('FROM sessions WHERE server_id = ANY($1::text[]) AND name = ANY($2::text[])')) {
      sessionQueryLog.push(s);
      const ids = new Set((params[0] as string[]) ?? []);
      const names = new Set((params[1] as string[]) ?? []);
      return sessions.filter((r) => ids.has(r.server_id) && names.has(r.name)) as T[];
    }
    if (s.includes('FROM sessions WHERE server_id = ANY($1::text[])')) {
      sessionQueryLog.push(s);
      const ids = new Set((params[0] as string[]) ?? []);
      return sessions.filter((r) => ids.has(r.server_id) && !r.name.startsWith('deck_sub_')) as T[];
    }
    if (s.includes('FROM sub_sessions WHERE server_id = $1 AND id = $2')) {
      return subSessions.filter((r) => r.server_id === params[0] && r.id === params[1]) as T[];
    }
    if (s.includes('FROM sub_sessions WHERE server_id = $1 AND closed_at IS NULL')) {
      return subSessions.filter((r) => r.server_id === params[0] && r.closed_at === null) as T[];
    }
    if (s.includes('FROM sub_sessions WHERE server_id = $1 AND id = ANY($2::text[])')) {
      const ids = new Set((params[1] as string[]) ?? []);
      return subSessions.filter((r) => r.server_id === params[0] && ids.has(r.id)) as T[];
    }
    if (s.includes('FROM server_shares') || s.includes('FROM shared_sessions') || s.includes('FROM session_shares')) {
      return [] as T[];
    }
    if (s.includes('FROM users WHERE id = $1')) {
      return [{ id: params[0], role: 'owner' }] as T[];
    }
    if (s.includes('FROM quick_collab_agents') && s.includes('target_server_id = $4')) {
      return aStore.filter((r) =>
        r.user_id === params[0]
        && r.host_server_id === params[1]
        && r.host_session_key === params[2]
        && r.target_server_id === params[3]
        && r.target_session_key === params[4],
      ) as T[];
    }
    if (s.includes('FROM quick_collab_agents') && s.includes('COUNT(*)')) {
      const cnt = aStore.filter((r) =>
        r.user_id === params[0] && r.host_server_id === params[1] && r.host_session_key === params[2],
      ).length;
      return [{ cnt, count: cnt }] as T[];
    }
    if (s.includes('FROM quick_collab_agents') && (s.includes('ORDER BY sort_order ASC') || s.includes('SELECT target_server_id, target_session_key'))) {
      return aStore.filter((r) =>
        r.user_id === params[0] && r.host_server_id === params[1] && r.host_session_key === params[2],
      ) as T[];
    }
    if (s.startsWith('INSERT INTO quick_collab_agents')) {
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
    if (s.startsWith('SELECT * FROM quick_collab_add_approvals WHERE user_id = $1 AND host_server_id = $2 AND host_session_key = $3 AND target_server_id = $4')) {
      return apStore
        .filter((r) =>
          r.user_id === params[0]
          && r.host_server_id === params[1]
          && r.host_session_key === params[2]
          && r.target_server_id === params[3]
          && r.target_session_key === params[4]
          && r.status === params[5]
          && r.expires_at > Number(params[6]),
        )
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, 1) as T[];
    }
    if (s.startsWith('SELECT * FROM quick_collab_add_approvals WHERE user_id = $1 AND host_server_id = $2 AND host_session_key = $3 ORDER BY')) {
      return apStore
        .filter((r) =>
          r.user_id === params[0]
          && r.host_server_id === params[1]
          && r.host_session_key === params[2],
        )
        .sort((a, b) => b.created_at - a.created_at) as T[];
    }
    if (s.startsWith('SELECT * FROM quick_collab_add_approvals WHERE id = $1')) {
      if (s.includes('FOR UPDATE')) {
        onApprovalRowLocked?.();
      }
      return apStore.filter((r) => r.id === params[0] && (params.length < 2 || r.host_server_id === params[1])) as T[];
    }
    if (s.startsWith('INSERT INTO quick_collab_add_approvals')) {
      const row: ApprovalRow = {
        id: String(params[0]),
        user_id: String(params[1]),
        host_server_id: String(params[2]),
        host_server_name: params[3] == null ? null : String(params[3]),
        host_session_key: String(params[4]),
        host_label: params[5] == null ? null : String(params[5]),
        target_server_id: String(params[6]),
        target_server_name: params[7] == null ? null : String(params[7]),
        target_session_key: String(params[8]),
        target_kind: params[9] === 'sub' ? 'sub' : 'main',
        target_project_name: params[10] == null ? null : String(params[10]),
        target_label: params[11] == null ? null : String(params[11]),
        custom_alias: params[12] == null ? null : String(params[12]),
        reason: params[13] == null ? null : String(params[13]),
        status: String(params[14]),
        version: 1,
        created_at: Number(params[15]),
        updated_at: Number(params[15]),
        expires_at: Number(params[16]),
        decided_at: null,
        decided_by: null,
      };
      apStore.push(row);
      return [row] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_add_approvals SET custom_alias = COALESCE')) {
      const row = apStore.find((r) => r.id === params[3] && r.status === params[4] && r.expires_at > Number(params[5]));
      if (!row) return [] as T[];
      if (params[0] != null) row.custom_alias = String(params[0]);
      if (params[1] != null) row.reason = String(params[1]);
      row.updated_at = Number(params[2]);
      row.version += 1;
      return [{ ...row }] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_add_approvals SET status = $1, decided_at = $2')) {
      const row = apStore.find((r) => r.id === params[3]);
      if (!row) return [] as T[];
      row.status = String(params[0]);
      row.decided_at = Number(params[1]);
      row.decided_by = String(params[2]);
      row.updated_at = Number(params[1]);
      row.version += 1;
      return [{ ...row }] as T[];
    }
    if (s.startsWith('UPDATE quick_collab_add_approvals SET status = $1, updated_at = $2')) {
      const row = apStore.find((r) => r.id === params[2]);
      if (!row) return [] as T[];
      row.status = String(params[0]);
      row.updated_at = Number(params[1]);
      row.version += 1;
      return [{ ...row }] as T[];
    }
    if (s.startsWith('INSERT INTO quick_collab_messages')) {
      if (failNextWakeupInsert) {
        const err = failNextWakeupInsert;
        failNextWakeupInsert = null;
        throw err;
      }
      const batchId = params[2] == null ? null : String(params[2]);
      if (batchId && wStore.has(batchId)) return [] as T[];
      if (batchId) wStore.add(batchId);
      const row = { id: String(params[0]), batch_id: batchId, body: String(params[12]) };
      mStore.push(row);
      return [{ id: row.id }] as T[];
    }
    return [] as T[];
  };

  const db = {
    query: (sql: string, params: unknown[] = []) => runQuery(sql, params),
    queryOne: async <T>(sql: string, params: unknown[] = []): Promise<T | null> => (await runQuery<T>(sql, params))[0] ?? null,
    execute: async (sql: string, params: unknown[] = []): Promise<void> => { await runQuery(sql, params); },
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => {
      const prev = txChain;
      let release!: () => void;
      txChain = new Promise<void>((res) => { release = res; });
      await prev;
      const staged = {
        agents: agents.map((r) => ({ ...r })),
        approvals: approvals.map((r) => ({ ...r })),
        messages: messages.map((r) => ({ ...r })),
        wakeupBatches: new Set(wakeupBatches),
      };
      const tx = {
        query: (sql: string, params: unknown[] = []) => runQuery(sql, params, staged),
        queryOne: async <R>(sql: string, params: unknown[] = []): Promise<R | null> => (await runQuery<R>(sql, params, staged))[0] ?? null,
        execute: async (sql: string, params: unknown[] = []): Promise<void> => { await runQuery(sql, params, staged); },
      } as unknown as Database;
      try {
        await Promise.resolve();
        const out = await fn(tx);
        onBeforeTxCommit?.(staged);
        agents.splice(0, agents.length, ...staged.agents);
        approvals.splice(0, approvals.length, ...staged.approvals);
        messages.splice(0, messages.length, ...staged.messages);
        wakeupBatches.clear();
        for (const b of staged.wakeupBatches) wakeupBatches.add(b);
        return out;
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
    agents,
    approvals,
    messages,
    sessionQueryLog,
    setFailNextWakeupInsert: (err: Error | null) => { failNextWakeupInsert = err; },
    setOnBeforeTxCommit: (fn: typeof onBeforeTxCommit) => { onBeforeTxCommit = fn; },
    setOnApprovalRowLocked: (fn: typeof onApprovalRowLocked) => { onApprovalRowLocked = fn; },
    setOnLockAcquire: (fn: typeof onLockAcquire) => { onLockAcquire = fn; },
  };
}

describe('quick-collab 3-tier gate & human-only external-session approvals', () => {
  const jwtKey = 'test-approval-jwt-key-0123456789abcdef';
  let nowMs = 1_750_000_000_000;
  let fake: ReturnType<typeof createFakeApprovalDb>;
  let app: ReturnType<typeof buildApp>;
  let browserFrames: Array<Record<string, unknown>>;
  let daemonFrames: Array<Record<string, unknown>>;
  let pushedPayloads: PushPayload[];

  const daemonHeaders = (serverId = 'srv-1', token = 'tok-1') => ({
    'Content-Type': 'application/json',
    [SERVER_ID_HEADER]: serverId,
    Authorization: `Bearer ${token}`,
  });
  const webHeaders = (userId = 'u-1') => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${signJwt({ sub: userId, role: 'owner', type: 'web' }, jwtKey, 3600)}`,
  });

  beforeEach(() => {
    nowMs = 1_750_000_000_000;
    fake = createFakeApprovalDb(nowMs);
    browserFrames = [];
    daemonFrames = [];
    pushedPayloads = [];
    __setQuickCollabRuntimeDepsForTests({
      now: () => nowMs,
      getBridge: () => ({
        isDaemonConnected: () => false,
        tryBroadcastToBrowsers: (frame: Record<string, unknown>) => { browserFrames.push(frame); },
        trySendQuickCollabFrame: (frame: Record<string, unknown>) => { daemonFrames.push(frame); return true; },
      }) as never,
      publishNotify: async () => true,
    });
    __setQuickCollabApprovalPushSenderForTests(async (payload) => {
      pushedPayloads.push(payload);
    });
    app = buildApp({
      NODE_ENV: 'test',
      JWT_SIGNING_KEY: jwtKey,
      BOT_ENCRYPTION_KEY: 'test-bot-key-0123456789abcdef012',
      DB: fake.db,
    } as unknown as Env);
  });

  afterEach(() => {
    __setQuickCollabRuntimeDepsForTests(null);
    __setQuickCollabApprovalPushSenderForTests(null);
  });

  it('allows Tier-1 own sub and Tier-2 same-project main directly, fails closed on missing host metadata', async () => {
    // Tier 1: own sub-session allowed directly (200).
    const ownSub = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/add`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_cd_brain', targetServerId: 'srv-1', targetSessionKey: 'deck_sub_own1' }),
    });
    expect(ownSub.status).toBe(200);
    expect(((await ownSub.json()) as { count: number }).count).toBe(1);

    // Tier 2: same-project main session on peer server allowed directly (200).
    const sameProjMain = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/add`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_cd_brain', targetServerId: 'srv-2', targetSessionKey: 'deck_cd_brain' }),
    });
    expect(sameProjMain.status).toBe(200);
    expect(((await sameProjMain.json()) as { count: number }).count).toBe(2);

    // Fail-closed: host with empty project_name & project_dir yields false.
    expect(await isSameProjectMainSession(fake.db, 'srv-1', 'deck_empty_brain', 'srv-2', 'deck_cd_brain')).toBe(false);
    expect(await isSameProjectMainSession(fake.db, 'srv-1', 'deck_missing', 'srv-2', 'deck_cd_brain')).toBe(false);
  });

  it('blocks Tier-3 external sessions (even with allowExternal=true/force=true), creates deduped approval + push, and never leaks unauthorized sessions', async () => {
    // Unauthorized third-party session returns 403/404 and creates ZERO approval rows.
    const unauthRes = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/add`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_cd_brain', targetServerId: 'srv-other', targetSessionKey: 'deck_priv_brain' }),
    });
    expect([403, 404]).toContain(unauthRes.status);
    expect(fake.approvals).toHaveLength(0);

    // Cross-project main session, foreign sub on same server, AND peer sub under SAME-PROJECT main all require Tier-3 approval (202),
    // even if a rogue client passes `allowExternal: true` or `force: true`.
    for (const target of [
      { targetServerId: 'srv-1', targetSessionKey: 'deck_ops_brain', reason: 'Need ops metrics' },
      { targetServerId: 'srv-1', targetSessionKey: 'deck_sub_opschild', reason: 'Need ops sub' },
      { targetServerId: 'srv-2', targetSessionKey: 'deck_sub_peersub', reason: 'Need peer sub' },
    ]) {
      const res = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/add`, {
        method: 'POST',
        headers: daemonHeaders(),
        body: JSON.stringify({
          hostSessionKey: 'deck_cd_brain',
          ...target,
          allowExternal: true,
          force: true,
        }),
      });
      expect(res.status).toBe(202);
      const json = (await res.json()) as { pendingApproval: boolean; approval: QuickCollabAddApprovalRecord };
      expect(json.pendingApproval).toBe(true);
      expect(json.approval.status).toBe(QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING);
    }
    expect(fake.agents).toHaveLength(0);
    expect(fake.approvals).toHaveLength(3);
    expect(pushedPayloads).toHaveLength(3);
    expect(pushedPayloads[0]).toMatchObject({ userId: 'u-1', type: 'waiting_input', title: '外部会话拉群审批' });
    expect(browserFrames.some((f) => f.type === QUICK_COLLAB_ADD_APPROVAL_WS_MSG)).toBe(true);
    expect(daemonFrames.some((f) => f.type === QUICK_COLLAB_ADD_APPROVAL_WS_MSG)).toBe(true);

    // Repeat request for same pending target reuses existing approval row and bumps version.
    const dupRes = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/add`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({
        hostSessionKey: 'deck_cd_brain',
        targetServerId: 'srv-1',
        targetSessionKey: 'deck_ops_brain',
        reason: 'Updated reason',
      }),
    });
    expect(dupRes.status).toBe(202);
    const dupJson = (await dupRes.json()) as { reused: boolean; approval: QuickCollabAddApprovalRecord };
    expect(dupJson.reused).toBe(true);
    expect(dupJson.approval.version).toBe(2);
    expect(fake.approvals).toHaveLength(3);
  });

  it('rejects daemon tokens on /approvals endpoints (403 HUMAN_AUTH_REQUIRED) and handles human approve/reject/concurrency/expiry', async () => {
    const reqRes = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/add`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({
        hostSessionKey: 'deck_cd_brain',
        targetServerId: 'srv-1',
        targetSessionKey: 'deck_ops_brain',
        customAlias: 'ops-consult',
        reason: 'Consult on deploy',
      }),
    });
    const approval = ((await reqRes.json()) as { approval: QuickCollabAddApprovalRecord }).approval;

    // Daemon token attempts to GET / approve / reject -> ALL strictly 403 (blocked by entry daemon-token guard or route HUMAN_AUTH_REQUIRED).
    for (const [method, path] of [
      ['GET', `${QUICK_COLLAB_ADD_APPROVAL_API_PATH}?hostServerId=srv-1&hostSessionKey=deck_cd_brain`],
      ['POST', `${QUICK_COLLAB_ADD_APPROVAL_API_PATH}/${approval.id}/approve`],
      ['POST', `${QUICK_COLLAB_ADD_APPROVAL_API_PATH}/${approval.id}/reject`],
    ] as const) {
      const forged = await app.request(path, { method, headers: daemonHeaders() });
      expect(forged.status).toBe(403);
      expect([QUICK_COLLAB_ADD_APPROVAL_ERRORS.HUMAN_AUTH_REQUIRED, 'forbidden']).toContain(
        ((await forged.json()) as { error: string }).error,
      );
      // Even a web JWT carrying a daemon X-Server-Id header is rejected inside the route handler itself.
      const mixed = await app.request(path, {
        method,
        headers: { ...webHeaders('u-1'), [SERVER_ID_HEADER]: 'srv-1' },
      });
      expect(mixed.status).toBe(403);
      expect([QUICK_COLLAB_ADD_APPROVAL_ERRORS.HUMAN_AUTH_REQUIRED, 'forbidden']).toContain(
        ((await mixed.json()) as { error: string }).error,
      );
    }

    // Wrong human user forbidden (403).
    const wrongUser = await app.request(`${QUICK_COLLAB_ADD_APPROVAL_API_PATH}/${approval.id}/approve`, {
      method: 'POST',
      headers: webHeaders('u-2'),
    });
    expect(wrongUser.status).toBe(403);

    // Concurrent double-approve: exactly one succeeds (200) and adds agent + 1 wakeup; other gets 409.
    const [r1, r2] = await Promise.all([
      app.request(`${QUICK_COLLAB_ADD_APPROVAL_API_PATH}/${approval.id}/approve`, { method: 'POST', headers: webHeaders('u-1') }),
      app.request(`${QUICK_COLLAB_ADD_APPROVAL_API_PATH}/${approval.id}/approve`, { method: 'POST', headers: webHeaders('u-1') }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    expect(fake.agents).toHaveLength(1);
    expect(fake.agents[0]?.target_session_key).toBe('deck_ops_brain');
    expect(fake.messages.filter((m) => m.batch_id === quickCollabAddApprovalWakeupBatchId(approval.id))).toHaveLength(1);

    // Reject flow.
    const req2 = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/add`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_cd_brain', targetServerId: 'srv-1', targetSessionKey: 'deck_sub_opschild' }),
    });
    const approval2 = ((await req2.json()) as { approval: QuickCollabAddApprovalRecord }).approval;
    const rejRes = await app.request(`${QUICK_COLLAB_ADD_APPROVAL_API_PATH}/${approval2.id}/reject`, {
      method: 'POST',
      headers: webHeaders('u-1'),
    });
    expect(rejRes.status).toBe(200);
    expect(((await rejRes.json()) as { approval: QuickCollabAddApprovalRecord }).approval.status).toBe('rejected');
    expect(fake.agents).toHaveLength(1);

    // Expired flow (410).
    const req3 = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/add`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_cd_brain', targetServerId: 'srv-2', targetSessionKey: 'deck_sub_peersub' }),
    });
    const approval3 = ((await req3.json()) as { approval: QuickCollabAddApprovalRecord }).approval;
    nowMs += QUICK_COLLAB_ADD_APPROVAL_LIMITS.TTL_MS + 1;
    const expRes = await app.request(`${QUICK_COLLAB_ADD_APPROVAL_API_PATH}/${approval3.id}/approve`, {
      method: 'POST',
      headers: webHeaders('u-1'),
    });
    expect(expRes.status).toBe(410);
    expect(((await expRes.json()) as { error: string }).error).toBe(QUICK_COLLAB_ADD_APPROVAL_ERRORS.EXPIRED);

    // GET lists all approvals for human Web UI.
    const listRes = await app.request(
      `${QUICK_COLLAB_ADD_APPROVAL_API_PATH}?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: webHeaders('u-1') },
    );
    expect(listRes.status).toBe(200);
    expect(((await listRes.json()) as { approvals: QuickCollabAddApprovalRecord[] }).approvals).toHaveLength(3);
  });

  it('filters /mcp/list candidates to own subs + same-project mains unless includeExternal=true, while Web GET /candidates is unrestricted', async () => {
    const defaultList = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/list`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_cd_brain', includeCandidates: true }),
    });
    expect(defaultList.status).toBe(200);
    const defaultJson = (await defaultList.json()) as {
      candidates: {
        currentSubs: Array<{ sessionKey: string }>;
        sameServer: Array<{ sessionKey: string }>;
        remoteServers: Array<{ serverId: string; sessions: Array<{ sessionKey: string }> }>;
      };
    };
    expect(defaultJson.candidates.currentSubs.map((s) => s.sessionKey)).toEqual(['deck_sub_own1', 'deck_sub_own2']);
    expect(defaultJson.candidates.sameServer).toEqual([]);
    expect(defaultJson.candidates.remoteServers.map((r) => ({
      serverId: r.serverId,
      sessions: r.sessions.map((s) => s.sessionKey),
    }))).toEqual([{ serverId: 'srv-2', sessions: ['deck_cd_brain'] }]);

    const extList = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/list`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_cd_brain', includeCandidates: true, includeExternal: true }),
    });
    expect(extList.status).toBe(200);
    const extJson = (await extList.json()) as typeof defaultJson;
    expect(extJson.candidates.sameServer.map((s) => s.sessionKey)).toContain('deck_ops_brain');
    expect(extJson.candidates.remoteServers[0]?.sessions.map((s) => s.sessionKey)).toContain('deck_sub_peersub');

    // Web GET /candidates remains unrestricted.
    const webCand = await app.request(
      `${QUICK_COLLAB_API_PATH}/candidates?hostServerId=srv-1&hostSessionKey=deck_cd_brain`,
      { headers: webHeaders('u-1') },
    );
    expect(webCand.status).toBe(200);
    const webJson = (await webCand.json()) as typeof defaultJson.candidates;
    expect(webJson.sameServer.map((s) => s.sessionKey)).toContain('deck_ops_brain');
  });

  it('enforces interactive-only auth on /approvals (rejects API key, blank X-Server-Id, daemon, unauthenticated with zero mutation)', async () => {
    const reqRes = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/add`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_cd_brain', targetServerId: 'srv-1', targetSessionKey: 'deck_ops_brain' }),
    });
    const approval = ((await reqRes.json()) as { approval: QuickCollabAddApprovalRecord }).approval;
    const endpoints = [
      ['GET', `${QUICK_COLLAB_ADD_APPROVAL_API_PATH}?hostServerId=srv-1&hostSessionKey=deck_cd_brain`],
      ['POST', `${QUICK_COLLAB_ADD_APPROVAL_API_PATH}/${approval.id}/approve`],
      ['POST', `${QUICK_COLLAB_ADD_APPROVAL_API_PATH}/${approval.id}/reject`],
    ] as const;

    const apiKeyHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer deck_api-key-u1' };
    const blankServerHeader = { ...webHeaders('u-1'), [SERVER_ID_HEADER]: '   ' };

    for (const [method, path] of endpoints) {
      // Unauthenticated -> 401
      expect((await app.request(path, { method })).status).toBe(401);
      // Non-interactive API key -> 403 HUMAN_AUTH_REQUIRED
      const apiRes = await app.request(path, { method, headers: apiKeyHeaders });
      expect(apiRes.status).toBe(403);
      expect(((await apiRes.json()) as { error: string }).error).toBe(QUICK_COLLAB_ADD_APPROVAL_ERRORS.HUMAN_AUTH_REQUIRED);
      // Blank/whitespace X-Server-Id -> 403 HUMAN_AUTH_REQUIRED
      const blankRes = await app.request(path, { method, headers: blankServerHeader });
      expect(blankRes.status).toBe(403);
      expect(((await blankRes.json()) as { error: string }).error).toBe(QUICK_COLLAB_ADD_APPROVAL_ERRORS.HUMAN_AUTH_REQUIRED);
    }

    // Zero mutation from rejected calls.
    expect(fake.approvals[0]?.status).toBe(QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING);
    expect(fake.agents).toHaveLength(0);
    // Interactive human session succeeds.
    expect((await app.request(endpoints[0][1], { method: 'GET', headers: webHeaders('u-1') })).status).toBe(200);
  });

  it('serializes concurrent first-time /mcp/add requests per 5-tuple and never rewrites decided approvals', async () => {
    // Concurrent identical requests -> exactly 1 pending row (one reused=false, one reused=true).
    const [r1, r2] = await Promise.all([
      app.request(`${QUICK_COLLAB_API_PATH}/mcp/add`, {
        method: 'POST',
        headers: daemonHeaders(),
        body: JSON.stringify({ hostSessionKey: 'deck_cd_brain', targetServerId: 'srv-1', targetSessionKey: 'deck_ops_brain', reason: 'First' }),
      }),
      app.request(`${QUICK_COLLAB_API_PATH}/mcp/add`, {
        method: 'POST',
        headers: daemonHeaders(),
        body: JSON.stringify({ hostSessionKey: 'deck_cd_brain', targetServerId: 'srv-1', targetSessionKey: 'deck_ops_brain', reason: 'Second' }),
      }),
    ]);
    expect(r1.status).toBe(202);
    expect(r2.status).toBe(202);
    const j1 = (await r1.json()) as { reused: boolean; approval: QuickCollabAddApprovalRecord };
    const j2 = (await r2.json()) as { reused: boolean; approval: QuickCollabAddApprovalRecord };
    expect([j1.reused, j2.reused].sort()).toEqual([false, true]);
    expect(j1.approval.id).toBe(j2.approval.id);
    expect(fake.approvals).toHaveLength(1);

    // Different host window creates a separate independent approval card.
    const diffHost = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/add`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_empty_brain', targetServerId: 'srv-1', targetSessionKey: 'deck_ops_brain' }),
    });
    expect(diffHost.status).toBe(202);
    expect(fake.approvals).toHaveLength(2);

    // Approve first card, then confirm another /mcp/add NEVER mutates the approved terminal row.
    const approvedId = j1.approval.id;
    const approveRes = await app.request(`${QUICK_COLLAB_ADD_APPROVAL_API_PATH}/${approvedId}/approve`, {
      method: 'POST',
      headers: webHeaders('u-1'),
    });
    expect(approveRes.status).toBe(200);
    const afterApprove = { ...fake.approvals.find((a) => a.id === approvedId)! };

    const postDecision = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/add`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_cd_brain', targetServerId: 'srv-1', targetSessionKey: 'deck_ops_brain', reason: 'Should not touch terminal' }),
    });
    expect(postDecision.status).toBe(202);
    const postDecisionJson = (await postDecision.json()) as { reused: boolean; approval: QuickCollabAddApprovalRecord };
    expect(postDecisionJson.reused).toBe(false);
    expect(postDecisionJson.approval.id).not.toBe(approvedId);
    expect(fake.approvals.find((a) => a.id === approvedId)).toEqual(afterApprove);
  });

  it('defers AGENTS_UPDATED until after approve tx commit, emits zero events on rollback, and re-checks expiry after row lock', async () => {
    const reqRes = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/add`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_cd_brain', targetServerId: 'srv-1', targetSessionKey: 'deck_ops_brain' }),
    });
    const approval = ((await reqRes.json()) as { approval: QuickCollabAddApprovalRecord }).approval;
    browserFrames = [];
    daemonFrames = [];

    // 1. Wakeup insert fails inside approve tx -> rollback leaves ZERO agents, approval still pending, ZERO broadcasts!
    fake.setFailNextWakeupInsert(new Error('db write failure'));
    const failRes = await app.request(`${QUICK_COLLAB_ADD_APPROVAL_API_PATH}/${approval.id}/approve`, {
      method: 'POST',
      headers: webHeaders('u-1'),
    });
    expect(failRes.status).toBe(500);
    expect(fake.agents).toHaveLength(0);
    expect(fake.approvals[0]?.status).toBe(QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING);
    expect(browserFrames).toHaveLength(0);
    expect(daemonFrames).toHaveLength(0);

    // 2. Success path emits AGENTS_UPDATED and ADD_APPROVAL_UPDATED strictly AFTER commit, once each.
    const events: string[] = [];
    fake.setOnBeforeTxCommit(() => {
      events.push(`before_commit:browser=${browserFrames.length}:daemon=${daemonFrames.length}`);
    });
    const okRes = await app.request(`${QUICK_COLLAB_ADD_APPROVAL_API_PATH}/${approval.id}/approve`, {
      method: 'POST',
      headers: webHeaders('u-1'),
    });
    expect(okRes.status).toBe(200);
    expect(events).toEqual(['before_commit:browser=0:daemon=0']);
    expect(browserFrames.filter((f) => f.type === 'quick_collab.agents_updated')).toHaveLength(1);
    expect(browserFrames.filter((f) => f.type === QUICK_COLLAB_ADD_APPROVAL_WS_MSG)).toHaveLength(1);
    fake.setOnBeforeTxCommit(null);

    // 3. Clock advances past expires_at while waiting for FOR UPDATE row lock -> both approve & reject return 410.
    const reqExp = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/add`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_cd_brain', targetServerId: 'srv-1', targetSessionKey: 'deck_sub_opschild' }),
    });
    const expApp = ((await reqExp.json()) as { approval: QuickCollabAddApprovalRecord }).approval;
    fake.setOnApprovalRowLocked(() => { nowMs += QUICK_COLLAB_ADD_APPROVAL_LIMITS.TTL_MS + 5; });
    const lateApprove = await app.request(`${QUICK_COLLAB_ADD_APPROVAL_API_PATH}/${expApp.id}/approve`, {
      method: 'POST',
      headers: webHeaders('u-1'),
    });
    expect(lateApprove.status).toBe(410);
    expect(fake.approvals.find((a) => a.id === expApp.id)?.status).toBe(QUICK_COLLAB_ADD_APPROVAL_STATUS.EXPIRED);
    fake.setOnApprovalRowLocked(null);

    const reqExp2 = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/add`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_cd_brain', targetServerId: 'srv-2', targetSessionKey: 'deck_sub_peersub' }),
    });
    const expApp2 = ((await reqExp2.json()) as { approval: QuickCollabAddApprovalRecord }).approval;
    fake.setOnApprovalRowLocked(() => { nowMs += QUICK_COLLAB_ADD_APPROVAL_LIMITS.TTL_MS + 5; });
    const lateReject = await app.request(`${QUICK_COLLAB_ADD_APPROVAL_API_PATH}/${expApp2.id}/reject`, {
      method: 'POST',
      headers: webHeaders('u-1'),
    });
    expect(lateReject.status).toBe(410);
    fake.setOnApprovalRowLocked(null);
  });

  it('hides sibling sub-sessions from sub-session callers in /mcp/list and batches main-session project lookups (no N+1)', async () => {
    // Sibling sub own1 calling /mcp/list must NOT see sibling own2 in default currentSubs.
    const subList = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/list`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_sub_own1', includeCandidates: true }),
    });
    expect(subList.status).toBe(200);
    const subListJson = (await subList.json()) as { candidates: { currentSubs: Array<{ sessionKey: string }> } };
    expect(subListJson.candidates.currentSubs.map((s) => s.sessionKey)).not.toContain('deck_sub_own2');

    // Sibling sub own1 trying to /mcp/add sibling own2 hits Tier-3 approval (202), NOT direct 200.
    const siblingAdd = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/add`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_sub_own1', targetServerId: 'srv-1', targetSessionKey: 'deck_sub_own2' }),
    });
    expect(siblingAdd.status).toBe(202);

    // With includeExternal=true, sibling own2 IS visible so own1 can request approval.
    const subExt = await app.request(`${QUICK_COLLAB_API_PATH}/mcp/list`, {
      method: 'POST',
      headers: daemonHeaders(),
      body: JSON.stringify({ hostSessionKey: 'deck_sub_own1', includeCandidates: true, includeExternal: true }),
    });
    expect(subExt.status).toBe(200);
    const subExtJson = (await subExt.json()) as { candidates: { currentSubs: Array<{ sessionKey: string }> } };
    expect(subExtJson.candidates.currentSubs.map((s) => s.sessionKey)).toContain('deck_sub_own2');

    // Batched lookup check: 20 main candidates across 2 servers -> at most 1 batched SELECT for targets (no N+1).
    for (let i = 0; i < 20; i += 1) {
      fake.sessions.push({
        id: `s-bulk-${i}`,
        server_id: i % 2 === 0 ? 'srv-1' : 'srv-2',
        name: `deck_bulk_${i}_brain`,
        project_name: i < 5 ? 'imcodes' : `proj_${i}`,
        project_dir: i < 5 ? '/home/k/codedeck/codedeck' : `/opt/proj_${i}`,
        label: `Bulk ${i}`,
        role: 'brain',
        agent_type: 'claude-code-sdk',
        state: 'idle',
        created_at: 100 + i,
      });
    }
    fake.sessionQueryLog.length = 0;
    const bulkRes = await filterDefaultMcpCandidates(fake.db, {
      hostServerId: 'srv-1',
      hostSessionKey: 'deck_cd_brain',
      candidates: {
        currentSubs: [],
        sameServer: Array.from({ length: 10 }, (_, k) => ({
          serverId: 'srv-1', serverName: 'local-box', online: true,
          sessionKey: `deck_bulk_${k * 2}_brain`, sessionId: `s-bulk-${k * 2}`,
          kind: 'main', sessionLabel: null, projectName: 'p', subLabel: null,
          parentSession: null, state: 'idle', agentType: 'claude-code-sdk',
          defaultName: `b${k}`, alreadyAdded: false,
        })),
        remoteServers: [{
          serverId: 'srv-2', serverName: 'peer-box', online: true,
          sessions: Array.from({ length: 10 }, (_, k) => ({
            serverId: 'srv-2', serverName: 'peer-box', online: true,
            sessionKey: `deck_bulk_${k * 2 + 1}_brain`, sessionId: `s-bulk-${k * 2 + 1}`,
            kind: 'main', sessionLabel: null, projectName: 'p', subLabel: null,
            parentSession: null, state: 'idle', agentType: 'claude-code-sdk',
            defaultName: `r${k}`, alreadyAdded: false,
          })),
        }],
      },
    });
    expect(fake.sessionQueryLog).toHaveLength(1);
    expect(bulkRes.sameServer.map((s) => s.sessionKey)).toEqual(['deck_bulk_0_brain', 'deck_bulk_2_brain', 'deck_bulk_4_brain']);
    expect(bulkRes.remoteServers[0]?.sessions.map((s) => s.sessionKey)).toEqual(['deck_bulk_1_brain', 'deck_bulk_3_brain']);
  });

  it('ships valid no-transaction concurrent migration 179_quick_collab_add_approvals.sql', () => {
    const sql = readFileSync(resolve(import.meta.dirname, '../src/db/migrations/179_quick_collab_add_approvals.sql'), 'utf8');
    expect(sql).toContain('-- imcodes:no-transaction');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS quick_collab_add_approvals');
    expect(sql).toContain('NOT i.indisvalid');
    expect(sql).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_quick_collab_add_approvals_host_created');
    expect(sql).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_quick_collab_add_approvals_pending_expiry');
  });
});
