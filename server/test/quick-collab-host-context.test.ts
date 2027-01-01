import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../src/db/client.js';
import {
  QUICK_COLLAB_MESSAGE_STATUS,
  QUICK_COLLAB_TARGET_KINDS,
  QUICK_COLLAB_THREAD_STATUS,
  QUICK_COLLAB_WS_MSG,
  type QuickCollabDeliverFrame,
} from '../../shared/quick-collab-agents.js';
import {
  __clearQuickCollabFanInTimersForTests,
  __setQuickCollabRuntimeDepsForTests,
  executeQuickCollabSendBatch,
} from '../src/routes/quick-collab.js';
import { activeUserAnswer } from './helpers/user-status.js';

const NOW = 1_760_000_000_000;
const USER_ID = 'usr_owner';
const HOST_SERVER_ID = 'srv_host';
const TARGET_A_SERVER = 'srv_target_a';
const TARGET_B_SERVER = 'srv_target_b';

function makeFakeDb(options?: {
  missingHostContextColOnFirstInsert?: boolean;
  hostSessionKey?: string;
  targetRows?: Array<{
    id: string;
    server_id: string;
    name: string;
    project_name: string;
    label: string;
    role: string;
    agent_type: string;
    state: string;
    created_at: number;
  }>;
  extraMessages?: Array<Record<string, unknown>>;
}) {
  const hostSessionKey = options?.hostSessionKey ?? 'deck_host_brain';
  const servers = [
    { id: HOST_SERVER_ID, node_id: 'node_host', user_id: USER_ID, name: 'HostSrv', node_role: 'daemon', token_hash: '', revoked_at: null, status: 'online', owner_status: 'active', last_heartbeat_at: NOW },
    { id: TARGET_A_SERVER, node_id: 'node_a', user_id: USER_ID, name: 'TargetA', node_role: 'daemon', token_hash: '', revoked_at: null, status: 'online', owner_status: 'active', last_heartbeat_at: NOW },
    { id: TARGET_B_SERVER, node_id: 'node_b', user_id: USER_ID, name: 'TargetB', node_role: 'daemon', token_hash: '', revoked_at: null, status: 'online', owner_status: 'active', last_heartbeat_at: NOW },
  ];
  const sessions = [
    ...(hostSessionKey.startsWith('deck_sub_')
      ? [{ id: 'ses_parent', server_id: HOST_SERVER_ID, name: 'deck_host_brain', project_name: 'host', label: 'Host', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: NOW }]
      : [{ id: 'ses_host', server_id: HOST_SERVER_ID, name: hostSessionKey, project_name: 'host', label: 'Host', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: NOW }]),
    ...(options?.targetRows ?? [
      { id: 'ses_a', server_id: TARGET_A_SERVER, name: 'deck_a_brain', project_name: 'a', label: 'A', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: NOW },
      { id: 'ses_b', server_id: TARGET_B_SERVER, name: 'deck_b_brain', project_name: 'b', label: 'B', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle', created_at: NOW },
    ]),
  ];
  const subSessions = hostSessionKey.startsWith('deck_sub_')
    ? [{
        id: hostSessionKey.slice('deck_sub_'.length),
        server_id: HOST_SERVER_ID,
        type: 'claude-code-sdk',
        label: 'SubHost',
        parent_session: 'deck_host_brain',
        closed_at: null,
        execution_clone_metadata: null,
        created_at: NOW,
      }]
    : [];
  const threads: Array<Record<string, unknown>> = [];
  const messages: Array<Record<string, unknown>> = [...(options?.extraMessages ?? [])];
  let threwMissingCol = false;

  const queryOne = async (sql: string, params: unknown[] = []): Promise<unknown> => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.includes('FROM users') || (s.includes('owner_status') && s.includes('servers'))) {
      return activeUserAnswer(s, params);
    }
    if (s.includes('FROM servers WHERE id =')) {
      return servers.find((srv) => srv.id === params[0]) ?? null;
    }
    if (s.includes('FROM sessions WHERE server_id =')) {
      return sessions.find((ses) => ses.server_id === params[0] && ses.name === params[1]) ?? null;
    }
    if (s.includes('FROM sub_sessions WHERE')) {
      return subSessions.find((sub) => sub.id === params[0] || (sub.server_id === params[0] && sub.id === params[1])) ?? null;
    }
    if (s.includes('FROM quick_collab_threads WHERE')) {
      if (s.includes('thread_id =')) return threads.find((t) => t.thread_id === params[0]) ?? null;
      return threads.find((t) =>
        t.user_id === params[0]
        && t.host_server_id === params[1]
        && t.host_session_key === params[2]
        && t.status === QUICK_COLLAB_THREAD_STATUS.ACTIVE,
      ) ?? null;
    }
    if (s.startsWith('INSERT INTO quick_collab_threads')) {
      const row = {
        thread_id: params[0],
        user_id: params[1],
        host_server_id: params[2],
        host_session_key: params[3],
        status: QUICK_COLLAB_THREAD_STATUS.ACTIVE,
        closed_by: null,
        closed_reason: null,
        created_at: params[4],
        closed_at: null,
      };
      threads.push(row);
      return row;
    }
    if (s.startsWith('INSERT INTO quick_collab_messages')) {
      const hasHostCol = s.includes('host_context_json');
      if (hasHostCol && options?.missingHostContextColOnFirstInsert && !threwMissingCol) {
        threwMissingCol = true;
        const err = new Error('column "host_context_json" does not exist') as Error & { code: string };
        err.code = '42703';
        throw err;
      }
      const row: Record<string, unknown> = {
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
        ...(hasHostCol ? { host_context_json: params[22] } : {}),
        reply_text: null,
        mirrored_at: null,
      };
      messages.push(row);
      return row;
    }
    if (s.includes('FROM quick_collab_messages WHERE id =')) {
      return messages.find((m) => m.id === params[0] && m.target_server_id === params[1] && m.status === params[2]) ?? null;
    }
    return null;
  };

  const query = async (sql: string, params: unknown[] = []): Promise<unknown[]> => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.includes('FROM quick_collab_messages WHERE thread_id =')) {
      return messages
        .filter((m) => m.thread_id === params[0] && m.id !== params[1])
        .sort((a, b) => Number(b.created_at) - Number(a.created_at));
    }
    return [];
  };

  const execute = async () => ({ rowCount: 0 });
  const db = {
    query,
    queryOne,
    execute,
    transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db as unknown as Database),
  } as unknown as Database;

  return { db, messages, threads };
}

describe('server quick-collab host recent context fetch, persistence & fallback', () => {
  afterEach(() => {
    __clearQuickCollabFanInTimersForTests();
    __setQuickCollabRuntimeDepsForTests(null);
  });

  it('fetches host SQLite text history ONCE per multi-target send, persists host_context_json, delivers hostContext, and dedups consecutive recentContext', async () => {
    const deliveredFrames: QuickCollabDeliverFrame[] = [];
    const fetchSpy = vi.fn(async () => ({
      ok: true as const,
      reply: {
        ok: true,
        items: [
          { eventId: 'ev_1', role: 'user', text: '我们看下 [CloudDoc: 部署方案.md | id=cdoc_9]', ts: 100 },
          { eventId: 'ev_2', role: 'assistant', text: '好的，核心瓶颈在限速桶', ts: 200 },
          { eventId: 'ev_3', role: 'assistant', text: '[Quick-Collab Reply from @a]: noise', ts: 250 },
        ],
      },
    }));

    const { db, messages } = makeFakeDb({
      extraMessages: [
        {
          id: 'old_1',
          correlation_id: 'qcc_old_1',
          thread_id: 'thr_existing',
          user_id: USER_ID,
          origin_server_id: HOST_SERVER_ID,
          origin_session_key: 'deck_host_brain',
          origin_alias: 'Host',
          target_server_id: TARGET_A_SERVER,
          target_session_key: 'deck_a_brain',
          target_kind: QUICK_COLLAB_TARGET_KINDS.MAIN,
          target_alias: 'a',
          body: '重复的引用消息',
          origin_body: '重复的引用消息',
          reply_text: null,
          status: QUICK_COLLAB_MESSAGE_STATUS.DELIVERED,
          created_at: NOW - 2000,
          updated_at: NOW - 2000,
        },
        {
          id: 'old_2',
          correlation_id: 'qcc_old_2',
          thread_id: 'thr_existing',
          user_id: USER_ID,
          origin_server_id: HOST_SERVER_ID,
          origin_session_key: 'deck_host_brain',
          origin_alias: 'Host',
          target_server_id: TARGET_B_SERVER,
          target_session_key: 'deck_b_brain',
          target_kind: QUICK_COLLAB_TARGET_KINDS.MAIN,
          target_alias: 'b',
          body: '重复的引用消息',
          origin_body: '重复的引用消息',
          reply_text: null,
          status: QUICK_COLLAB_MESSAGE_STATUS.DELIVERED,
          created_at: NOW - 1000,
          updated_at: NOW - 1000,
        },
      ],
    });
    // Seed existing active thread.
    (db as unknown as { queryOne: (s: string, p?: unknown[]) => Promise<unknown> });
    const fakeThreads = (db as unknown as { threads?: unknown[] });
    void fakeThreads;

    __setQuickCollabRuntimeDepsForTests({
      now: () => NOW,
      fetchHostSessionHistory: fetchSpy as never,
      publishNotify: vi.fn(async () => true),
      getBridge: () => ({
        isDaemonConnected: () => true,
        trySendQuickCollabFrame: (frame: Record<string, unknown>) => {
          if (frame.type === QUICK_COLLAB_WS_MSG.DELIVER) {
            deliveredFrames.push(frame as unknown as QuickCollabDeliverFrame);
          }
          return true;
        },
      }) as never,
    });

    const res = await executeQuickCollabSendBatch(db, {
      userId: USER_ID,
      hostServerId: HOST_SERVER_ID,
      hostSessionKey: 'deck_host_brain',
      messageBody: '请两位一起核实',
      rawTargets: [
        { serverId: TARGET_A_SERVER, sessionKey: 'deck_a_brain', alias: 'a' },
        { serverId: TARGET_B_SERVER, sessionKey: 'deck_b_brain', alias: 'b' },
      ],
      wakeHostOnReply: false,
      now: NOW,
    });
    expect(res.ok).toBe(true);
    // Fetched ONCE even though there are 2 targets!
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      db,
      HOST_SERVER_ID,
      expect.objectContaining({ sessionName: 'deck_host_brain', kind: 'text', limit: 10, userId: USER_ID }),
      1500,
    );
    expect(messages.filter((m) => m.id !== 'old_1' && m.id !== 'old_2').every((m) => typeof m.host_context_json === 'string')).toBe(true);
    expect(deliveredFrames).toHaveLength(2);
    for (const frame of deliveredFrames) {
      expect(frame.message.hostContext?.map((h) => h.id)).toEqual(['ev_1', 'ev_2']);
      expect(frame.message.hostContext?.[0]?.text).toContain('[CloudDoc: 部署方案.md | id=cdoc_9]');
    }
  });

  it('sets includeSubSessions=true for deck_sub_* hosts, skips when skipHostContext=true, and tolerates offline/42703 cleanly', async () => {
    const fetchSpy = vi.fn(async () => ({ ok: false as const, reason: 'offline' }));
    const deliveredFrames: QuickCollabDeliverFrame[] = [];
    const { db } = makeFakeDb({
      hostSessionKey: 'deck_sub_host1',
      missingHostContextColOnFirstInsert: true,
    });

    __setQuickCollabRuntimeDepsForTests({
      now: () => NOW,
      fetchHostSessionHistory: fetchSpy as never,
      publishNotify: vi.fn(async () => true),
      getBridge: () => ({
        isDaemonConnected: () => true,
        trySendQuickCollabFrame: (frame: Record<string, unknown>) => {
          if (frame.type === QUICK_COLLAB_WS_MSG.DELIVER) {
            deliveredFrames.push(frame as unknown as QuickCollabDeliverFrame);
          }
          return true;
        },
      }) as never,
    });

    const res = await executeQuickCollabSendBatch(db, {
      userId: USER_ID,
      hostServerId: HOST_SERVER_ID,
      hostSessionKey: 'deck_sub_host1',
      messageBody: '子会话发起测试',
      rawTargets: [{ serverId: TARGET_A_SERVER, sessionKey: 'deck_a_brain', alias: 'a' }],
      wakeHostOnReply: false,
      now: NOW,
    });
    expect(res.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledWith(
      db,
      HOST_SERVER_ID,
      expect.objectContaining({ sessionName: 'deck_sub_host1', includeSubSessions: true }),
      1500,
    );
    expect(deliveredFrames).toHaveLength(1);
    expect(deliveredFrames[0]!.message.hostContext).toBeUndefined();

    fetchSpy.mockClear();
    const skipped = await executeQuickCollabSendBatch(db, {
      userId: USER_ID,
      hostServerId: HOST_SERVER_ID,
      hostSessionKey: 'deck_sub_host1',
      messageBody: '投票消息不带宿主聊天',
      rawTargets: [{ serverId: TARGET_A_SERVER, sessionKey: 'deck_a_brain', alias: 'a' }],
      wakeHostOnReply: false,
      skipHostContext: true,
      now: NOW,
    });
    expect(skipped.ok).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
