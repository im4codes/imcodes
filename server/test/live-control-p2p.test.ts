import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../src/env.js';
import {
  LIVE_CONTROL_P2P_CAPABILITY,
  LIVE_CONTROL_P2P_ERROR,
  LIVE_CONTROL_P2P_MSG,
  LIVE_CONTROL_P2P_STATUS,
} from '../../shared/live-control-p2p.js';
import {
  LiveControlP2pRouter,
  type LiveControlP2pHostAdapter,
  type SignalingSocketLike,
} from '../src/ws/live-control-p2p-router.js';
import { createLiveControlRoutes } from '../src/routes/live-control.js';
import { WsBridge } from '../src/ws/bridge.js';

const mockResolveAuth = vi.fn();
vi.mock('../src/security/authorization.js', () => ({
  resolveAuth: (...args: unknown[]) => mockResolveAuth(...args),
}));

const mockRebalance = vi.fn();
vi.mock('../src/ws/daemon-pod-rebalance.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/ws/daemon-pod-rebalance.js')>();
  return {
    ...actual,
    daemonPodRebalancer: {
      ...actual.daemonPodRebalancer,
      requestDaemonRebalance: (...args: unknown[]) => mockRebalance(...args),
    },
  };
});

class FakeWs extends EventEmitter implements SignalingSocketLike {
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  closeCode: number | null = null;
  closeReason: string | null = null;

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closeCode = code;
    this.closeReason = reason;
    this.emit('close');
  }

  receiveJson(payload: Record<string, unknown>): void {
    this.emit('message', JSON.stringify(payload));
  }
}

interface ServerFixture {
  id: string;
  user_id: string;
  node_id: string | null;
  display_name: string | null;
  ref_name: string | null;
  os: string | null;
  node_role: string | null;
  status: string | null;
  last_heartbeat_at: number | null;
  exec_enabled: boolean;
  revoked_at: number | null;
  controlled_capabilities: string[] | null;
}

function makeDb(servers: ServerFixture[], prefs = new Map<string, string>()) {
  return {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('user_preferences') && sql.includes('SELECT')) {
        const key = `${String(params[0])}:${String(params[1])}`;
        const value = prefs.get(key);
        return value !== undefined ? [{ value }] : [];
      }
      if (sql.includes('ORDER BY CASE WHEN id = $1')) {
        const ref = String(params[0] ?? '');
        return servers
          .filter((s) => s.id === ref || (s.node_role === 'controlled' && s.node_id === ref))
          .map((s) => ({ id: s.id, node_id: s.node_id, node_role: s.node_role, revoked_at: s.revoked_at }));
      }
      if (sql.includes('WHERE user_id = $1 AND revoked_at IS NULL')) {
        const uid = String(params[0] ?? '');
        return servers.filter((s) => s.user_id === uid && s.revoked_at == null);
      }
      if (sql.includes('SELECT id, user_id, revoked_at FROM servers WHERE id = $1')) {
        const id = String(params[0] ?? '');
        return servers.filter((s) => s.id === id).map((s) => ({ id: s.id, user_id: s.user_id, revoked_at: s.revoked_at }));
      }
      return [];
    }),
    queryOne: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('user_preferences')) {
        const key = `${String(params[0])}:${String(params[1])}`;
        const value = prefs.get(key);
        return value !== undefined ? { value } : null;
      }
      return null;
    }),
    execute: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('user_preferences')) {
        const key = `${String(params[0])}:${String(params[1])}`;
        prefs.set(key, String(params[2]));
      }
      return { rowCount: 1 };
    }),
  };
}

describe('live-control P2P signaling routes and router', () => {
  const now = Date.now();
  let servers: ServerFixture[];
  let prefs: Map<string, string>;
  let hostOnline: Map<string, boolean>;
  let hostCaps: Map<string, Set<string>>;
  let sentToHost: Array<{ serverId: string; message: Record<string, unknown> }>;
  let hostAdapter: LiveControlP2pHostAdapter;
  let router: LiveControlP2pRouter;
  let app: Hono<{ Bindings: Env }>;

  beforeEach(() => {
    vi.clearAllMocks();
    prefs = new Map();
    servers = [
      {
        id: 'srv-alpha',
        user_id: 'user-a',
        node_id: '9000000001',
        display_name: 'alpha-host',
        ref_name: 'alpha-node',
        os: 'darwin',
        node_role: 'controlled',
        status: 'online',
        last_heartbeat_at: now,
        exec_enabled: true,
        revoked_at: null,
        controlled_capabilities: [LIVE_CONTROL_P2P_CAPABILITY],
      },
      {
        id: 'srv-remote-daemon',
        user_id: 'user-a',
        node_id: null,
        display_name: 'remote-daemon',
        ref_name: null,
        os: 'linux',
        node_role: 'full',
        status: 'online',
        last_heartbeat_at: now,
        exec_enabled: true,
        revoked_at: null,
        controlled_capabilities: [LIVE_CONTROL_P2P_CAPABILITY],
      },
      {
        id: 'srv-old',
        user_id: 'user-a',
        node_id: '9000000002',
        display_name: 'old-node',
        ref_name: null,
        os: 'linux',
        node_role: 'controlled',
        status: 'online',
        last_heartbeat_at: now,
        exec_enabled: true,
        revoked_at: null,
        controlled_capabilities: [],
      },
      {
        id: 'srv-b',
        user_id: 'user-b',
        node_id: '9000000003',
        display_name: 'other-user-host',
        ref_name: null,
        os: 'linux',
        node_role: 'full',
        status: 'online',
        last_heartbeat_at: now,
        exec_enabled: true,
        revoked_at: null,
        controlled_capabilities: [LIVE_CONTROL_P2P_CAPABILITY],
      },
      {
        id: 'srv-revoked',
        user_id: 'user-a',
        node_id: '9000000004',
        display_name: 'revoked',
        ref_name: null,
        os: 'linux',
        node_role: 'controlled',
        status: 'online',
        last_heartbeat_at: now,
        exec_enabled: true,
        revoked_at: now - 1000,
        controlled_capabilities: [LIVE_CONTROL_P2P_CAPABILITY],
      },
    ];
    hostOnline = new Map([
      ['srv-alpha', true],
      // srv-remote-daemon is intentionally NOT connected on this pod (cross-pod online full daemon).
      ['srv-old', true],
      ['srv-b', true],
    ]);
    hostCaps = new Map([
      ['srv-alpha', new Set([LIVE_CONTROL_P2P_CAPABILITY])],
      ['srv-old', new Set()],
      ['srv-b', new Set([LIVE_CONTROL_P2P_CAPABILITY])],
    ]);
    sentToHost = [];
    hostAdapter = {
      isHostOnline: (id) => hostOnline.get(id) === true,
      hostHasCapability: (id, cap) => hostCaps.get(id)?.has(cap) === true,
      sendToHost: (serverId, message) => {
        if (hostOnline.get(serverId) !== true) return false;
        sentToHost.push({ serverId, message });
        return true;
      },
    };
    router = new LiveControlP2pRouter({
      hostAdapter,
      resolveIceServers: async () => ({
        iceServers: [{ urls: ['stun:stun.example.com:3478'] }],
        credentialExpiresAt: now + 60_000,
      }),
      handshakeTimeoutMs: 5_000,
      ticketTtlMs: 30_000,
    });
    app = new Hono<{ Bindings: Env }>();
    app.route('/api/live-control', createLiveControlRoutes(undefined, { p2pRouter: router, hostAdapter }));
  });

  function makeEnv() {
    return { DB: makeDb(servers, prefs) } as unknown as Env;
  }

  it('persists and returns P2P profile fields and legacy direct profiles across PUT -> GET round-trip', async () => {
    mockResolveAuth.mockResolvedValue({ userId: 'user-a' });
    const env = makeEnv();
    const putRes = await app.request('/api/live-control/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        activeProfileId: 'p2p-1',
        profiles: [
          {
            id: 'p2p-1',
            name: 'Shared Alpha',
            provider: 'minicpm-o',
            model: 'minicpm-o-5.5',
            transport: 'p2p',
            hostServerId: 'srv-alpha',
            hostDisplayName: 'alpha-host',
            localPort: 8066,
            wsPath: '/v1/realtime',
          },
          {
            id: 'dir-1',
            name: 'Direct Local',
            provider: 'minicpm-o',
            endpointUrl: 'ws://127.0.0.1:8077/v1/realtime',
            model: 'minicpm-o-5.5',
          },
        ],
      }),
    }, env);
    expect(putRes.status).toBe(200);
    const putBody = await putRes.json() as { profiles: Array<Record<string, unknown>> };
    expect(putBody.profiles[0]).toMatchObject({
      id: 'p2p-1',
      transport: 'p2p',
      hostServerId: 'srv-alpha',
      hostDisplayName: 'alpha-host',
      localPort: 8066,
      wsPath: '/v1/realtime',
      endpointUrl: 'ws://127.0.0.1:8066/v1/realtime',
    });
    expect(putBody.profiles[1]).toMatchObject({
      id: 'dir-1',
      transport: 'direct',
      endpointUrl: 'ws://127.0.0.1:8077/v1/realtime',
    });

    const getRes = await app.request('/api/live-control/config', {}, env);
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json() as { profiles: Array<Record<string, unknown>> };
    expect(getBody.profiles[0]).toMatchObject({
      id: 'p2p-1',
      transport: 'p2p',
      hostServerId: 'srv-alpha',
      hostDisplayName: 'alpha-host',
      localPort: 8066,
      wsPath: '/v1/realtime',
      endpointUrl: 'ws://127.0.0.1:8066/v1/realtime',
    });
    expect(getBody.profiles[1]).toMatchObject({
      id: 'dir-1',
      transport: 'direct',
      endpointUrl: 'ws://127.0.0.1:8077/v1/realtime',
    });
  });

  it('lists same-account non-revoked shared hosts including cross-pod full daemons and rejects non-human auth', async () => {
    mockResolveAuth.mockResolvedValueOnce(null);
    expect((await app.request('/api/live-control/shared-hosts', {}, makeEnv())).status).toBe(401);

    mockResolveAuth.mockResolvedValueOnce({ userId: 'user-a', serverId: 'srv-alpha', credentialKind: 'daemon' });
    expect((await app.request('/api/live-control/shared-hosts', {}, makeEnv())).status).toBe(403);

    mockResolveAuth.mockResolvedValueOnce({ userId: 'user-a', nodeRole: 'controlled' });
    expect((await app.request('/api/live-control/shared-hosts', {}, makeEnv())).status).toBe(403);

    mockResolveAuth.mockResolvedValueOnce({ userId: 'user-a', scope: 'doc_collaborator' });
    expect((await app.request('/api/live-control/shared-hosts', {}, makeEnv())).status).toBe(403);

    mockResolveAuth.mockResolvedValueOnce({ userId: 'user-a' });
    const res = await app.request('/api/live-control/shared-hosts', {}, makeEnv());
    expect(res.status).toBe(200);
    const body = await res.json() as {
      ok: boolean;
      hosts: Array<{ serverId: string; isControlledNode: boolean; p2pSupported: boolean; online: boolean }>;
    };
    expect(body.ok).toBe(true);
    expect(body.hosts.map((h) => h.serverId)).toEqual(['srv-alpha', 'srv-remote-daemon', 'srv-old']);
    expect(body.hosts[0]).toMatchObject({ serverId: 'srv-alpha', p2pSupported: true, online: true });
    expect(body.hosts[1]).toMatchObject({ serverId: 'srv-remote-daemon', isControlledNode: false, p2pSupported: true, online: true });
    expect(body.hosts[2]).toMatchObject({ serverId: 'srv-old', p2pSupported: false, online: true });
  });

  it('enforces same-account ownership, offline rebalance 503, capability 501, and single-use ticket consumption', async () => {
    mockResolveAuth.mockResolvedValueOnce({ userId: 'user-a' });
    expect((await app.request('/api/live-control/p2p/ticket?serverId=srv-b', { method: 'POST' }, makeEnv())).status).toBe(403);

    mockResolveAuth.mockResolvedValueOnce({ userId: 'user-a' });
    expect((await app.request('/api/live-control/p2p/ticket?serverId=srv-revoked', { method: 'POST' }, makeEnv())).status).toBe(403);

    mockResolveAuth.mockResolvedValueOnce({ userId: 'user-a' });
    const oldRes = await app.request('/api/live-control/p2p/ticket?serverId=srv-old', { method: 'POST' }, makeEnv());
    expect(oldRes.status).toBe(501);
    expect(await oldRes.json()).toMatchObject({ ok: false, error: LIVE_CONTROL_P2P_ERROR.HOST_UPGRADE_REQUIRED });

    hostOnline.set('srv-alpha', false);
    mockResolveAuth.mockResolvedValueOnce({ userId: 'user-a' });
    const offRes = await app.request('/api/live-control/p2p/ticket?serverId=9000000001', { method: 'POST' }, makeEnv());
    expect(offRes.status).toBe(503);
    expect(await offRes.json()).toMatchObject({ ok: false, error: LIVE_CONTROL_P2P_ERROR.HOST_OFFLINE });
    expect(mockRebalance).toHaveBeenCalledWith('srv-alpha', expect.anything());

    hostOnline.set('srv-alpha', true);
    mockResolveAuth.mockResolvedValueOnce({ userId: 'user-a' });
    const okRes = await app.request('/api/live-control/p2p/ticket?serverId=9000000001', { method: 'POST' }, makeEnv());
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('cache-control')).toBe('no-store');
    const ticketBody = await okRes.json() as { ok: true; ticket: string; serverId: string; wsPath: string };
    expect(ticketBody.serverId).toBe('srv-alpha');
    expect(ticketBody.wsPath).toContain('serverId=srv-alpha');

    // Wrong serverId fails AND consumes atomically (replay blocked)
    expect(router.consumeTicket(ticketBody.ticket, 'srv-b')).toBeNull();
    expect(router.consumeTicket(ticketBody.ticket, 'srv-alpha')).toBeNull();

    const fresh = router.issueTicket({ userId: 'user-a', serverId: 'srv-alpha' });
    expect(router.consumeTicket(fresh.ticket, 'srv-alpha')).toEqual({ userId: 'user-a', serverId: 'srv-alpha' });
    expect(router.consumeTicket(fresh.ticket, 'srv-alpha')).toBeNull();
  });

  it('relays only signaling frames, keeps session guarded until upstream_connected, and preserves host after established', async () => {
    const ws = new FakeWs();
    router.handleClientConnection(ws, { userId: 'user-a', serverId: 'srv-alpha' });

    ws.receiveJson({ type: 'response.audio', data: 'base64-media' });
    expect(ws.sent.at(-1)).toMatchObject({ type: LIVE_CONTROL_P2P_MSG.ERROR, code: LIVE_CONTROL_P2P_ERROR.INVALID_REQUEST });
    expect(sentToHost).toHaveLength(0);

    ws.receiveJson({
      type: LIVE_CONTROL_P2P_MSG.START,
      localPort: 8066,
      wsPath: '/v1/realtime',
      subprotocol: 'map.realtime',
      takeover: true,
    });
    await new Promise((r) => setImmediate(r));
    const sessionId = String(sentToHost[0]!.message.sessionId);

    // Cross-host spoofed message ignored
    router.handleHostMessage('srv-b', { type: LIVE_CONTROL_P2P_MSG.STOP, sessionId });
    expect(router.activeSessionCount).toBe(1);

    // DC ready alone must NOT mark session established yet (upstream WS still pending).
    router.handleHostMessage('srv-alpha', {
      type: LIVE_CONTROL_P2P_MSG.STATUS,
      sessionId,
      state: LIVE_CONTROL_P2P_STATUS.READY,
    });
    expect(ws.sent.at(-1)).toMatchObject({ type: LIVE_CONTROL_P2P_MSG.STATUS, state: LIVE_CONTROL_P2P_STATUS.READY });

    // Once upstream_connected arrives, closing client signaling WS must NOT send stop to host.
    router.handleHostMessage('srv-alpha', {
      type: LIVE_CONTROL_P2P_MSG.STATUS,
      sessionId,
      state: LIVE_CONTROL_P2P_STATUS.UPSTREAM_CONNECTED,
    });
    const hostCountBeforeClose = sentToHost.length;
    ws.close();
    expect(sentToHost.length).toBe(hostCountBeforeClose);
    expect(router.activeSessionCount).toBe(1);

    router.handleHostMessage('srv-alpha', {
      type: LIVE_CONTROL_P2P_MSG.STATUS,
      sessionId,
      state: LIVE_CONTROL_P2P_STATUS.CLOSED,
    });
    expect(router.activeSessionCount).toBe(0);
  });

  it('sends stop to host when client disconnects before upstream_connected and cleans up on host disconnect/error', async () => {
    const ws1 = new FakeWs();
    router.handleClientConnection(ws1, { userId: 'user-a', serverId: 'srv-alpha' });
    ws1.receiveJson({ type: LIVE_CONTROL_P2P_MSG.START, localPort: 8066, wsPath: '/v1/realtime' });
    await new Promise((r) => setImmediate(r));
    const sid1 = String(sentToHost[0]!.message.sessionId);
    router.handleHostMessage('srv-alpha', {
      type: LIVE_CONTROL_P2P_MSG.STATUS,
      sessionId: sid1,
      state: LIVE_CONTROL_P2P_STATUS.READY,
    });
    ws1.close();
    expect(sentToHost.at(-1)?.message).toMatchObject({ type: LIVE_CONTROL_P2P_MSG.STOP, sessionId: sid1 });
    expect(router.activeSessionCount).toBe(0);

    const ws2 = new FakeWs();
    router.handleClientConnection(ws2, { userId: 'user-a', serverId: 'srv-alpha' });
    ws2.receiveJson({ type: LIVE_CONTROL_P2P_MSG.START, localPort: 8066, wsPath: '/v1/realtime' });
    await new Promise((r) => setImmediate(r));
    const sid2 = String(sentToHost.at(-1)!.message.sessionId);
    router.handleHostMessage('srv-alpha', {
      type: LIVE_CONTROL_P2P_MSG.ERROR,
      sessionId: sid2,
      code: LIVE_CONTROL_P2P_ERROR.UPSTREAM_CONNECT_FAILED,
      message: 'refused',
    });
    expect(router.activeSessionCount).toBe(0);

    const ws3 = new FakeWs();
    router.handleClientConnection(ws3, { userId: 'user-a', serverId: 'srv-alpha' });
    ws3.receiveJson({ type: LIVE_CONTROL_P2P_MSG.START, localPort: 8066, wsPath: '/v1/realtime' });
    await new Promise((r) => setImmediate(r));
    router.handleHostDisconnected('srv-alpha');
    expect(ws3.sent.at(-1)).toMatchObject({ type: LIVE_CONTROL_P2P_MSG.ERROR, code: LIVE_CONTROL_P2P_ERROR.HOST_OFFLINE });
    expect(ws3.readyState).toBe(3);
    expect(router.activeSessionCount).toBe(0);
  });

  it('rejects SSRF paths and invalid ports on start', async () => {
    const ws = new FakeWs();
    router.handleClientConnection(ws, { userId: 'user-a', serverId: 'srv-alpha' });
    ws.receiveJson({ type: LIVE_CONTROL_P2P_MSG.START, localPort: 8066, wsPath: '//evil.com/v1' });
    expect(ws.sent.at(-1)).toMatchObject({ type: LIVE_CONTROL_P2P_MSG.ERROR, code: LIVE_CONTROL_P2P_ERROR.INVALID_REQUEST });
    expect(ws.readyState).toBe(3);
    expect(sentToHost).toHaveLength(0);
  });

  it('overwrites stale FULL daemon P2P capability in DB on downgraded reconnect hello and retries after failure', async () => {
    const dbState = new Map<string, string>();
    const persistedWrites: string[] = [];
    let releaseFirstWrite: (() => void) | null = null;
    let markFirstWriteStarted: (() => void) | null = null;
    const firstWriteStarted = new Promise<void>((resolve) => {
      markFirstWriteStarted = resolve;
    });
    let blockNextWrite = false;
    let failNextWrite = false;
    const mockDb = {
      execute: vi.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('UPDATE servers SET controlled_capabilities')) {
          const val = String(params[1]);
          if (blockNextWrite) {
            blockNextWrite = false;
            await new Promise<void>((resolve) => {
              releaseFirstWrite = resolve;
              markFirstWriteStarted?.();
            });
          }
          if (failNextWrite) {
            failNextWrite = false;
            throw new Error('transient db write failure');
          }
          dbState.set(String(params[0]), val);
          persistedWrites.push(val);
        }
        return { rowCount: 1 };
      }),
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('WHERE user_id = $1 AND revoked_at IS NULL')) {
          const stored = dbState.get('srv-full-downgrade');
          return [{
            id: 'srv-full-downgrade',
            user_id: String(params[0]),
            node_id: null,
            display_name: 'full-host',
            ref_name: null,
            os: 'linux',
            node_role: 'full',
            status: 'online',
            last_heartbeat_at: Date.now(),
            exec_enabled: true,
            revoked_at: null,
            controlled_capabilities: stored ? JSON.parse(stored) : [],
          }];
        }
        return [];
      }),
    };

    const bridge = Object.create(WsBridge.prototype) as Record<string, unknown>;
    bridge.serverId = 'srv-full-downgrade';
    bridge.db = mockDb;
    bridge.daemonNodeRole = 'full';
    bridge.daemonClaimState = 'claimed';
    bridge.daemonGeneration = 1;
    bridge.daemonP2pWorkflowCapabilities = null;
    bridge.lastPersistedFullCapsGeneration = -1;
    bridge.lastPersistedFullCapsJson = null;
    bridge.fullCapsPersistQueue = Promise.resolve();
    bridge.broadcastToBrowsers = () => {};
    bridge.isDaemonConnected = () => true;

    const invokeHello = (bridge.handleDaemonP2pWorkflowHello as (msg: Record<string, unknown>) => void).bind(bridge);

    // Generation 1 starts a slow write advertising P2P capability.
    blockNextWrite = true;
    invokeHello({
      daemonId: 'd-1',
      helloEpoch: 1,
      sentAt: Date.now(),
      capabilities: [LIVE_CONTROL_P2P_CAPABILITY],
    });
    // Wait until generation 1's write is actually in flight on the deferred promise.
    await firstWriteStarted;
    expect(releaseFirstWrite).not.toBeNull();

    // Reconnect (generation 2, capabilities cleared) before generation 1 finishes writing.
    // Send two overlapping hellos with identical filtered snapshot ([]) and increasing helloEpoch,
    // matching the normal SESSION_INCOGNITO_SERVER_READY follow-up hello.
    bridge.daemonGeneration = 2;
    bridge.daemonP2pWorkflowCapabilities = null;
    invokeHello({
      daemonId: 'd-1',
      helloEpoch: 1,
      sentAt: Date.now(),
      capabilities: ['controlled_node.install_here.v1'],
    });
    invokeHello({
      daemonId: 'd-1',
      helloEpoch: 2,
      sentAt: Date.now(),
      capabilities: ['controlled_node.install_here.v1', 'session-incognito-v1'],
    });

    // Release generation 1's stale write and drain the queue.
    releaseFirstWrite?.();
    await (bridge.fullCapsPersistQueue as Promise<void>);

    expect(dbState.get('srv-full-downgrade')).toBe('[]');
    // Generation 1 wrote [P2P]; generation 2 wrote [] exactly once (second identical hello deduplicated after success).
    expect(persistedWrites).toEqual([JSON.stringify([LIVE_CONTROL_P2P_CAPABILITY]), '[]']);

    // Cross-pod GET /shared-hosts reads DB and accurately reports p2pSupported: false.
    mockResolveAuth.mockResolvedValueOnce({ userId: 'user-a' });
    const res = await app.request('/api/live-control/shared-hosts', {}, { DB: mockDb } as unknown as Env);
    expect(res.status).toBe(200);
    const body = await res.json() as { hosts: Array<{ serverId: string; p2pSupported: boolean }> };
    expect(body.hosts[0]).toMatchObject({ serverId: 'srv-full-downgrade', p2pSupported: false });

    // Transient DB failure on generation 3 downgrade must NOT poison persisted state:
    // a subsequent identical hello retries and clears the stale capability.
    bridge.daemonGeneration = 3;
    bridge.daemonP2pWorkflowCapabilities = null;
    invokeHello({
      daemonId: 'd-1',
      helloEpoch: 1,
      sentAt: Date.now(),
      capabilities: [LIVE_CONTROL_P2P_CAPABILITY],
    });
    await (bridge.fullCapsPersistQueue as Promise<void>);
    expect(dbState.get('srv-full-downgrade')).toBe(JSON.stringify([LIVE_CONTROL_P2P_CAPABILITY]));

    failNextWrite = true;
    invokeHello({
      daemonId: 'd-1',
      helloEpoch: 2,
      sentAt: Date.now(),
      capabilities: ['controlled_node.install_here.v1'],
    });
    await (bridge.fullCapsPersistQueue as Promise<void>);
    expect(dbState.get('srv-full-downgrade')).toBe(JSON.stringify([LIVE_CONTROL_P2P_CAPABILITY]));

    invokeHello({
      daemonId: 'd-1',
      helloEpoch: 3,
      sentAt: Date.now(),
      capabilities: ['controlled_node.install_here.v1'],
    });
    await (bridge.fullCapsPersistQueue as Promise<void>);
    expect(dbState.get('srv-full-downgrade')).toBe('[]');
  });
});
