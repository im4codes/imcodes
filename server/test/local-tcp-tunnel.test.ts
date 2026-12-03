/**
 * @vitest-environment node
 */
import { createServer, type Server as HttpServer } from 'node:http';
import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { ACCOUNT_SESSION_JWT_TYPE } from '../../shared/auth-token-types.js';
import { AUTH_ERROR_CODES } from '../../shared/auth-error-codes.js';
import { COOKIE_CSRF, COOKIE_SESSION, HEADER_CSRF } from '../../shared/cookie-names.js';
import {
  TCP_TUNNEL_LIMITS,
  TCP_TUNNEL_OP,
  packClientTcpTunnelFrame,
  parseClientTcpTunnelFrame,
  type ParsedClientTcpTunnelFrame,
} from '../../shared/local-tcp-tunnel.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { ACCOUNT_WS_CLOSE_CODE } from '../../shared/user-status.js';
import { handleTcpTunnelBinaryFrame, cleanupTcpTunnelsForLink } from '../../src/daemon/tcp-tunnel-relay.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { buildApp, setupWebSocketUpgrade } from '../src/index.js';
import { clearTcpTunnelTicketsForTests } from '../src/routes/local-tcp-tunnel.js';
import { sha256Hex, signJwt } from '../src/security/crypto.js';
import { closeConnectionsOfInactiveUsers } from '../src/ws/account-watch.js';
import { WsBridge } from '../src/ws/bridge.js';

const SIGNING_KEY = 'tcp-tunnel-test-signing-key-32-bytes!';
const ORIGIN = 'http://localhost:3000';

interface SimUser {
  id: string;
  status: string;
  password_must_change: boolean;
  sessions_valid_after: number;
}

interface SimServer {
  id: string;
  user_id: string;
  team_id: string | null;
  token_hash: string;
  node_role: string;
  revoked_at: number | null;
}

function createTunnelTestDb() {
  const users = new Map<string, SimUser>();
  const servers = new Map<string, SimServer>();
  const teamMembers = new Set<string>(); // `${teamId}:${userId}`

  const db: Database = {
    async query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
      if (/FROM team_members/i.test(sql)) {
        const userId = String(params?.[0] ?? '');
        const teamId = String(params?.[1] ?? '');
        return (teamMembers.has(`${teamId}:${userId}`) ? [{ role: 'member' }] : []) as T[];
      }
      if (/FROM users WHERE id = ANY/i.test(sql)) {
        const ids = (params?.[0] as string[]) ?? [];
        return ids
          .map((id) => users.get(id))
          .filter((u): u is SimUser => !!u)
          .map((u) => ({
            id: u.id,
            status: u.status,
            sessions_valid_after: u.sessions_valid_after,
          })) as T[];
      }
      return [] as T[];
    },
    async queryOne<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null> {
      if (/FROM users WHERE id = \$1/i.test(sql)) {
        const u = users.get(String(params?.[0] ?? ''));
        if (!u) return null;
        return {
          id: u.id,
          status: u.status,
          password_must_change: u.password_must_change,
          sessions_valid_after: u.sessions_valid_after,
        } as T;
      }
      if (/FROM servers WHERE id = \$1/i.test(sql)) {
        const s = servers.get(String(params?.[0] ?? ''));
        if (!s) return null;
        const owner = users.get(s.user_id);
        const actor = params && params.length > 1 ? users.get(String(params[1] ?? '')) : undefined;
        return {
          id: s.id,
          user_id: s.user_id,
          team_id: s.team_id,
          name: 'srv',
          token_hash: s.token_hash,
          node_role: s.node_role,
          revoked_at: s.revoked_at,
          owner_status: owner?.status ?? 'active',
          actor_status: actor?.status ?? null,
        } as T;
      }
      if (/FROM team_members WHERE team_id = \$1 AND user_id = \$2/i.test(sql)) {
        const teamId = String(params?.[0] ?? '');
        const userId = String(params?.[1] ?? '');
        if (!teamMembers.has(`${teamId}:${userId}`)) return null;
        return { role: 'member' } as T;
      }
      if (/FROM server_shares/i.test(sql)) {
        return null;
      }
      return null;
    },
    async execute() {
      return { changes: 1 };
    },
    async exec() {},
    async transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
      return fn(db);
    },
    close() {},
  };

  return { db, users, servers, teamMembers };
}

function makeEnv(db: Database, overrides: Partial<Env> = {}): Env {
  return {
    NODE_ENV: 'production',
    PORT: 0,
    DATABASE_URL: 'postgres://localhost/test',
    JWT_SIGNING_KEY: SIGNING_KEY,
    BOT_ENCRYPTION_KEY: '',
    ALLOWED_ORIGINS: ORIGIN,
    SERVER_URL: ORIGIN,
    MAX_SERVERS_PER_USER: 10,
    DB: db,
    ...overrides,
  } as Env;
}

function authHeaders(userId: string, role = 'owner') {
  const jwt = signJwt(
    { sub: userId, role, type: ACCOUNT_SESSION_JWT_TYPE, iat: Math.floor(Date.now() / 1000) },
    SIGNING_KEY,
    3600,
  );
  const csrf = 'csrf-test-token';
  return {
    Origin: ORIGIN,
    Cookie: `${COOKIE_SESSION}=${jwt}; ${COOKIE_CSRF}=${csrf}`,
    [HEADER_CSRF]: csrf,
    'Content-Type': 'application/json',
  };
}

async function connectDaemonWs(
  port: number,
  serverId: string,
  token: string,
  cleanups: Array<() => Promise<void> | void>,
): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/server/${encodeURIComponent(serverId)}/ws`);
  cleanups.push(() => { ws.terminate(); });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => {
      ws.send(JSON.stringify({ type: 'auth', serverId, token }));
      resolve();
    });
    ws.once('close', (code) => reject(new Error(`Daemon WS closed before open: ${code}`)));
    ws.once('error', reject);
  });
  const deadline = Date.now() + 2000;
  while (!WsBridge.get(serverId).isDaemonConnected()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for daemon auth');
    await new Promise((r) => setTimeout(r, 5));
  }
  return ws;
}

describe('local TCP tunnel server routes & WS multiplexer', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(() => {
    clearTcpTunnelTicketsForTests();
    WsBridge.getAll().clear();
  });

  afterEach(async () => {
    clearTcpTunnelTicketsForTests();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    WsBridge.getAll().clear();
  });

  async function startTestServer(store = createTunnelTestDb()) {
    const serverToken = 'daemon-secret-token';
    store.users.set('u-owner', {
      id: 'u-owner',
      status: 'active',
      password_must_change: false,
      sessions_valid_after: 0,
    });
    store.users.set('u-stranger', {
      id: 'u-stranger',
      status: 'active',
      password_must_change: false,
      sessions_valid_after: 0,
    });
    store.servers.set('srv-1', {
      id: 'srv-1',
      user_id: 'u-owner',
      team_id: 'team-1',
      token_hash: sha256Hex(serverToken),
      node_role: NODE_ROLE.FULL,
      revoked_at: null,
    });

    const env = makeEnv(store.db);
    const app = await buildApp(env);
    const httpServer: HttpServer = createServer();
    const wss = setupWebSocketUpgrade(httpServer, env);
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address() as net.AddressInfo;

    cleanups.push(async () => {
      for (const client of wss.clients) client.terminate();
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => wss.close(() => httpServer.close(() => resolve())));
    });

    return { store, serverToken, env, app, httpServer, port: addr.port };
  }

  it('retires legacy L7 preview endpoints with 404', async () => {
    const { app } = await startTestServer();
    const createRes = await app.request('/api/server/srv-1/local-web-preview', {
      method: 'POST',
      headers: authHeaders('u-owner'),
      body: JSON.stringify({ port: 3000 }),
    });
    expect(createRes.status).toBe(404);

    const proxyRes = await app.request('/api/server/srv-1/local-web/p1/', {
      headers: { Cookie: authHeaders('u-owner').Cookie },
    });
    expect(proxyRes.status).toBe(404);
  });

  it('validates ticket issuance auth, ports, daemon status, and controlled_node refusal', async () => {
    const { app, port, serverToken } = await startTestServer();

    // Unauthenticated
    const anonRes = await app.request('/api/server/srv-1/tcp-tunnel/ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ port: 3000 }),
    });
    expect(anonRes.status).toBe(401);

    // Controlled node credential denied
    const controlledRes = await app.request('/api/server/srv-1/tcp-tunnel/ticket', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${serverToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ port: 3000 }),
    });
    // Stranger / controlled daemon credentials cannot mint user tickets
    expect([401, 403]).toContain(controlledRes.status);

    // Non-member denied
    const strangerRes = await app.request('/api/server/srv-1/tcp-tunnel/ticket', {
      method: 'POST',
      headers: authHeaders('u-stranger'),
      body: JSON.stringify({ port: 3000 }),
    });
    expect(strangerRes.status).toBe(403);

    // Invalid ports rejected
    for (const badPort of [0, -1, 65536, 3.5, 'abc', null]) {
      const badRes = await app.request('/api/server/srv-1/tcp-tunnel/ticket', {
        method: 'POST',
        headers: authHeaders('u-owner'),
        body: JSON.stringify({ port: badPort }),
      });
      expect(badRes.status).toBe(400);
    }

    // Daemon offline -> 503
    const offlineRes = await app.request('/api/server/srv-1/tcp-tunnel/ticket', {
      method: 'POST',
      headers: authHeaders('u-owner'),
      body: JSON.stringify({ port: 3000 }),
    });
    expect(offlineRes.status).toBe(503);

    // Connect daemon -> 200 ticket
    const daemonWs = await connectDaemonWs(port, 'srv-1', serverToken, cleanups);
    cleanups.push(() => { daemonWs.terminate(); });

    const okRes = await app.request('/api/server/srv-1/tcp-tunnel/ticket', {
      method: 'POST',
      headers: authHeaders('u-owner'),
      body: JSON.stringify({ port: 5173 }),
    });
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as { ok: boolean; ticket: string; port: number; wsPath: string };
    expect(body.ok).toBe(true);
    expect(body.port).toBe(5173);
    expect(body.wsPath).toBe('/api/server/srv-1/tcp-tunnel');
    expect(body.ticket.length).toBeGreaterThanOrEqual(32);
  });

  it('enforces single-use ticket consumption, missing-Origin acceptance, untrusted-Origin rejection, and live access recheck', async () => {
    const { app, port, serverToken, store } = await startTestServer();
    const daemonWs = await connectDaemonWs(port, 'srv-1', serverToken, cleanups);
    cleanups.push(() => { daemonWs.terminate(); });

    const issueTicket = async () => {
      const res = await app.request('/api/server/srv-1/tcp-tunnel/ticket', {
        method: 'POST',
        headers: authHeaders('u-owner'),
        body: JSON.stringify({ port: 3000 }),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { ticket: string }).ticket;
    };

    // 1. Untrusted Origin rejected 403 WITHOUT consuming ticket (origin checked first)
    const t1 = await issueTicket();
    const badOriginStatus = await new Promise<number | undefined>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/server/srv-1/tcp-tunnel?ticket=${t1}`, {
        headers: { Origin: 'https://evil.example' },
      });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
      ws.on('error', () => {});
    });
    expect(badOriginStatus).toBe(403);

    // 2. Same ticket works with omitted Origin (Electron / native mobile client)
    const clientWs = new WebSocket(`ws://127.0.0.1:${port}/api/server/srv-1/tcp-tunnel?ticket=${t1}`);
    await new Promise<void>((resolve, reject) => {
      clientWs.once('open', () => resolve());
      clientWs.once('error', reject);
    });
    clientWs.close();

    // 3. Replaying t1 is rejected 401
    const replayStatus = await new Promise<number | undefined>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/server/srv-1/tcp-tunnel?ticket=${t1}`);
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
      ws.on('error', () => {});
    });
    expect(replayStatus).toBe(401);

    // 4. Disabling user after ticket issuance rejects WS upgrade 401
    const t2 = await issueTicket();
    store.users.get('u-owner')!.status = 'disabled';
    const disabledStatus = await new Promise<number | undefined>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/server/srv-1/tcp-tunnel?ticket=${t2}`);
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
      ws.on('error', () => {});
    });
    expect(disabledStatus).toBe(401);
  });

  it('multiplexes concurrent TCP streams end-to-end across WsBridge and daemon relay, enforces 64-stream limit, and evicts on disable/disconnect', async () => {
    const echoServer = net.createServer((socket) => {
      socket.on('data', (chunk) => {
        socket.write(Buffer.concat([Buffer.from('SRV:'), chunk]));
      });
    });
    await new Promise<void>((resolve) => echoServer.listen(0, '127.0.0.1', resolve));
    const targetPort = (echoServer.address() as net.AddressInfo).port;
    cleanups.push(async () => {
      await new Promise<void>((resolve) => echoServer.close(() => resolve()));
    });

    const { app, port, serverToken, store } = await startTestServer();
    const daemonWs = await connectDaemonWs(port, 'srv-1', serverToken, cleanups);
    const daemonRelayLink = {
      trySendBinary: (buf: Buffer) => {
        if (daemonWs.readyState !== WebSocket.OPEN) return false;
        daemonWs.send(buf);
        return true;
      },
      getWsBufferedAmount: () => daemonWs.bufferedAmount,
    };
    daemonWs.on('message', (data, isBinary) => {
      if (!isBinary) return;
      handleTcpTunnelBinaryFrame(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer), daemonRelayLink);
    });
    cleanups.push(() => {
      cleanupTcpTunnelsForLink(daemonRelayLink);
      daemonWs.terminate();
    });

    const res = await app.request('/api/server/srv-1/tcp-tunnel/ticket', {
      method: 'POST',
      headers: authHeaders('u-owner'),
      body: JSON.stringify({ port: targetPort }),
    });
    const { ticket } = (await res.json()) as { ticket: string };

    const clientWs = new WebSocket(`ws://127.0.0.1:${port}/api/server/srv-1/tcp-tunnel?ticket=${ticket}`);
    const received: ParsedClientTcpTunnelFrame[] = [];
    const waiters: Array<(f: ParsedClientTcpTunnelFrame) => void> = [];
    clientWs.on('message', (data) => {
      const parsed = parseClientTcpTunnelFrame(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
      if (!parsed) return;
      received.push(parsed);
      for (const w of [...waiters]) w(parsed);
    });
    await new Promise<void>((resolve, reject) => {
      clientWs.once('open', () => resolve());
      clientWs.once('error', reject);
    });
    cleanups.push(() => { clientWs.terminate(); });

    const waitFor = (pred: (f: ParsedClientTcpTunnelFrame) => boolean) =>
      new Promise<ParsedClientTcpTunnelFrame>((resolve, reject) => {
        const hit = received.find(pred);
        if (hit) { resolve(hit); return; }
        const t = setTimeout(() => reject(new Error('timeout waiting for client tunnel frame')), 3000);
        const cb = (f: ParsedClientTcpTunnelFrame) => {
          if (!pred(f)) return;
          clearTimeout(t);
          const idx = waiters.indexOf(cb);
          if (idx >= 0) waiters.splice(idx, 1);
          resolve(f);
        };
        waiters.push(cb);
      });

    // Two concurrent TCP connections over one WS tunnel
    clientWs.send(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.OPEN));
    clientWs.send(packClientTcpTunnelFrame(2, TCP_TUNNEL_OP.OPEN));
    clientWs.send(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.DATA, Buffer.from('one')));
    clientWs.send(packClientTcpTunnelFrame(2, TCP_TUNNEL_OP.DATA, Buffer.from('two')));

    const r1 = await waitFor((f) => f.connId === 1 && f.op === TCP_TUNNEL_OP.DATA);
    const r2 = await waitFor((f) => f.connId === 2 && f.op === TCP_TUNNEL_OP.DATA);
    expect(Buffer.from(r1.payload).toString('utf8')).toBe('SRV:one');
    expect(Buffer.from(r2.payload).toString('utf8')).toBe('SRV:two');

    // Fill up to 64 concurrent streams; 65th gets immediate CLOSE without hurting streams 1..64
    for (let id = 3; id <= TCP_TUNNEL_LIMITS.MAX_STREAMS_PER_SESSION; id++) {
      clientWs.send(packClientTcpTunnelFrame(id, TCP_TUNNEL_OP.OPEN));
    }
    clientWs.send(packClientTcpTunnelFrame(65, TCP_TUNNEL_OP.OPEN));
    const denied65 = await waitFor((f) => f.connId === 65 && f.op === TCP_TUNNEL_OP.CLOSE);
    expect(denied65.connId).toBe(65);
    expect(WsBridge.get('srv-1').getActiveTcpTunnelStreamCount()).toBe(64);

    // Disabling user immediately closes live tunnel WS via closeConnectionsOfInactiveUsers
    store.users.get('u-owner')!.status = 'disabled';
    const closePromise = new Promise<number>((resolve) => {
      clientWs.once('close', (code) => resolve(code));
    });
    await closeConnectionsOfInactiveUsers(store.db);
    expect(await closePromise).toBe(ACCOUNT_WS_CLOSE_CODE);
    expect(WsBridge.get('srv-1').getActiveTcpTunnelSessionCount()).toBe(0);
    expect(WsBridge.get('srv-1').getActiveTcpTunnelStreamCount()).toBe(0);
  });

  it('evicts live tunnel WS immediately when sessions_valid_after advances', async () => {
    const { app, port, serverToken, store } = await startTestServer();
    const daemonWs = await connectDaemonWs(port, 'srv-1', serverToken, cleanups);
    cleanups.push(() => { daemonWs.terminate(); });

    const res = await app.request('/api/server/srv-1/tcp-tunnel/ticket', {
      method: 'POST',
      headers: authHeaders('u-owner'),
      body: JSON.stringify({ port: 3000 }),
    });
    const { ticket } = (await res.json()) as { ticket: string };

    const clientWs = new WebSocket(`ws://127.0.0.1:${port}/api/server/srv-1/tcp-tunnel?ticket=${ticket}`);
    await new Promise<void>((resolve, reject) => {
      clientWs.once('open', () => resolve());
      clientWs.once('error', reject);
    });
    cleanups.push(() => { clientWs.terminate(); });

    const closePromise = new Promise<number>((resolve) => {
      clientWs.once('close', (code) => resolve(code));
    });
    const nextEpoch = Date.now() + 10_000;
    store.users.get('u-owner')!.sessions_valid_after = nextEpoch;
    await closeConnectionsOfInactiveUsers(store.db);
    expect(await closePromise).toBe(ACCOUNT_WS_CLOSE_CODE);
  });
});
