import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { signJwt } from '../src/security/crypto.js';
import {
  __deliverQuickCollabOutboundOnPodForTests,
  __setQuickCollabRuntimeDepsForTests,
  quickCollabRoutes,
} from '../src/routes/quick-collab.js';
import type { QuickCollabDeliverFrame, QuickCollabOutboundFrame } from '../../shared/quick-collab-agents.js';

function createFakeDb() {
  const messages = new Map<string, Record<string, unknown>>();
  const threads = new Map<string, Record<string, unknown>>();
  const agents = new Map<string, Record<string, unknown>>();
  const servers = new Map<string, Record<string, unknown>>([
    ['srv-host', { id: 'srv-host', user_id: 'u1', owner_status: 'active', name: 'host', node_id: 'n1', node_role: 'full', revoked_at: null, status: 'online', last_heartbeat_at: Date.now() }],
    ['srv-b', { id: 'srv-b', user_id: 'u1', owner_status: 'active', name: 'node-b', node_id: 'n2', node_role: 'full', revoked_at: null, status: 'online', last_heartbeat_at: Date.now() }],
    ['srv-c', { id: 'srv-c', user_id: 'u1', owner_status: 'active', name: 'node-c', node_id: 'n3', node_role: 'full', revoked_at: null, status: 'online', last_heartbeat_at: Date.now() }],
  ]);
  const tokenHash = createHash('sha256').update('tok-host').digest('hex');

  const query = async (sql: string, params: unknown[] = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.includes('FROM servers WHERE id = ANY')) {
      const ids = params[0] as string[];
      return ids.map((id) => servers.get(id)).filter(Boolean);
    }
    if (s.includes('FROM sessions WHERE server_id = ANY')) {
      const ids = params[0] as string[];
      return ids.map((id) => ({
        id: `sess-${id}`,
        server_id: id,
        name: id === 'srv-b' ? 'deck_b_brain' : 'deck_c_brain',
        project_name: 'proj',
        label: id,
        role: 'brain',
        agent_type: 'codex',
        state: 'running',
      }));
    }
    if (s.includes('FROM quick_collab_agents')) {
      return [...agents.values()].filter((a) => a.host_server_id === params[1] && a.host_session_key === params[2]);
    }
    if (s.includes('FROM quick_collab_messages WHERE correlation_id = $1 AND origin_server_id = $2')) {
      return [...messages.values()].filter((m) => m.correlation_id === params[0] && m.origin_server_id === params[1]);
    }
    if (s.includes('FROM quick_collab_messages WHERE thread_id = $1 AND id <> $2')) {
      return [...messages.values()].filter((m) => m.thread_id === params[0] && m.id !== params[1]);
    }
    if (s.includes('FROM sessions WHERE server_id = $1')) {
      return [];
    }
    return [];
  };

  const queryOne = async (sql: string, params: unknown[] = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.includes('FROM users WHERE id = $1')) {
      return { id: params[0], status: 'active', role: 'user' };
    }
    if (s.includes('FROM servers') && s.includes('token_hash = $1')) {
      if (params[0] === tokenHash) return servers.get('srv-host') ?? null;
      return null;
    }
    if (s.includes('FROM servers') && s.includes('WHERE id = $1')) {
      return servers.get(params[0] as string) ?? null;
    }
    if (s.includes('FROM sessions WHERE server_id = $1 AND name = $2')) {
      return {
        id: `sess-${params[0]}-${params[1]}`,
        server_id: params[0],
        name: params[1],
        project_name: 'proj',
        label: params[1],
        role: 'brain',
        agent_type: 'codex',
        state: 'running',
      };
    }
    if (s.includes('FROM quick_collab_threads WHERE')) {
      const id = params[0] as string;
      return threads.get(id) ?? [...threads.values()][0] ?? null;
    }
    if (s.startsWith('INSERT INTO quick_collab_threads')) {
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
      threads.set(row.thread_id as string, row);
      return row;
    }
    if (s.startsWith('INSERT INTO quick_collab_messages')) {
      const row = {
        id: params[0],
        correlation_id: params[1],
        thread_id: params[2],
        batch_id: params[3],
        wake_host_on_reply: params[4],
        turn_seq: 1,
        fan_in_deadline_at: params[5],
        fan_in_flushed_at: null,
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
        origin_attachments: params[21] ? JSON.parse(params[21] as string) : null,
        reply_text: null,
        mirrored_at: null,
      };
      messages.set(row.id as string, row);
      return row;
    }
    if (s.includes('FROM quick_collab_messages WHERE id = $1')) {
      return messages.get(params[0] as string) ?? null;
    }
    return null;
  };

  const db = {
    query,
    queryOne,
    execute: async () => ({ changes: 1 }),
    transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db as unknown as Database),
  } as unknown as Database;

  return { db, messages, threads, agents };
}

describe('quick-collab server originAttachments, origin_body, and roster drift guard', () => {
  let deliverFrames: QuickCollabDeliverFrame[];
  let outboundFrames: QuickCollabOutboundFrame[];

  beforeEach(() => {
    deliverFrames = [];
    outboundFrames = [];
    __setQuickCollabRuntimeDepsForTests({
      now: () => 1_700_000_000_000,
      publishNotify: async () => true,
      getBridge: (serverId) => ({
        isDaemonConnected: () => true,
        trySendQuickCollabFrame: (frame: Record<string, unknown>) => {
          if (frame.type === 'quick_collab.deliver') {
            deliverFrames.push(frame as unknown as QuickCollabDeliverFrame);
          } else if (frame.type === 'quick_collab.outbound') {
            outboundFrames.push(frame as unknown as QuickCollabOutboundFrame);
          }
          void serverId;
          return true;
        },
      }) as never,
    });
  });

  afterEach(() => {
    __setQuickCollabRuntimeDepsForTests(null);
  });

  function mountApp(db: Database) {
    const jwt = signJwt({ sub: 'u1', role: 'owner', type: 'web' }, 'test-secret', 3600);
    const app = new Hono<{ Bindings: Env; Variables: { userId: string } }>();
    app.route('/', quickCollabRoutes);
    return (path: string, init: RequestInit) => app.request(
      path,
      {
        ...init,
        headers: {
          authorization: `Bearer ${jwt}`,
          ...(init.headers as Record<string, string> | undefined),
        },
      },
      { DB: db, JWT_SIGNING_KEY: 'test-secret' } as Env,
    );
  }

  it('persists and forwards lightweight originAttachments on both OUTBOUND and DELIVER', async () => {
    const { db } = createFakeDb();
    const req = mountApp(db);

    const res = await req('/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        hostServerId: 'srv-host',
        hostSessionKey: 'deck_host_brain',
        body: '#1:(/host/uploads/att1/shot.png) look',
        displayText: '@(srv-b/deck_b_brain)-(b) #1:(/host/uploads/att1/shot.png) look',
        originAttachments: [{ seq: 1, path: '/host/uploads/att1/shot.png', name: 'shot.png', attachmentId: 'att1' }],
        targets: [{ serverId: 'srv-b', sessionKey: 'deck_b_brain', alias: 'b' }],
      }),
    });

    expect(res.status).toBe(200);
    expect(deliverFrames).toHaveLength(1);
    expect(deliverFrames[0]?.message.originAttachments).toEqual([
      { seq: 1, path: '/host/uploads/att1/shot.png', name: 'shot.png', attachmentId: 'att1' },
    ]);
    expect(outboundFrames).toHaveLength(1);
    expect(outboundFrames[0]?.payload.originAttachments).toEqual([
      { seq: 1, path: '/host/uploads/att1/shot.png', name: 'shot.png', attachmentId: 'att1' },
    ]);
  });

  it('rejects malformed originAttachments with 400', async () => {
    const { db } = createFakeDb();
    const req = mountApp(db);

    const res = await req('/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        hostServerId: 'srv-host',
        hostSessionKey: 'deck_host_brain',
        body: 'bad',
        originAttachments: [{ seq: 0, path: '/host/a.png' }],
        targets: [{ serverId: 'srv-b', sessionKey: 'deck_b_brain' }],
      }),
    });
    expect(res.status).toBe(400);
  });

  it('uses origin_body and origin_display_text on cross-pod OUTBOUND reconstruction and recentContext', async () => {
    const { db, messages } = createFakeDb();
    const req = mountApp(db);

    const res = await req('/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        hostServerId: 'srv-host',
        hostSessionKey: 'deck_host_brain',
        body: '#1:(/host/img.png) review',
        displayText: '@(srv-b/deck_b_brain)-(b) #1:(/host/img.png) review',
        bodyByServer: { 'srv-b': '#1:(/remote-b/img.png) review' },
        targets: [{ serverId: 'srv-b', sessionKey: 'deck_b_brain', alias: 'b' }],
      }),
    });

    expect(res.status).toBe(200);
    const json = await res.json() as { correlationId: string; threadId: string };
    expect(deliverFrames[0]?.message.body).toBe('#1:(/remote-b/img.png) review');

    outboundFrames = [];
    const sent = await __deliverQuickCollabOutboundOnPodForTests(db, json.correlationId, 'srv-host');
    expect(sent).toBe(true);
    expect(outboundFrames[0]?.payload.body).toBe('#1:(/host/img.png) review');
    expect(outboundFrames[0]?.payload.displayText).toBe('@(srv-b/deck_b_brain)-(b) #1:(/host/img.png) review');

    // Second send in same thread should see HOST body in recentContext, not remote-b path
    deliverFrames = [];
    const res2 = await req('/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        hostServerId: 'srv-host',
        hostSessionKey: 'deck_host_brain',
        threadId: json.threadId,
        body: 'follow-up',
        targets: [{ serverId: 'srv-c', sessionKey: 'deck_c_brain', alias: 'c' }],
      }),
    });
    expect(res2.status).toBe(200);
    expect(messages.size).toBe(2);
    expect(deliverFrames[0]?.message.recentContext?.[0]?.text).toBe('#1:(/host/img.png) review');
  });

  it('returns 409 when @all roster drifts and a remote target lacks bodyByServer', async () => {
    const { db, agents } = createFakeDb();
    agents.set('ag-b', {
      id: 'ag-b',
      user_id: 'u1',
      host_server_id: 'srv-host',
      host_session_key: 'deck_host_brain',
      target_server_id: 'srv-b',
      target_session_key: 'deck_b_brain',
      target_kind: 'main',
      custom_alias: 'b',
      sort_order: 0,
      created_at: 1,
      updated_at: 1,
    });
    agents.set('ag-c', {
      id: 'ag-c',
      user_id: 'u1',
      host_server_id: 'srv-host',
      host_session_key: 'deck_host_brain',
      target_server_id: 'srv-c',
      target_session_key: 'deck_c_brain',
      target_kind: 'main',
      custom_alias: 'c',
      sort_order: 1,
      created_at: 2,
      updated_at: 2,
    });
    const req = mountApp(db);

    const res = await req('/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        hostServerId: 'srv-host',
        hostSessionKey: 'deck_host_brain',
        body: '#1:(/host/img.png) broadcast',
        bodyByServer: { 'srv-b': '#1:(/remote-b/img.png) broadcast' },
        all: true,
      }),
    });

    expect(res.status).toBe(409);
  });
});
