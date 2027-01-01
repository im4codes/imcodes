import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../src/env.js';
import {
  LIVE_CONTROL_P2P_CAPABILITY,
  LIVE_CONTROL_P2P_ERROR,
  LIVE_CONTROL_P2P_MSG,
} from '../../shared/live-control-p2p.js';
import {
  LiveControlP2pRouter,
  type LiveControlP2pHostAdapter,
  type SignalingSocketLike,
} from '../src/ws/live-control-p2p-router.js';
import { createLiveControlRoutes } from '../src/routes/live-control.js';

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

function makeDb(servers: ServerFixture[]) {
  return {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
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
  };
}

describe('live-control P2P signaling routes and router', () => {
  const now = Date.now();
  let servers: ServerFixture[];
  let hostOnline: Map<string, boolean>;
  let hostCaps: Map<string, Set<string>>;
  let sentToHost: Array<{ serverId: string; message: Record<string, unknown> }>;
  let hostAdapter: LiveControlP2pHostAdapter;
  let router: LiveControlP2pRouter;
  let app: Hono<{ Bindings: Env }>;

  beforeEach(() => {
    vi.clearAllMocks();
    servers = [
      {
        id: 'srv-m3',
        user_id: 'user-a',
        node_id: '4668926325',
        display_name: 'm3',
        ref_name: 'm3-mac',
        os: 'darwin',
        node_role: 'controlled',
        status: 'online',
        last_heartbeat_at: now,
        exec_enabled: true,
        revoked_at: null,
        controlled_capabilities: [LIVE_CONTROL_P2P_CAPABILITY],
      },
      {
        id: 'srv-old',
        user_id: 'user-a',
        node_id: '1111111111',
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
        node_id: '2222222222',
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
        node_id: '3333333333',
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
      ['srv-m3', true],
      ['srv-old', true],
      ['srv-b', true],
    ]);
    hostCaps = new Map([
      ['srv-m3', new Set([LIVE_CONTROL_P2P_CAPABILITY])],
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
    return { DB: makeDb(servers) } as unknown as Env;
  }

  it('lists only same-account non-revoked shared hosts and rejects non-human auth', async () => {
    mockResolveAuth.mockResolvedValueOnce(null);
    const unauth = await app.request('/api/live-control/shared-hosts', {}, makeEnv());
    expect(unauth.status).toBe(401);

    mockResolveAuth.mockResolvedValueOnce({ userId: 'user-a', serverId: 'srv-m3', credentialKind: 'daemon' });
    expect((await app.request('/api/live-control/shared-hosts', {}, makeEnv())).status).toBe(403);

    mockResolveAuth.mockResolvedValueOnce({ userId: 'user-a', nodeRole: 'controlled' });
    expect((await app.request('/api/live-control/shared-hosts', {}, makeEnv())).status).toBe(403);

    mockResolveAuth.mockResolvedValueOnce({ userId: 'user-a', scope: 'doc_collaborator' });
    expect((await app.request('/api/live-control/shared-hosts', {}, makeEnv())).status).toBe(403);

    mockResolveAuth.mockResolvedValueOnce({ userId: 'user-a' });
    const res = await app.request('/api/live-control/shared-hosts', {}, makeEnv());
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; hosts: Array<{ serverId: string; p2pSupported: boolean; online: boolean }> };
    expect(body.ok).toBe(true);
    expect(body.hosts.map((h) => h.serverId)).toEqual(['srv-m3', 'srv-old']);
    expect(body.hosts[0]?.p2pSupported).toBe(true);
    expect(body.hosts[1]?.p2pSupported).toBe(false);
  });

  it('enforces same-account ownership, offline rebalance 503, capability 501, and single-use ticket consumption', async () => {
    // Cross-account denied
    mockResolveAuth.mockResolvedValueOnce({ userId: 'user-a' });
    const crossRes = await app.request('/api/live-control/p2p/ticket?serverId=srv-b', { method: 'POST' }, makeEnv());
    expect(crossRes.status).toBe(403);

    // Revoked denied
    mockResolveAuth.mockResolvedValueOnce({ userId: 'user-a' });
    const revRes = await app.request('/api/live-control/p2p/ticket?serverId=srv-revoked', { method: 'POST' }, makeEnv());
    expect(revRes.status).toBe(403);

    // Missing capability -> 501 host_upgrade_required
    mockResolveAuth.mockResolvedValueOnce({ userId: 'user-a' });
    const oldRes = await app.request('/api/live-control/p2p/ticket?serverId=srv-old', { method: 'POST' }, makeEnv());
    expect(oldRes.status).toBe(501);
    expect(await oldRes.json()).toMatchObject({ ok: false, error: LIVE_CONTROL_P2P_ERROR.HOST_UPGRADE_REQUIRED });

    // Offline -> 503 host_offline + rebalance hint
    hostOnline.set('srv-m3', false);
    mockResolveAuth.mockResolvedValueOnce({ userId: 'user-a' });
    const offRes = await app.request('/api/live-control/p2p/ticket?serverId=4668926325', { method: 'POST' }, makeEnv());
    expect(offRes.status).toBe(503);
    expect(await offRes.json()).toMatchObject({ ok: false, error: LIVE_CONTROL_P2P_ERROR.HOST_OFFLINE });
    expect(mockRebalance).toHaveBeenCalledWith('srv-m3', expect.anything());

    // Online via canonical nodeId resolves and issues single-use ticket
    hostOnline.set('srv-m3', true);
    mockResolveAuth.mockResolvedValueOnce({ userId: 'user-a' });
    const okRes = await app.request('/api/live-control/p2p/ticket?serverId=4668926325', { method: 'POST' }, makeEnv());
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('cache-control')).toBe('no-store');
    const ticketBody = await okRes.json() as { ok: true; ticket: string; serverId: string; wsPath: string };
    expect(ticketBody.serverId).toBe('srv-m3');
    expect(ticketBody.wsPath).toContain('serverId=srv-m3');

    // Wrong serverId fails AND consumes atomically (replay blocked)
    expect(router.consumeTicket(ticketBody.ticket, 'srv-b')).toBeNull();
    expect(router.consumeTicket(ticketBody.ticket, 'srv-m3')).toBeNull();

    // Fresh ticket works once
    const fresh = router.issueTicket({ userId: 'user-a', serverId: 'srv-m3' });
    expect(router.consumeTicket(fresh.ticket, 'srv-m3')).toEqual({ userId: 'user-a', serverId: 'srv-m3' });
    expect(router.consumeTicket(fresh.ticket, 'srv-m3')).toBeNull();
  });

  it('relays only signaling frames, blocks media payloads, and preserves host session when client WS closes after ready', async () => {
    const ws = new FakeWs();
    router.handleClientConnection(ws, { userId: 'user-a', serverId: 'srv-m3' });

    // Non-signaling media frame rejected
    ws.receiveJson({ type: 'response.audio', data: 'base64-media' });
    expect(ws.sent.at(-1)).toMatchObject({ type: LIVE_CONTROL_P2P_MSG.ERROR, code: LIVE_CONTROL_P2P_ERROR.INVALID_REQUEST });
    expect(sentToHost).toHaveLength(0);

    // Valid start triggers host prepare + client authorized
    ws.receiveJson({
      type: LIVE_CONTROL_P2P_MSG.START,
      localPort: 8066,
      wsPath: '/v1/realtime',
      subprotocol: 'map.realtime',
      takeover: true,
    });
    await new Promise((r) => setImmediate(r));
    expect(sentToHost).toHaveLength(1);
    const prepareMsg = sentToHost[0]!.message;
    expect(prepareMsg).toMatchObject({
      type: LIVE_CONTROL_P2P_MSG.PREPARE,
      localPort: 8066,
      wsPath: '/v1/realtime',
      subprotocol: 'map.realtime',
      takeover: true,
    });
    const sessionId = String(prepareMsg.sessionId);
    expect(ws.sent.at(-1)).toMatchObject({
      type: LIVE_CONTROL_P2P_MSG.AUTHORIZED,
      sessionId,
      serverId: 'srv-m3',
    });

    // Offer / answer / ICE relay
    ws.receiveJson({ type: LIVE_CONTROL_P2P_MSG.OFFER, sessionId, sdp: { type: 'offer', sdp: 'v=0\r\n' } });
    expect(sentToHost.at(-1)?.message).toMatchObject({ type: LIVE_CONTROL_P2P_MSG.OFFER, sessionId });

    router.handleHostMessage('srv-m3', { type: LIVE_CONTROL_P2P_MSG.ANSWER, sessionId, sdp: { type: 'answer', sdp: 'v=0\r\n' } });
    expect(ws.sent.at(-1)).toMatchObject({ type: LIVE_CONTROL_P2P_MSG.ANSWER, sessionId });

    // Cross-host spoofed message ignored
    router.handleHostMessage('srv-b', { type: LIVE_CONTROL_P2P_MSG.STOP, sessionId });
    expect(router.activeSessionCount).toBe(1);

    // Once host marks session ready, closing client signaling WS must NOT send stop to host
    router.handleHostMessage('srv-m3', { type: LIVE_CONTROL_P2P_MSG.STATUS, sessionId, state: 'ready' });
    const hostCountBeforeClose = sentToHost.length;
    ws.close();
    expect(sentToHost.length).toBe(hostCountBeforeClose);
    expect(router.activeSessionCount).toBe(1);

    // Host reporting closed cleans up tracking
    router.handleHostMessage('srv-m3', { type: LIVE_CONTROL_P2P_MSG.STATUS, sessionId, state: 'closed' });
    expect(router.activeSessionCount).toBe(0);
  });

  it('sends stop to host when client disconnects before ready, and cleans up on host disconnect', async () => {
    const ws1 = new FakeWs();
    router.handleClientConnection(ws1, { userId: 'user-a', serverId: 'srv-m3' });
    ws1.receiveJson({ type: LIVE_CONTROL_P2P_MSG.START, localPort: 8066, wsPath: '/v1/realtime' });
    await new Promise((r) => setImmediate(r));
    const sid1 = String(sentToHost[0]!.message.sessionId);
    ws1.close();
    expect(sentToHost.at(-1)?.message).toMatchObject({ type: LIVE_CONTROL_P2P_MSG.STOP, sessionId: sid1 });
    expect(router.activeSessionCount).toBe(0);

    const ws2 = new FakeWs();
    router.handleClientConnection(ws2, { userId: 'user-a', serverId: 'srv-m3' });
    ws2.receiveJson({ type: LIVE_CONTROL_P2P_MSG.START, localPort: 8066, wsPath: '/v1/realtime' });
    await new Promise((r) => setImmediate(r));
    router.handleHostDisconnected('srv-m3');
    expect(ws2.sent.at(-1)).toMatchObject({ type: LIVE_CONTROL_P2P_MSG.ERROR, code: LIVE_CONTROL_P2P_ERROR.HOST_OFFLINE });
    expect(ws2.readyState).toBe(3);
    expect(router.activeSessionCount).toBe(0);
  });

  it('rejects SSRF paths and invalid ports on start', async () => {
    const ws = new FakeWs();
    router.handleClientConnection(ws, { userId: 'user-a', serverId: 'srv-m3' });
    ws.receiveJson({ type: LIVE_CONTROL_P2P_MSG.START, localPort: 8066, wsPath: '//evil.com/v1' });
    expect(ws.sent.at(-1)).toMatchObject({ type: LIVE_CONTROL_P2P_MSG.ERROR, code: LIVE_CONTROL_P2P_ERROR.INVALID_REQUEST });
    expect(ws.readyState).toBe(3);
    expect(sentToHost).toHaveLength(0);
  });
});
