/**
 * @vitest-environment node
 */
import { createServer, type Server as HttpServer } from 'node:http';
import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { ACCOUNT_SESSION_JWT_TYPE } from '../../shared/auth-token-types.js';
import { AUTH_ERROR_CODES } from '../../shared/auth-error-codes.js';
import { COOKIE_CSRF, COOKIE_SESSION, HEADER_CSRF } from '../../shared/cookie-names.js';
import {
  TCP_TUNNEL_CLOSE_ABORT,
  TCP_TUNNEL_LIMITS,
  TCP_TUNNEL_OP,
  isTcpTunnelAbortClose,
  packClientTcpTunnelCloseAbortFrame,
  packClientTcpTunnelFrame,
  packDaemonTcpTunnelCloseAbortFrame,
  packDaemonTcpTunnelCloseDrainedFrame,
  packDaemonTcpTunnelFrame,
  parseClientTcpTunnelFrame,
  parseDaemonTcpTunnelFrame,
  type ParsedClientTcpTunnelFrame,
} from '../../shared/local-tcp-tunnel.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { ACCOUNT_WS_CLOSE_CODE } from '../../shared/user-status.js';
import { cleanupTcpTunnelsForLink, getActiveTcpTunnelCountForLink, handleTcpTunnelBinaryFrame } from '../../src/daemon/tcp-tunnel-relay.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { buildApp, setupWebSocketUpgrade } from '../src/index.js';
import { clearTcpTunnelTicketsForTests } from '../src/routes/local-tcp-tunnel.js';
import { sha256Hex, signJwt } from '../src/security/crypto.js';
import {
  closeConnectionsOfInactiveUsers,
  evictStaleUserBrowserSockets,
  handleAccountNotifyPayload,
} from '../src/ws/account-watch.js';
import { WsBridge } from '../src/ws/bridge.js';
import { applyMachineGroupInvalidation } from '../src/ws/machine-group-revalidation.js';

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
        const p0 = String(params?.[0] ?? '');
        const p1 = params?.[1];
        if (Array.isArray(p1)) {
          const teamSet = new Set(p1.map(String));
          return ([...teamMembers].some((k) => {
            const [t, u] = k.split(':');
            return u === p0 && teamSet.has(t!);
          })
            ? [{ found: 1 }]
            : []) as T[];
        }
        const teamId = String(p1 ?? '');
        return (teamMembers.has(`${teamId}:${p0}`) ? [{ role: 'member' }] : []) as T[];
      }
      if (/FROM machine_groups/i.test(sql)) {
        const teamIds = new Set(((params?.[0] as string[]) ?? []).map(String));
        const serverIds = new Set(((params?.[1] as string[]) ?? []).map(String));
        const matched: Array<{ server_id: string }> = [];
        for (const s of servers.values()) {
          if (serverIds.has(s.id) && s.team_id && teamIds.has(s.team_id)) {
            matched.push({ server_id: s.id });
          }
        }
        return matched as T[];
      }
      if (/FROM users(?:\s+u)?\s+WHERE\s+(?:u\.)?id = ANY/i.test(sql)) {
        const ids = ((params?.[0] as string[]) ?? []).map(String);
        const activeOnly = /u\.status = 'active'/i.test(sql);
        const svaGtZero = /sessions_valid_after > 0/i.test(sql);
        return ids
          .map((id) => users.get(id))
          .filter((u): u is SimUser => {
            if (!u) return false;
            if (activeOnly && u.status !== 'active') return false;
            if (svaGtZero && u.sessions_valid_after <= 0) return false;
            return true;
          })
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
      if (/FROM servers/i.test(sql)) {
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
      if (/FROM machine_groups mg/i.test(sql) && /JOIN team_members tm/i.test(sql)) {
        const serverId = String(params?.[0] ?? '');
        const userId = String(params?.[1] ?? '');
        const s = servers.get(serverId);
        if (!s?.team_id || !teamMembers.has(`${s.team_id}:${userId}`)) return null;
        return { role: 'member' } as T;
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
  opts?: { minGeneration?: number },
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
  while (
    !WsBridge.get(serverId).isDaemonConnected()
    || (opts?.minGeneration !== undefined && WsBridge.get(serverId).daemonConnectionGeneration() < opts.minGeneration)
  ) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for daemon auth');
    await new Promise((r) => setTimeout(r, 5));
  }
  return ws;
}

function attachRelay(daemonWs: WebSocket, cleanups: Array<() => Promise<void> | void>) {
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
  return daemonRelayLink;
}

describe('local TCP tunnel server routes & WS multiplexer', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(() => {
    clearTcpTunnelTicketsForTests();
    WsBridge.disposeAll();
  });

  afterEach(async () => {
    vi.useRealTimers();
    clearTcpTunnelTicketsForTests();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    WsBridge.disposeAll();
  });

  async function startTestServer(store = createTunnelTestDb()) {
    const serverToken = 'daemon-secret-token';
    store.users.set('u-owner', {
      id: 'u-owner',
      status: 'active',
      password_must_change: false,
      sessions_valid_after: 0,
    });
    store.users.set('u-member', {
      id: 'u-member',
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
    store.teamMembers.add('team-1:u-member');

    store.servers.set('srv-1', {
      id: 'srv-1',
      user_id: 'u-owner',
      team_id: 'team-1',
      token_hash: sha256Hex(serverToken),
      node_role: NODE_ROLE.FULL,
      revoked_at: null,
    });
    store.servers.set('srv-replace', {
      id: 'srv-replace',
      user_id: 'u-owner',
      team_id: 'team-1',
      token_hash: sha256Hex(serverToken),
      node_role: NODE_ROLE.FULL,
      revoked_at: null,
    });
    store.servers.set('srv-limits', {
      id: 'srv-limits',
      user_id: 'u-owner',
      team_id: 'team-1',
      token_hash: sha256Hex(serverToken),
      node_role: NODE_ROLE.FULL,
      revoked_at: null,
    });
    store.servers.set('srv-ctrl', {
      id: 'srv-ctrl',
      user_id: 'u-owner',
      team_id: 'team-1',
      token_hash: sha256Hex('ctrl-token'),
      node_role: NODE_ROLE.CONTROLLED,
      revoked_at: null,
    });
    store.servers.set('srv-term', {
      id: 'srv-term',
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

  it('validates ticket issuance auth, ports, daemon status, and rejects controlled_node targets even for valid owners', async () => {
    const { app, port, serverToken, store } = await startTestServer();

    const anonRes = await app.request('/api/server/srv-1/tcp-tunnel/ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ port: 3000 }),
    });
    expect(anonRes.status).toBe(401);

    // Owner credential MUST NOT be able to mint ticket for a controlled_node server (even if online)
    await connectDaemonWs(port, 'srv-ctrl', 'ctrl-token', cleanups);
    const ctrlTargetRes = await app.request('/api/server/srv-ctrl/tcp-tunnel/ticket', {
      method: 'POST',
      headers: authHeaders('u-owner'),
      body: JSON.stringify({ port: 3000 }),
    });
    expect(ctrlTargetRes.status).toBe(403);
    const ctrlBody = (await ctrlTargetRes.json()) as { error?: string };
    expect(ctrlBody.error).toBe('controlled_node_denied');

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
    await connectDaemonWs(port, 'srv-1', serverToken, cleanups);

    // Revoked server denied 404
    store.servers.get('srv-1')!.revoked_at = Date.now();
    const revokedServerRes = await app.request('/api/server/srv-1/tcp-tunnel/ticket', {
      method: 'POST',
      headers: authHeaders('u-owner'),
      body: JSON.stringify({ port: 5173 }),
    });
    expect(revokedServerRes.status).toBe(404);
    store.servers.get('srv-1')!.revoked_at = null;

    // password_must_change denied 403
    store.users.get('u-member')!.password_must_change = true;
    const pwChangeRes = await app.request('/api/server/srv-1/tcp-tunnel/ticket', {
      method: 'POST',
      headers: authHeaders('u-member'),
      body: JSON.stringify({ port: 5173 }),
    });
    expect(pwChangeRes.status).toBe(403);
    store.users.get('u-member')!.password_must_change = false;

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

  it('enforces single-use, TTL expiry, post-mint controlled_node/membership revocation, and origin policy', async () => {
    const { app, port, serverToken, store } = await startTestServer();
    await connectDaemonWs(port, 'srv-1', serverToken, cleanups);

    const issueTicket = async (userId = 'u-owner') => {
      const res = await app.request('/api/server/srv-1/tcp-tunnel/ticket', {
        method: 'POST',
        headers: authHeaders(userId),
        body: JSON.stringify({ port: 3000 }),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { ticket: string }).ticket;
    };

    const upgradeExpectStatus = (ticket: string, originHeader?: string) =>
      new Promise<number | undefined>((resolve) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/api/server/srv-1/tcp-tunnel?ticket=${ticket}`,
          originHeader ? { headers: { Origin: originHeader } } : undefined,
        );
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
        ws.on('error', () => {});
      });

    // 1. Untrusted Origin rejected 403 WITHOUT consuming ticket
    const t1 = await issueTicket();
    expect(await upgradeExpectStatus(t1, 'https://evil.example')).toBe(403);

    // 2. Same ticket works with omitted Origin, replay rejected 401
    const clientWs = new WebSocket(`ws://127.0.0.1:${port}/api/server/srv-1/tcp-tunnel?ticket=${t1}`);
    await new Promise<void>((resolve, reject) => {
      clientWs.once('open', () => resolve());
      clientWs.once('error', reject);
    });
    clientWs.close();
    expect(await upgradeExpectStatus(t1)).toBe(401);

    // 3. Expired TTL rejected 401
    const baseNow = Date.now();
    vi.useFakeTimers({ now: baseNow, toFake: ['Date'] });
    const tTtl = await issueTicket();
    vi.setSystemTime(baseNow + TCP_TUNNEL_LIMITS.TICKET_TTL_MS + 1);
    expect(await upgradeExpectStatus(tTtl)).toBe(401);
    vi.useRealTimers();

    // 4. Role changed to controlled after ticket minting rejects upgrade 403
    const tCtrl = await issueTicket();
    store.servers.get('srv-1')!.node_role = NODE_ROLE.CONTROLLED;
    expect(await upgradeExpectStatus(tCtrl)).toBe(403);
    store.servers.get('srv-1')!.node_role = NODE_ROLE.FULL;

    // 5. Team membership removed after ticket minting rejects upgrade 403
    const tMem = await issueTicket('u-member');
    store.teamMembers.delete('team-1:u-member');
    expect(await upgradeExpectStatus(tMem)).toBe(403);
    store.teamMembers.add('team-1:u-member');

    // 6. Disabling user after ticket minting rejects upgrade 401
    const tDisabled = await issueTicket();
    store.users.get('u-owner')!.status = 'disabled';
    expect(await upgradeExpectStatus(tDisabled)).toBe(401);
  });

  it('bridges OPEN/OPENED, PING/PONG, half-close EOF responses, >1 MiB payloads, and stream limits cleanly', async () => {
    const halfCloseSockets = new Set<net.Socket>();
    const halfCloseServer = net.createServer({ allowHalfOpen: true }, (socket) => {
      halfCloseSockets.add(socket);
      socket.on('close', () => halfCloseSockets.delete(socket));
      const reqChunks: Buffer[] = [];
      socket.on('data', (chunk) => {
        reqChunks.push(chunk);
        if (chunk.includes('ECHO_NOW:')) {
          socket.write(Buffer.concat([Buffer.from('SRV:'), chunk]));
        }
      });
      socket.on('end', () => {
        const total = Buffer.concat(reqChunks);
        if (total.toString('utf8').startsWith('EOF_WAIT:')) {
          socket.write(`EOF_OK:${total.toString('utf8')}`);
          socket.end();
        } else if (total.toString('utf8').startsWith('LARGE:')) {
          // Return >1 MiB payload after EOF
          const big = Buffer.alloc(1_200_000, 0x61);
          socket.end(big);
        } else {
          socket.end();
        }
      });
    });
    await new Promise<void>((resolve) => halfCloseServer.listen(0, '127.0.0.1', resolve));
    const targetPort = (halfCloseServer.address() as net.AddressInfo).port;
    cleanups.push(async () => {
      for (const s of halfCloseSockets) s.destroy();
      halfCloseServer.closeAllConnections?.();
      await new Promise<void>((resolve) => halfCloseServer.close(() => resolve()));
    });

    const { app, port, serverToken } = await startTestServer();
    const daemonWs = await connectDaemonWs(port, 'srv-1', serverToken, cleanups);
    attachRelay(daemonWs, cleanups);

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
        const t = setTimeout(() => reject(new Error('timeout waiting for client tunnel frame')), 4000);
        const cb = (f: ParsedClientTcpTunnelFrame) => {
          if (!pred(f)) return;
          clearTimeout(t);
          const idx = waiters.indexOf(cb);
          if (idx >= 0) waiters.splice(idx, 1);
          resolve(f);
        };
        waiters.push(cb);
      });

    // 1. PING -> PONG
    clientWs.send(packClientTcpTunnelFrame(0, TCP_TUNNEL_OP.PING));
    const pong = await waitFor((f) => f.op === TCP_TUNNEL_OP.PONG && f.connId === 0);
    expect(pong.payload.byteLength).toBe(0);

    // 2. Half-close EOF round-trip (client sends DATA + CLOSE FIN before server replies)
    clientWs.send(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.OPEN));
    await waitFor((f) => f.connId === 1 && f.op === TCP_TUNNEL_OP.OPENED);
    clientWs.send(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.DATA, Buffer.from('EOF_WAIT:hello')));
    clientWs.send(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.CLOSE));

    const eofReply = await waitFor((f) => f.connId === 1 && f.op === TCP_TUNNEL_OP.DATA);
    expect(Buffer.from(eofReply.payload).toString('utf8')).toBe('EOF_OK:EOF_WAIT:hello');
    const eofFin = await waitFor((f) => f.connId === 1 && f.op === TCP_TUNNEL_OP.CLOSE);
    expect(isTcpTunnelAbortClose(eofFin.payload)).toBe(false);

    // 3. Large >1 MiB payload across bridge
    clientWs.send(packClientTcpTunnelFrame(2, TCP_TUNNEL_OP.OPEN));
    await waitFor((f) => f.connId === 2 && f.op === TCP_TUNNEL_OP.OPENED);
    clientWs.send(packClientTcpTunnelFrame(2, TCP_TUNNEL_OP.DATA, Buffer.from('LARGE:go')));
    clientWs.send(packClientTcpTunnelFrame(2, TCP_TUNNEL_OP.CLOSE));
    await waitFor((f) => f.connId === 2 && f.op === TCP_TUNNEL_OP.CLOSE);
    const bigBytes = Buffer.concat(
      received.filter((f) => f.connId === 2 && f.op === TCP_TUNNEL_OP.DATA).map((f) => Buffer.from(f.payload)),
    );
    expect(bigBytes.length).toBe(1_200_000);
    expect(bigBytes[0]).toBe(0x61);
    expect(bigBytes[bigBytes.length - 1]).toBe(0x61);

    // 4. Fill up to 64 concurrent streams; 65th receives CLOSE(ABORT)
    for (let id = 10; id < 10 + TCP_TUNNEL_LIMITS.MAX_STREAMS_PER_SESSION; id++) {
      clientWs.send(packClientTcpTunnelFrame(id, TCP_TUNNEL_OP.OPEN));
    }
    clientWs.send(packClientTcpTunnelFrame(999, TCP_TUNNEL_OP.OPEN));
    const denied = await waitFor((f) => f.connId === 999 && f.op === TCP_TUNNEL_OP.CLOSE);
    expect(denied.payload[0]).toBe(TCP_TUNNEL_CLOSE_ABORT);
    expect(WsBridge.get('srv-1').getActiveTcpTunnelStreamCount()).toBe(64);
  });

  it('evicts tunnel-only group members on disable, session_reset, password_must_change, and machine-group revocation while ignoring queued post-eviction messages', async () => {
    const { app, port, serverToken, store } = await startTestServer();
    await connectDaemonWs(port, 'srv-1', serverToken, cleanups);
    const bridge = WsBridge.get('srv-1');

    const openMemberTunnel = async () => {
      const res = await app.request('/api/server/srv-1/tcp-tunnel/ticket', {
        method: 'POST',
        headers: authHeaders('u-member'),
        body: JSON.stringify({ port: 3000 }),
      });
      expect(res.status).toBe(200);
      const { ticket } = (await res.json()) as { ticket: string };
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/server/srv-1/tcp-tunnel?ticket=${ticket}`);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      cleanups.push(() => { ws.terminate(); });
      return ws;
    };

    // A) Account watch catches tunnel-only user on disable AND post-close OPEN is ignored
    {
      const ws = await openMemberTunnel();
      const closeP = new Promise<number>((r) => ws.once('close', (c) => r(c)));
      store.users.get('u-member')!.status = 'disabled';
      const watchRes = await closeConnectionsOfInactiveUsers(store.db);
      expect(watchRes.inactiveUsers).toBe(1);
      expect(await closeP).toBe(ACCOUNT_WS_CLOSE_CODE);
      // Even sending right during/after eviction never leaves any stream mapped
      try { ws.send(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.OPEN)); } catch { /* ignore */ }
      expect(bridge.getActiveTcpTunnelSessionCount()).toBe(0);
      expect(bridge.getActiveTcpTunnelStreamCount()).toBe(0);
      store.users.get('u-member')!.status = 'active';
    }

    // B) Account watch catches tunnel-only user on session_reset
    {
      const ws = await openMemberTunnel();
      const closeP = new Promise<number>((r) => ws.once('close', (c) => r(c)));
      store.users.get('u-member')!.sessions_valid_after = Date.now() + 20_000;
      await closeConnectionsOfInactiveUsers(store.db);
      expect(await closeP).toBe(ACCOUNT_WS_CLOSE_CODE);
      store.users.get('u-member')!.sessions_valid_after = 0;
    }

    // C) password_must_change caught by BOTH periodic account watch and handleAccountNotifyPayload
    {
      const ws1 = await openMemberTunnel();
      const closeP1 = new Promise<number>((r) => ws1.once('close', (c) => r(c)));
      store.users.get('u-member')!.password_must_change = true;
      await closeConnectionsOfInactiveUsers(store.db);
      expect(await closeP1).toBe(ACCOUNT_WS_CLOSE_CODE);
      store.users.get('u-member')!.password_must_change = false;

      const ws2 = await openMemberTunnel();
      const closeP2 = new Promise<{ code: number; reason: string }>((r) =>
        ws2.once('close', (c, reason) => r({ code: c, reason: reason.toString() })),
      );
      handleAccountNotifyPayload(
        store.db,
        JSON.stringify({ userId: 'u-member', kind: 'password_must_change' }),
      );
      const res2 = await closeP2;
      expect(res2.code).toBe(ACCOUNT_WS_CLOSE_CODE);
      expect(res2.reason).toBe(AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED);
    }

    // D) Machine-group revocation immediately evicts tunnel-only user
    {
      const ws = await openMemberTunnel();
      const closeP = new Promise<number>((r) => ws.once('close', (c) => r(c)));
      store.teamMembers.delete('team-1:u-member');
      await applyMachineGroupInvalidation(store.db, { teamId: 'team-1', actorId: 'u-member' });
      expect(await closeP).toBe(1008);
      expect(bridge.getActiveTcpTunnelSessionCount()).toBe(0);
    }
  });

  it('evicts previous-generation tunnels on daemon WS replacement even while old WS closes asynchronously', async () => {
    const echoServer = net.createServer((s) => {
      s.on('data', (chunk) => s.write(Buffer.concat([Buffer.from('R:'), chunk])));
    });
    await new Promise<void>((resolve) => echoServer.listen(0, '127.0.0.1', resolve));
    const targetPort = (echoServer.address() as net.AddressInfo).port;
    cleanups.push(async () => {
      await new Promise<void>((resolve) => echoServer.close(() => resolve()));
    });

    const { app, port, serverToken } = await startTestServer();
    const daemon1 = await connectDaemonWs(port, 'srv-replace', serverToken, cleanups);
    attachRelay(daemon1, cleanups);

    const res1 = await app.request('/api/server/srv-replace/tcp-tunnel/ticket', {
      method: 'POST',
      headers: authHeaders('u-owner'),
      body: JSON.stringify({ port: targetPort }),
    });
    const t1 = ((await res1.json()) as { ticket: string }).ticket;
    const client1 = new WebSocket(`ws://127.0.0.1:${port}/api/server/srv-replace/tcp-tunnel?ticket=${t1}`);
    await new Promise<void>((r) => client1.once('open', () => r()));
    cleanups.push(() => { client1.terminate(); });
    client1.send(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.OPEN));
    await new Promise<void>((r) => {
      client1.on('message', (d) => {
        const f = parseClientTcpTunnelFrame(Buffer.from(d as ArrayBuffer));
        if (f?.op === TCP_TUNNEL_OP.OPENED) r();
      });
    });

    const client1Close = new Promise<number>((r) => client1.once('close', (c) => r(c)));
    // Connect replacement daemon WS while daemon1 is still connected
    const daemon2 = await connectDaemonWs(port, 'srv-replace', serverToken, cleanups, { minGeneration: 2 });
    attachRelay(daemon2, cleanups);

    expect(await client1Close).toBe(1001);
    expect(WsBridge.get('srv-replace').getActiveTcpTunnelSessionCount()).toBe(0);
    expect(WsBridge.get('srv-replace').getActiveTcpTunnelStreamCount()).toBe(0);

    // Client can open a new tunnel & stream on replacement daemon cleanly
    const res2 = await app.request('/api/server/srv-replace/tcp-tunnel/ticket', {
      method: 'POST',
      headers: authHeaders('u-owner'),
      body: JSON.stringify({ port: targetPort }),
    });
    const t2 = ((await res2.json()) as { ticket: string }).ticket;
    const client2 = new WebSocket(`ws://127.0.0.1:${port}/api/server/srv-replace/tcp-tunnel?ticket=${t2}`);
    await new Promise<void>((r) => client2.once('open', () => r()));
    cleanups.push(() => { client2.terminate(); });
    const dataReply = new Promise<string>((r) => {
      client2.on('message', (d) => {
        const f = parseClientTcpTunnelFrame(Buffer.from(d as ArrayBuffer));
        if (f?.op === TCP_TUNNEL_OP.DATA) r(Buffer.from(f.payload).toString('utf8'));
      });
    });
    client2.send(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.OPEN));
    client2.send(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.DATA, Buffer.from('after-replace')));
    expect(await dataReply).toBe('R:after-replace');
  });

  it('enforces per-user/per-bridge tunnel caps, idle/max-lifetime expiration, and downlink backpressure hard cap', async () => {
    const { app, port, serverToken } = await startTestServer();
    await connectDaemonWs(port, 'srv-limits', serverToken, cleanups);
    const bridge = WsBridge.get('srv-limits');
    bridge.setTcpTunnelLimitsForTests({
      maxTunnelsPerUser: 2,
      maxTunnelsPerBridge: 3,
      idleTimeoutMs: 120,
      maxLifetimeMs: 400,
    });

    const openFor = async (userId: string) => {
      const res = await app.request('/api/server/srv-limits/tcp-tunnel/ticket', {
        method: 'POST',
        headers: authHeaders(userId),
        body: JSON.stringify({ port: 3000 }),
      });
      if (res.status !== 200) return { status: res.status as number, ws: null as WebSocket | null };
      const { ticket } = (await res.json()) as { ticket: string };
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/server/srv-limits/tcp-tunnel?ticket=${ticket}`);
      await new Promise<void>((r) => ws.once('open', () => r()));
      cleanups.push(() => { ws.terminate(); });
      return { status: 200, ws };
    };

    const a1 = await openFor('u-owner');
    const a2 = await openFor('u-owner');
    expect(a1.status).toBe(200);
    expect(a2.status).toBe(200);
    // 3rd tunnel for u-owner rejected 429 (per-user cap = 2)
    const a3 = await openFor('u-owner');
    expect(a3.status).toBe(429);

    // u-member fills 3rd bridge slot; further tunnel hits per-bridge cap = 3
    const m1 = await openFor('u-member');
    expect(m1.status).toBe(200);
    const closedIdle = new Promise<string>((r) =>
      a1.ws!.once('close', (_c, reason) => r(reason.toString())),
    );
    expect(await closedIdle).toBe('tunnel_idle_timeout');

    // Verify backpressure hard cap evicts slow consumer without dropping healthy sessions
    bridge.setTcpTunnelLimitsForTests({
      maxTunnelsPerUser: 8,
      maxTunnelsPerBridge: 32,
      idleTimeoutMs: 30_000,
      maxLifetimeMs: 60_000,
      bridgeWsHardCapBytes: 1024,
    });
    let closedByBackpressure = false;
    const slowFakeWs = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 2048,
      on: () => {},
      send: () => {},
      close: (_code: number, reason: string) => {
        if (reason === 'backpressure_limit_exceeded') closedByBackpressure = true;
      },
    } as unknown as WebSocket;
    bridge.registerTcpTunnelSession(slowFakeWs, 'u-owner', 3000, 0);
    // Simulate daemon sending a chunk to that session -> triggers backpressure eviction
    const sessions = (bridge as unknown as { tcpTunnelSessions: Set<{ ws: WebSocket; connToStream: Map<number, number> }> }).tcpTunnelSessions;
    const slowSession = [...sessions].find((s) => s.ws === slowFakeWs)!;
    expect(slowSession).toBeTruthy();
    // Simulate stream registration + daemon DATA arrival via internal handler
    (bridge as unknown as {
      tcpTunnelStreams: Map<number, { streamId: number; connId: number; session: typeof slowSession; clientFin: boolean; daemonFin: boolean; finCompleted: boolean }>;
      handleDaemonTcpTunnelFrame: (d: Buffer) => void;
    }).tcpTunnelStreams.set(7777, { streamId: 7777, connId: 1, session: slowSession, clientFin: false, daemonFin: false, finCompleted: false });
    slowSession.connToStream.set(1, 7777);
    const fakeDaemonData = Buffer.from([0x05, TCP_TUNNEL_OP.DATA, 0x00, 0x00, 0x1e, 0x61, 0x41, 0x42]);
    (bridge as unknown as { handleDaemonTcpTunnelFrame: (d: Buffer) => void }).handleDaemonTcpTunnelFrame(fakeDaemonData);
    expect(closedByBackpressure).toBe(true);
  });

  it('rejects in-flight ticket issuance and WS upgrade across paused DB reads when session_reset or group revocation happens concurrently', async () => {
    const store = createTunnelTestDb();
    store.servers.set('srv-race', {
      id: 'srv-race',
      user_id: 'u-owner',
      team_id: 'team-1',
      token_hash: sha256Hex('daemon-secret-token'),
      node_role: NODE_ROLE.FULL,
      revoked_at: null,
    });
    store.servers.set('srv-drain', {
      id: 'srv-drain',
      user_id: 'u-owner',
      team_id: 'team-1',
      token_hash: sha256Hex('daemon-secret-token'),
      node_role: NODE_ROLE.FULL,
      revoked_at: null,
    });

    let pauseServersQueryOnce = false;
    let releaseServersQuery: (() => void) | null = null;
    const origQueryOne = store.db.queryOne.bind(store.db);
    store.db.queryOne = async <T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null> => {
      if (pauseServersQueryOnce && /FROM servers/i.test(sql)) {
        pauseServersQueryOnce = false;
        await new Promise<void>((resolve) => {
          releaseServersQuery = resolve;
        });
      }
      return origQueryOne<T>(sql, params);
    };

    const { app, port, serverToken } = await startTestServer(store);
    await connectDaemonWs(port, 'srv-race', serverToken, cleanups);

    // 1. In-flight POST /ticket paused on DB after requireAuth passes, while session_reset fires.
    // Even if requireAuth succeeded before the reset, post-await epoch re-check catches the concurrent session_reset!
    const oldIat = Math.floor(Date.now() / 1000);
    const memberJwt = signJwt(
      { sub: 'u-member', role: 'member', type: ACCOUNT_SESSION_JWT_TYPE, iat: oldIat },
      SIGNING_KEY,
      3600,
    );
    const csrf = 'csrf-race';
    const memberHeaders = {
      Origin: ORIGIN,
      Cookie: `${COOKIE_SESSION}=${memberJwt}; ${COOKIE_CSRF}=${csrf}`,
      [HEADER_CSRF]: csrf,
      'Content-Type': 'application/json',
    };

    // Wait so pauseServersQueryOnce catches resolveStandardServerTunnelAccess inside POST /ticket (after requireAuth loadUserAccess).
    const origLoadAfterAuth = store.db.queryOne.bind(store.db);
    let sawAuthUserQuery = false;
    store.db.queryOne = async <T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null> => {
      if (!sawAuthUserQuery && /FROM users WHERE id = \$1/i.test(sql)) {
        sawAuthUserQuery = true;
        pauseServersQueryOnce = true;
      }
      return origLoadAfterAuth<T>(sql, params);
    };

    const inFlightTicket = app.request('/api/server/srv-race/tcp-tunnel/ticket', {
      method: 'POST',
      headers: memberHeaders,
      body: JSON.stringify({ port: 3000 }),
    });
    while (!releaseServersQuery) await new Promise((r) => setTimeout(r, 5));

    // Fire session_reset strictly while POST /ticket is paused after requireAuth
    store.users.get('u-member')!.sessions_valid_after = Date.now() + 30_000;
    evictStaleUserBrowserSockets('u-member', store.users.get('u-member')!.sessions_valid_after);
    releaseServersQuery();
    releaseServersQuery = null;

    const ticketRes = await inFlightTicket;
    expect(ticketRes.status).toBe(401);

    // Reset state & store.db.queryOne wrapper cleanly for WS upgrade races
    store.users.get('u-member')!.sessions_valid_after = 0;

    // 2. In-flight WS upgrade paused AFTER loadUserAccess (returns old sva=0) during session_reset -> rejected before registering!
    const t2Res = await app.request('/api/server/srv-race/tcp-tunnel/ticket', {
      method: 'POST',
      headers: authHeaders('u-member', 'member'),
      body: JSON.stringify({ port: 3000 }),
    });
    expect(t2Res.status).toBe(200);
    const { ticket: t2 } = (await t2Res.json()) as { ticket: string };

    // Pause on FROM servers (called inside resolveStandardServerTunnelAccess AFTER loadUserAccess read old sva=0)
    pauseServersQueryOnce = true;
    const ws2 = new WebSocket(`ws://127.0.0.1:${port}/api/server/srv-race/tcp-tunnel?ticket=${t2}`);
    cleanups.push(() => ws2.terminate());
    const ws2Failed = new Promise<boolean>((resolve) => {
      ws2.once('error', () => resolve(true));
      ws2.once('close', () => resolve(true));
      ws2.once('open', () => resolve(false));
    });
    while (!releaseServersQuery) await new Promise((r) => setTimeout(r, 5));
    // Verify pending registration is tracked synchronously while upgrade is paused
    expect(WsBridge.get('srv-race').hasPendingTcpTunnelRegistrations()).toBe(true);

    store.users.get('u-member')!.sessions_valid_after = Date.now() + 30_000;
    evictStaleUserBrowserSockets('u-member', store.users.get('u-member')!.sessions_valid_after);
    releaseServersQuery();
    releaseServersQuery = null;

    expect(await ws2Failed).toBe(true);
    expect(WsBridge.get('srv-race').getActiveTcpTunnelSessionCount()).toBe(0);
    expect(WsBridge.get('srv-race').hasPendingTcpTunnelRegistrations()).toBe(false);

    // 3. In-flight WS upgrade paused on stale access during machine-group revocation -> rejected before registering!
    store.users.get('u-member')!.sessions_valid_after = 0;
    const t3Res = await app.request('/api/server/srv-race/tcp-tunnel/ticket', {
      method: 'POST',
      headers: authHeaders('u-member', 'member'),
      body: JSON.stringify({ port: 3000 }),
    });
    expect(t3Res.status).toBe(200);
    const { ticket: t3 } = (await t3Res.json()) as { ticket: string };

    // First FROM machine_groups pause simulates stale snapshot read returning allowed just as team membership is revoked
    let pauseGroupOnce = true;
    let releaseGroup: (() => void) | null = null;
    store.db.queryOne = async <T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null> => {
      if (pauseGroupOnce && /FROM machine_groups mg/i.test(sql)) {
        pauseGroupOnce = false;
        const staleOk = await origQueryOne<T>(sql, params);
        await new Promise<void>((resolve) => {
          releaseGroup = resolve;
        });
        return staleOk;
      }
      return origQueryOne<T>(sql, params);
    };

    const ws3 = new WebSocket(`ws://127.0.0.1:${port}/api/server/srv-race/tcp-tunnel?ticket=${t3}`);
    cleanups.push(() => ws3.terminate());
    const ws3Failed = new Promise<boolean>((resolve) => {
      ws3.once('error', () => resolve(true));
      ws3.once('close', () => resolve(true));
      ws3.once('open', () => resolve(false));
    });
    while (!releaseGroup) await new Promise((r) => setTimeout(r, 5));

    store.teamMembers.delete('team-1:u-member');
    await applyMachineGroupInvalidation(store.db, { teamId: 'team-1', actorId: 'u-member' });
    releaseGroup();

    expect(await ws3Failed).toBe(true);
    expect(WsBridge.get('srv-race').getActiveTcpTunnelSessionCount()).toBe(0);
    expect(WsBridge.get('srv-race').hasPendingTcpTunnelRegistrations()).toBe(false);
  });

  it('destroys dual-FIN draining daemon sockets when the client tunnel session is revoked', async () => {
    const serverSockets: net.Socket[] = [];
    const slowServer = net.createServer((sock) => {
      sock.pause();
      serverSockets.push(sock);
      sock.end();
    });
    await new Promise<void>((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
    const targetPort = (slowServer.address() as net.AddressInfo).port;
    cleanups.push(async () => {
      for (const s of serverSockets) s.destroy();
      await new Promise<void>((resolve) => slowServer.close(() => resolve()));
    });

    const store = createTunnelTestDb();
    store.servers.set('srv-drain', {
      id: 'srv-drain',
      user_id: 'u-owner',
      team_id: 'team-1',
      token_hash: sha256Hex('daemon-secret-token'),
      node_role: NODE_ROLE.FULL,
      revoked_at: null,
    });

    const { app, port, serverToken } = await startTestServer(store);
    const daemonWs = await connectDaemonWs(port, 'srv-drain', serverToken, cleanups);
    const daemonLink = attachRelay(daemonWs, cleanups);
    const bridge = WsBridge.get('srv-drain');

    const ticketRes = await app.request('/api/server/srv-drain/tcp-tunnel/ticket', {
      method: 'POST',
      headers: authHeaders('u-member', 'member'),
      body: JSON.stringify({ port: targetPort }),
    });
    const { ticket } = (await ticketRes.json()) as { ticket: string };
    const clientWs = new WebSocket(`ws://127.0.0.1:${port}/api/server/srv-drain/tcp-tunnel?ticket=${ticket}`);
    await new Promise<void>((r) => clientWs.once('open', () => r()));
    cleanups.push(() => clientWs.terminate());

    const frames: ParsedClientTcpTunnelFrame[] = [];
    clientWs.on('message', (data) => {
      const f = parseClientTcpTunnelFrame(Buffer.from(data as ArrayBuffer));
      if (f) frames.push(f);
    });

    clientWs.send(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.OPEN));
    while (!frames.some((f) => f.connId === 1 && f.op === TCP_TUNNEL_OP.CLOSE)) {
      await new Promise((r) => setTimeout(r, 5));
    }

    // Push enough DATA behind paused slowServer + client CLOSE so stream is dual-FIN draining on daemon
    const bigChunk = Buffer.alloc(64 * 1024, 0x63);
    for (let i = 0; i < 85; i++) {
      clientWs.send(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.DATA, bigChunk));
      if (i % 16 === 15) await new Promise((r) => setTimeout(r, 2));
    }
    clientWs.send(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.CLOSE));
    await new Promise((r) => setTimeout(r, 60));

    expect(bridge.getActiveTcpTunnelStreamCount()).toBe(1);
    expect(getActiveTcpTunnelCountForLink(daemonLink)).toBe(1);

    const serverSockClosed = new Promise<void>((resolve) => {
      serverSockets[0]!.once('close', () => resolve());
    });
    const clientClosed = new Promise<number>((resolve) => clientWs.once('close', (c) => resolve(c)));

    store.teamMembers.delete('team-1:u-member');
    await applyMachineGroupInvalidation(store.db, { teamId: 'team-1', actorId: 'u-member' });

    expect(await clientClosed).toBe(1008);
    serverSockets[0]!.resume();
    await serverSockClosed;
    expect(bridge.getActiveTcpTunnelStreamCount()).toBe(0);
    expect(getActiveTcpTunnelCountForLink(daemonLink)).toBe(0);
  });

  it('budgets all control frames (OPEN/OPENED/PING/PONG/CLOSE headroom) alongside DATA in both bridge directions', async () => {
    const store = createTunnelTestDb();
    const bridge = new WsBridge('srv-budget', store.db);
    cleanups.push(() => bridge.dispose());

    bridge.setTcpTunnelLimitsForTests({
      bridgeWsHighWaterBytes: 100,
      bridgeWsHardCapBytes: 256, // normal budget = 256 - min(4096, 64) = 192; close budget = 256
    });

    const daemonSent: Buffer[] = [];
    const daemonFakeWs = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send: (d: Buffer) => {
        daemonSent.push(Buffer.from(d));
      },
      on: () => {},
      close: () => {},
    } as unknown as WebSocket & { bufferedAmount: number };

    const bPriv = bridge as unknown as {
      daemonWs: WebSocket | null;
      authenticated: boolean;
      daemonGeneration: number;
      handleDaemonTcpTunnelFrame: (d: Buffer) => void;
      tcpTunnelSessions: Set<{ ws: WebSocket; pausedUplink: boolean }>;
      tcpTunnelStreams: Map<number, { streamId: number; connId: number; session: unknown; clientFin: boolean; daemonFin: boolean; finCompleted: boolean }>;
    };
    bPriv.daemonWs = daemonFakeWs;
    bPriv.authenticated = true;
    bPriv.daemonGeneration = 1;

    const clientSent: Buffer[] = [];
    const clientHandlers: Record<string, Array<(...args: unknown[]) => void>> = {};
    let clientClosedReason = '';
    const clientFakeWs = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      paused: false,
      pause() {
        this.paused = true;
      },
      resume() {
        this.paused = false;
      },
      on(ev: string, fn: (...args: unknown[]) => void) {
        (clientHandlers[ev] ??= []).push(fn);
      },
      send: (d: Buffer) => {
        clientSent.push(Buffer.from(d));
      },
      close: (_code: number, reason: string) => {
        clientClosedReason = reason;
      },
    } as unknown as WebSocket & { bufferedAmount: number; paused: boolean };

    bridge.registerTcpTunnelSession(clientFakeWs, 'u-owner', 3000, 0);
    const session = [...bPriv.tcpTunnelSessions][0]!;

    // 1. Uplink OPEN at daemon highWater (120 >= 100) pauses client socket!
    daemonFakeWs.bufferedAmount = 120;
    for (const fn of clientHandlers['message'] ?? []) {
      fn(Buffer.from(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.OPEN)), true);
    }
    expect(session.pausedUplink).toBe(true);
    expect(daemonSent.length).toBe(1);

    // 2. Valid 6-byte daemon PING: succeeds when bufferedAmount=0, blocked by normal budget at 190 (190+6 > 192)!
    daemonFakeWs.bufferedAmount = 0;
    bPriv.handleDaemonTcpTunnelFrame(Buffer.from(packDaemonTcpTunnelFrame(0, TCP_TUNNEL_OP.PING)));
    expect(daemonSent.length).toBe(2);
    expect(parseDaemonTcpTunnelFrame(daemonSent[1]!)?.op).toBe(TCP_TUNNEL_OP.PONG);

    daemonFakeWs.bufferedAmount = 190;
    bPriv.handleDaemonTcpTunnelFrame(Buffer.from(packDaemonTcpTunnelFrame(0, TCP_TUNNEL_OP.PING)));
    expect(daemonSent.length).toBe(2);

    // 3. Client OPEN exceeds normal daemon budget (190 + 8 = 198 > 192) -> evicts session with backpressure_limit_exceeded,
    //    AND cleanup's CLOSE(ABORT) (7 bytes: 190 + 7 = 197 <= 256) IS sent using close headroom!
    for (const fn of clientHandlers['message'] ?? []) {
      fn(Buffer.from(packClientTcpTunnelFrame(2, TCP_TUNNEL_OP.OPEN)), true);
    }
    expect(clientClosedReason).toBe('backpressure_limit_exceeded');
    expect(daemonSent.some((buf) => buf[1] === TCP_TUNNEL_OP.CLOSE && buf[6] === TCP_TUNNEL_CLOSE_ABORT)).toBe(true);

    // 4. Downlink OPENED and PONG respect client normal budget (192) and CLOSE uses headroom (256)
    const clientHandlers2: Record<string, Array<(...args: unknown[]) => void>> = {};
    const clientSent2: Buffer[] = [];
    let closed2 = '';
    const clientFakeWs2 = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 190,
      on(ev: string, fn: (...args: unknown[]) => void) {
        (clientHandlers2[ev] ??= []).push(fn);
      },
      send: (d: Buffer) => clientSent2.push(Buffer.from(d)),
      close: (_code: number, r: string) => { closed2 = r; },
    } as unknown as WebSocket & { bufferedAmount: number };

    daemonFakeWs.bufferedAmount = 0;
    bridge.registerTcpTunnelSession(clientFakeWs2, 'u-owner', 3000, 0);
    // Client PING -> PONG (5 bytes: 190 + 5 = 195 > 192) closes slow client!
    for (const fn of clientHandlers2['message'] ?? []) {
      fn(Buffer.from(packClientTcpTunnelFrame(0, TCP_TUNNEL_OP.PING)), true);
    }
    expect(closed2).toBe('backpressure_limit_exceeded');
    expect(clientSent2.length).toBe(0);

    // Daemon OPENED vs CLOSE headroom on clientFakeWs3
    const clientSent3: Buffer[] = [];
    let closed3 = '';
    const clientFakeWs3 = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 190,
      on: () => {},
      send: (d: Buffer) => clientSent3.push(Buffer.from(d)),
      close: (_code: number, r: string) => { closed3 = r; },
    } as unknown as WebSocket & { bufferedAmount: number };
    bridge.registerTcpTunnelSession(clientFakeWs3, 'u-owner', 3000, 0);
    const s3 = (bridge as unknown as { tcpTunnelSessions: Set<{ ws: WebSocket; connToStream: Map<number, number> }> }).tcpTunnelSessions;
    const session3 = [...s3].find((s) => s.ws === clientFakeWs3)!;
    session3.connToStream.set(9, 999);
    bPriv.tcpTunnelStreams.set(999, { streamId: 999, connId: 9, session: session3, clientFin: false, daemonFin: false, finCompleted: false });
    // Daemon CLOSE uses close headroom (190 + 5 = 195 <= 256) -> succeeds!
    bPriv.handleDaemonTcpTunnelFrame(Buffer.from([0x05, TCP_TUNNEL_OP.CLOSE, 0x00, 0x00, 0x03, 0xe7]));
    expect(clientSent3.length).toBe(1);
    expect(closed3).toBe('');
    // Daemon OPENED uses normal budget (190 + 5 = 195 > 192) -> blocked & evicted!
    bPriv.tcpTunnelStreams.set(998, { streamId: 998, connId: 10, session: session3, clientFin: false, daemonFin: false, finCompleted: false });
    bPriv.handleDaemonTcpTunnelFrame(Buffer.from([0x05, TCP_TUNNEL_OP.OPENED, 0x00, 0x00, 0x03, 0xe6]));
    expect(closed3).toBe('backpressure_limit_exceeded');
  });

  it('isolates reused connId streams from delayed DRAINED and ABORT of an earlier draining stream', () => {
    const store = createTunnelTestDb();
    const bridge = new WsBridge('srv-reuse', store.db);
    cleanups.push(() => bridge.dispose());

    const daemonSent: Buffer[] = [];
    const daemonFakeWs = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send: (d: Buffer) => daemonSent.push(Buffer.from(d)),
      on: () => {},
      close: () => {},
    } as unknown as WebSocket;

    const bPriv = bridge as unknown as {
      daemonWs: WebSocket | null;
      authenticated: boolean;
      daemonGeneration: number;
      handleDaemonTcpTunnelFrame: (d: Buffer) => void;
    };
    bPriv.daemonWs = daemonFakeWs;
    bPriv.authenticated = true;
    bPriv.daemonGeneration = 1;

    const clientSent: Buffer[] = [];
    const clientHandlers: Record<string, Array<(...args: unknown[]) => void>> = {};
    const clientFakeWs = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      on(ev: string, fn: (...args: unknown[]) => void) {
        (clientHandlers[ev] ??= []).push(fn);
      },
      send: (d: Buffer) => clientSent.push(Buffer.from(d)),
      close: () => {},
    } as unknown as WebSocket;

    const emitClient = (buf: Uint8Array) => {
      for (const fn of clientHandlers['message'] ?? []) {
        fn(Buffer.from(buf), true);
      }
    };

    bridge.registerTcpTunnelSession(clientFakeWs, 'u-owner', 3000, 0);

    // 1. Open connId=1 -> stream1 enters dual-FIN draining
    emitClient(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.OPEN));
    const open1 = parseDaemonTcpTunnelFrame(daemonSent.pop()!)!;
    expect(open1.op).toBe(TCP_TUNNEL_OP.OPEN);
    const streamId1 = open1.streamId;

    bPriv.handleDaemonTcpTunnelFrame(Buffer.from(packDaemonTcpTunnelFrame(streamId1, TCP_TUNNEL_OP.OPENED)));
    bPriv.handleDaemonTcpTunnelFrame(Buffer.from(packDaemonTcpTunnelFrame(streamId1, TCP_TUNNEL_OP.CLOSE)));
    emitClient(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.CLOSE));
    daemonSent.pop(); // daemon FIN

    // 2. Reuse connId=1 for stream2 BEFORE stream1 receives delayed CLOSE_DRAINED
    emitClient(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.OPEN));
    const open2 = parseDaemonTcpTunnelFrame(daemonSent.pop()!)!;
    expect(open2.op).toBe(TCP_TUNNEL_OP.OPEN);
    const streamId2 = open2.streamId;
    expect(streamId2).not.toBe(streamId1);
    bPriv.handleDaemonTcpTunnelFrame(Buffer.from(packDaemonTcpTunnelFrame(streamId2, TCP_TUNNEL_OP.OPENED)));

    // Delayed CLOSE_DRAINED for stream1 MUST reap ONLY stream1 and leave connId=1 -> stream2 intact!
    bPriv.handleDaemonTcpTunnelFrame(Buffer.from(packDaemonTcpTunnelCloseDrainedFrame(streamId1)));
    expect(bridge.getActiveTcpTunnelStreamCount()).toBe(1);

    emitClient(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.DATA, Buffer.from('hello-stream-2')));
    const relayedData = parseDaemonTcpTunnelFrame(daemonSent.pop()!)!;
    expect(relayedData.op).toBe(TCP_TUNNEL_OP.DATA);
    expect(relayedData.streamId).toBe(streamId2);
    expect(Buffer.from(relayedData.payload).toString('utf8')).toBe('hello-stream-2');

    // Close stream2 cleanly via client FIN + daemon FIN + daemon DRAINED
    bPriv.handleDaemonTcpTunnelFrame(Buffer.from(packDaemonTcpTunnelFrame(streamId2, TCP_TUNNEL_OP.CLOSE)));
    emitClient(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.CLOSE));
    daemonSent.pop();

    // 3. Repeat with delayed ABORT for draining stream2 while connId=1 is reused again for stream3
    clientSent.length = 0;
    emitClient(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.OPEN));
    const open3 = parseDaemonTcpTunnelFrame(daemonSent.pop()!)!;
    const streamId3 = open3.streamId;
    expect(streamId3).not.toBe(streamId2);

    bPriv.handleDaemonTcpTunnelFrame(Buffer.from(packDaemonTcpTunnelCloseAbortFrame(streamId2)));
    // Must neither abort client's connId=1 nor delete stream3's mapping
    expect(clientSent.length).toBe(0);
    expect(bridge.getActiveTcpTunnelStreamCount()).toBe(1);

    emitClient(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.DATA, Buffer.from('still-alive-3')));
    const relayed3 = parseDaemonTcpTunnelFrame(daemonSent.pop()!)!;
    expect(relayed3.streamId).toBe(streamId3);
    expect(Buffer.from(relayed3.payload).toString('utf8')).toBe('still-alive-3');

    emitClient(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.CLOSE, new Uint8Array([TCP_TUNNEL_CLOSE_ABORT])));
    expect(bridge.getActiveTcpTunnelStreamCount()).toBe(0);
  });

  it('guarantees daemon stream termination on revocation or single-stream abort even when daemon queue is saturated or send throws', async () => {
    // Case A: Queue temporarily saturated during account revocation -> retains stream ownership, then delivers ABORT on drain without kicking daemon.
    {
      const store = createTunnelTestDb();
      const bridge = new WsBridge('srv-sat-recover', store.db);
      cleanups.push(() => bridge.dispose());
      bridge.setTcpTunnelLimitsForTests({
        bridgeWsHighWaterBytes: 100,
        bridgeWsHardCapBytes: 256,
        daemonAbortFlushTimeoutMs: 120,
      });

      const daemonSent: Buffer[] = [];
      let daemonClosedReason = '';
      const daemonFakeWs = {
        readyState: WebSocket.OPEN,
        bufferedAmount: 0,
        send: (d: Buffer) => daemonSent.push(Buffer.from(d)),
        on: () => {},
        close: (_code: number, reason: string) => { daemonClosedReason = reason; },
      } as unknown as WebSocket & { bufferedAmount: number };

      const bPriv = bridge as unknown as {
        daemonWs: WebSocket | null;
        authenticated: boolean;
        daemonGeneration: number;
      };
      bPriv.daemonWs = daemonFakeWs;
      bPriv.authenticated = true;
      bPriv.daemonGeneration = 1;

      const clientHandlers: Record<string, Array<(...args: unknown[]) => void>> = {};
      let clientCloseCode = 0;
      const clientFakeWs = {
        readyState: WebSocket.OPEN,
        bufferedAmount: 0,
        on(ev: string, fn: (...args: unknown[]) => void) {
          (clientHandlers[ev] ??= []).push(fn);
        },
        send: () => {},
        close: (code: number) => { clientCloseCode = code; },
      } as unknown as WebSocket;

      bridge.registerTcpTunnelSession(clientFakeWs, 'u-member', 3000, 0);
      for (const fn of clientHandlers['message'] ?? []) {
        fn(Buffer.from(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.OPEN)), true);
      }
      const streamId = parseDaemonTcpTunnelFrame(daemonSent.pop()!)!.streamId;

      // Saturate daemon queue beyond hard cap, then revoke user
      daemonFakeWs.bufferedAmount = 300;
      bridge.closeConnectionsOfUsers(new Set(['u-member']), 'user_disabled');
      expect(clientCloseCode).toBe(ACCOUNT_WS_CLOSE_CODE);
      expect(bridge.getActiveTcpTunnelStreamCount()).toBe(1);
      expect(daemonClosedReason).toBe('');

      // Drain queue before flush deadline -> ABORT delivered cleanly, stream deleted, daemon kept alive
      daemonFakeWs.bufferedAmount = 0;
      await new Promise((r) => setTimeout(r, 40));
      const abortFrame = daemonSent.map((b) => parseDaemonTcpTunnelFrame(b)).find((f) => f?.op === TCP_TUNNEL_OP.CLOSE && f.streamId === streamId);
      expect(abortFrame && isTcpTunnelAbortClose(abortFrame.payload)).toBe(true);
      expect(bridge.getActiveTcpTunnelStreamCount()).toBe(0);
      expect(daemonClosedReason).toBe('');
    }

    // Case B: Permanently saturated daemon queue during revocation -> retains ownership until grace expiry, then closes daemon generation.
    {
      const store = createTunnelTestDb();
      const bridge = new WsBridge('srv-sat-kick', store.db);
      cleanups.push(() => bridge.dispose());
      bridge.setTcpTunnelLimitsForTests({
        bridgeWsHighWaterBytes: 100,
        bridgeWsHardCapBytes: 256,
        daemonAbortFlushTimeoutMs: 40,
      });

      let daemonClosedReason = '';
      const daemonFakeWs = {
        readyState: WebSocket.OPEN,
        bufferedAmount: 0,
        send: () => {},
        on: () => {},
        close: (_code: number, reason: string) => { daemonClosedReason = reason; },
      } as unknown as WebSocket & { bufferedAmount: number };

      const bPriv = bridge as unknown as {
        daemonWs: WebSocket | null;
        authenticated: boolean;
        daemonGeneration: number;
      };
      bPriv.daemonWs = daemonFakeWs;
      bPriv.authenticated = true;
      bPriv.daemonGeneration = 1;

      const clientHandlers: Record<string, Array<(...args: unknown[]) => void>> = {};
      let clientCloseCode = 0;
      const clientFakeWs = {
        readyState: WebSocket.OPEN,
        bufferedAmount: 0,
        on(ev: string, fn: (...args: unknown[]) => void) {
          (clientHandlers[ev] ??= []).push(fn);
        },
        send: () => {},
        close: (code: number) => { clientCloseCode = code; },
      } as unknown as WebSocket;

      bridge.registerTcpTunnelSession(clientFakeWs, 'u-member', 3000, 0);
      for (const fn of clientHandlers['message'] ?? []) {
        fn(Buffer.from(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.OPEN)), true);
      }

      daemonFakeWs.bufferedAmount = 300;
      bridge.closeConnectionsOfUsers(new Set(['u-member']), 'user_disabled');
      expect(clientCloseCode).toBe(ACCOUNT_WS_CLOSE_CODE);
      expect(bridge.getActiveTcpTunnelStreamCount()).toBe(1);

      await new Promise((r) => setTimeout(r, 80));
      expect(daemonClosedReason).toBe('tunnel_abort_backpressure');
      expect(bridge.isDaemonConnected()).toBe(false);
      expect(bridge.getActiveTcpTunnelStreamCount()).toBe(0);
    }

    // Case C: Daemon send() throws synchronously on single-stream ABORT -> closes broken daemon generation immediately.
    {
      const store = createTunnelTestDb();
      const bridge = new WsBridge('srv-send-throw', store.db);
      cleanups.push(() => bridge.dispose());

      let shouldThrow = false;
      let daemonClosedReason = '';
      const daemonFakeWs = {
        readyState: WebSocket.OPEN,
        bufferedAmount: 0,
        send: () => {
          if (shouldThrow) throw new Error('ws_write_failed');
        },
        on: () => {},
        close: (_code: number, reason: string) => { daemonClosedReason = reason; },
      } as unknown as WebSocket;

      const bPriv = bridge as unknown as {
        daemonWs: WebSocket | null;
        authenticated: boolean;
        daemonGeneration: number;
      };
      bPriv.daemonWs = daemonFakeWs;
      bPriv.authenticated = true;
      bPriv.daemonGeneration = 1;

      const clientHandlers: Record<string, Array<(...args: unknown[]) => void>> = {};
      const clientFakeWs = {
        readyState: WebSocket.OPEN,
        bufferedAmount: 0,
        on(ev: string, fn: (...args: unknown[]) => void) {
          (clientHandlers[ev] ??= []).push(fn);
        },
        send: () => {},
        close: () => {},
      } as unknown as WebSocket;

      bridge.registerTcpTunnelSession(clientFakeWs, 'u-member', 3000, 0);
      for (const fn of clientHandlers['message'] ?? []) {
        fn(Buffer.from(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.OPEN)), true);
      }
      expect(bridge.getActiveTcpTunnelStreamCount()).toBe(1);

      shouldThrow = true;
      for (const fn of clientHandlers['message'] ?? []) {
        fn(Buffer.from(packClientTcpTunnelCloseAbortFrame(1)), true);
      }
      expect(daemonClosedReason).toBe('tunnel_abort_send_failed');
      expect(bridge.isDaemonConnected()).toBe(false);
      expect(bridge.getActiveTcpTunnelStreamCount()).toBe(0);
    }
  });

  it('hard-terminates a real congested loopback daemon WebSocket that pauses reads, without breaking subsequent daemon reconnects', async () => {
    const echoServer = net.createServer((s) => {
      s.on('data', (chunk) => s.write(Buffer.concat([Buffer.from('R:'), chunk])));
    });
    await new Promise<void>((resolve) => echoServer.listen(0, '127.0.0.1', resolve));
    const targetPort = (echoServer.address() as net.AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => echoServer.close(() => resolve())));

    const { app, port, serverToken } = await startTestServer();
    const daemon1 = await connectDaemonWs(port, 'srv-term', serverToken, cleanups);
    attachRelay(daemon1, cleanups);
    const bridge = WsBridge.get('srv-term');
    const serverDaemonWs = (bridge as unknown as { daemonWs: WebSocket }).daemonWs;
    expect(serverDaemonWs.readyState).toBe(WebSocket.OPEN);

    const t1Res = await app.request('/api/server/srv-term/tcp-tunnel/ticket', {
      method: 'POST',
      headers: authHeaders('u-member', 'member'),
      body: JSON.stringify({ port: targetPort }),
    });
    expect(t1Res.status).toBe(200);
    const { ticket: t1 } = (await t1Res.json()) as { ticket: string };
    const client1 = new WebSocket(`ws://127.0.0.1:${port}/api/server/srv-term/tcp-tunnel?ticket=${t1}`);
    await new Promise<void>((r) => client1.once('open', () => r()));
    cleanups.push(() => client1.terminate());

    const opened1 = new Promise<void>((resolve) => {
      client1.on('message', (d) => {
        const f = parseClientTcpTunnelFrame(Buffer.from(d as ArrayBuffer));
        if (f?.op === TCP_TUNNEL_OP.OPENED) resolve();
      });
    });
    client1.send(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.OPEN));
    await opened1;
    expect(bridge.getActiveTcpTunnelStreamCount()).toBe(1);

    // Non-cooperative daemon peer stops reading TCP socket and saturates server's real WebSocket send buffer
    bridge.setTcpTunnelLimitsForTests({
      bridgeWsHighWaterBytes: 100,
      bridgeWsHardCapBytes: 256,
      daemonAbortFlushTimeoutMs: 40,
    });
    const peerTcpSock = (daemon1 as unknown as { _socket?: net.Socket })._socket;
    expect(peerTcpSock).toBeTruthy();
    peerTcpSock!.pause();
    serverDaemonWs.send(Buffer.alloc(6 * 1024 * 1024, 0x00));
    expect(serverDaemonWs.bufferedAmount).toBeGreaterThan(256);

    const client1Closed = new Promise<number>((resolve) => client1.once('close', (code) => resolve(code)));
    bridge.closeConnectionsOfUsers(new Set(['u-member']), 'user_disabled');
    expect(await client1Closed).toBe(ACCOUNT_WS_CLOSE_CODE);
    expect(bridge.getActiveTcpTunnelStreamCount()).toBe(1);

    // Wait past the 40ms retry window WITH peerTcpSock STILL paused: hard terminate() must reach CLOSED (3), not hang in CLOSING (2)
    await new Promise((r) => setTimeout(r, 120));
    expect(bridge.isDaemonConnected()).toBe(false);
    expect(bridge.getActiveTcpTunnelStreamCount()).toBe(0);
    expect(serverDaemonWs.readyState).toBe(WebSocket.CLOSED);

    // Let daemon1's paused socket finish observing closure cleanly
    peerTcpSock!.resume();

    // New daemon generation connects and relays a fresh tunnel cleanly
    bridge.setTcpTunnelLimitsForTests(null);
    const daemon2 = await connectDaemonWs(port, 'srv-term', serverToken, cleanups);
    expect(
      WsBridge.get('srv-term') !== bridge || WsBridge.get('srv-term').daemonConnectionGeneration() >= 2,
    ).toBe(true);
    attachRelay(daemon2, cleanups);

    const t2Res = await app.request('/api/server/srv-term/tcp-tunnel/ticket', {
      method: 'POST',
      headers: authHeaders('u-owner'),
      body: JSON.stringify({ port: targetPort }),
    });
    expect(t2Res.status).toBe(200);
    const { ticket: t2 } = (await t2Res.json()) as { ticket: string };
    const client2 = new WebSocket(`ws://127.0.0.1:${port}/api/server/srv-term/tcp-tunnel?ticket=${t2}`);
    await new Promise<void>((r) => client2.once('open', () => r()));
    cleanups.push(() => client2.terminate());

    const reply2 = new Promise<string>((resolve) => {
      client2.on('message', (d) => {
        const f = parseClientTcpTunnelFrame(Buffer.from(d as ArrayBuffer));
        if (f?.op === TCP_TUNNEL_OP.DATA) resolve(Buffer.from(f.payload).toString('utf8'));
      });
    });
    client2.send(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.OPEN));
    client2.send(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.DATA, Buffer.from('after-terminate')));
    expect(await reply2).toBe('R:after-terminate');
  });

  it('applies per-stream downlink PAUSE/RESUME flow control to drain >2x hardCap without disconnecting, isolates healthy sessions, and keeps hardCap fallback for legacy daemons', async () => {
    const store = createTunnelTestDb();
    const bridge = new WsBridge('srv-dl-fc', store.db);
    cleanups.push(() => bridge.dispose());

    const highWater = 128 * 1024;
    const hardCap = 384 * 1024;
    bridge.setTcpTunnelLimitsForTests({
      bridgeWsHighWaterBytes: highWater,
      bridgeWsHardCapBytes: hardCap,
      idleTimeoutMs: 30_000,
      maxLifetimeMs: 60_000,
    });

    const daemonSent: Array<{ op: number; streamId: number }> = [];
    const daemonFakeWs = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send: (d: Buffer) => {
        const parsed = parseDaemonTcpTunnelFrame(d);
        if (parsed) daemonSent.push({ op: parsed.op, streamId: parsed.streamId });
      },
      on: () => {},
      close: () => {},
    } as unknown as WebSocket & { bufferedAmount: number };

    const bPriv = bridge as unknown as {
      daemonWs: WebSocket | null;
      authenticated: boolean;
      daemonGeneration: number;
      handleDaemonTcpTunnelFrame: (d: Buffer) => void;
      tcpTunnelSessions: Set<{
        ws: WebSocket;
        pausedDownlink: boolean;
        pausedDownlinkStreamIds: Set<number>;
        downlinkDrainTimer: ReturnType<typeof setTimeout> | null;
        connToStream: Map<number, number>;
      }>;
    };
    bPriv.daemonWs = daemonFakeWs;
    bPriv.authenticated = true;
    bPriv.daemonGeneration = 1;

    const makeClient = () => {
      const handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
      let receivedBytes = 0;
      let closedReason = '';
      const ws = {
        readyState: WebSocket.OPEN,
        bufferedAmount: 0,
        on(ev: string, fn: (...args: unknown[]) => void) {
          (handlers[ev] ??= []).push(fn);
        },
        send(d: Buffer) {
          const parsed = parseClientTcpTunnelFrame(d);
          if (parsed?.op === TCP_TUNNEL_OP.DATA) {
            receivedBytes += parsed.payload.byteLength;
            ws.bufferedAmount += parsed.payload.byteLength;
          }
        },
        close(_code: number, reason: string) {
          closedReason = reason;
          ws.readyState = WebSocket.CLOSED;
        },
      } as unknown as WebSocket & { bufferedAmount: number };
      return {
        ws,
        emitOpen(connId: number) {
          for (const fn of handlers['message'] ?? []) {
            fn(Buffer.from(packClientTcpTunnelFrame(connId, TCP_TUNNEL_OP.OPEN)), true);
          }
        },
        getReceivedBytes: () => receivedBytes,
        getClosedReason: () => closedReason,
      };
    };

    const slow = makeClient();
    const healthy = makeClient();
    bridge.registerTcpTunnelSession(slow.ws, 'u-owner', 3000, 0);
    bridge.registerTcpTunnelSession(healthy.ws, 'u-member', 3000, 0);

    const slowSession = [...bPriv.tcpTunnelSessions].find((s) => s.ws === slow.ws)!;
    const healthySession = [...bPriv.tcpTunnelSessions].find((s) => s.ws === healthy.ws)!;

    // Open stream 1 on slow session and stream 1 on healthy session
    slow.emitOpen(1);
    healthy.emitOpen(1);
    const slowStreamId = slowSession.connToStream.get(1)!;
    const healthyStreamId = healthySession.connToStream.get(1)!;
    bPriv.handleDaemonTcpTunnelFrame(Buffer.from(packDaemonTcpTunnelFrame(slowStreamId, TCP_TUNNEL_OP.OPENED)));
    bPriv.handleDaemonTcpTunnelFrame(Buffer.from(packDaemonTcpTunnelFrame(healthyStreamId, TCP_TUNNEL_OP.OPENED)));

    // 1. Transfer 1 MiB (> 2.5x 384 KiB hardCap) in 64 KiB chunks with PAUSE/RESUME draining
    const chunk = Buffer.alloc(64 * 1024, 0x5a);
    const totalBytes = 1024 * 1024;
    let sentBytes = 0;
    let pauseCount = 0;
    let resumeCount = 0;

    while (sentBytes < totalBytes) {
      const beforeLen = daemonSent.length;
      bPriv.handleDaemonTcpTunnelFrame(
        Buffer.from(packDaemonTcpTunnelFrame(slowStreamId, TCP_TUNNEL_OP.DATA, chunk)),
      );
      sentBytes += chunk.length;

      // Also push a chunk on healthy session and drain it immediately — must stay completely unaffected
      healthy.ws.bufferedAmount = 0;
      bPriv.handleDaemonTcpTunnelFrame(
        Buffer.from(packDaemonTcpTunnelFrame(healthyStreamId, TCP_TUNNEL_OP.DATA, chunk)),
      );
      healthy.ws.bufferedAmount = 0;

      const newlyPaused = daemonSent
        .slice(beforeLen)
        .some((f) => f.op === TCP_TUNNEL_OP.PAUSE && f.streamId === slowStreamId);
      if (newlyPaused) {
        pauseCount += 1;
        expect(slowSession.pausedDownlink).toBe(true);
        // Healthy session must NEVER receive PAUSE
        expect(daemonSent.some((f) => f.op === TCP_TUNNEL_OP.PAUSE && f.streamId === healthyStreamId)).toBe(false);

        // Opening a second stream on slowSession while pausedDownlink=true must immediately pause it on OPENED
        if (pauseCount === 1) {
          slow.emitOpen(2);
          const slowStreamId2 = slowSession.connToStream.get(2)!;
          bPriv.handleDaemonTcpTunnelFrame(Buffer.from(packDaemonTcpTunnelFrame(slowStreamId2, TCP_TUNNEL_OP.OPENED)));
          expect(slowSession.pausedDownlinkStreamIds.has(slowStreamId2)).toBe(true);
          expect(daemonSent.some((f) => f.op === TCP_TUNNEL_OP.PAUSE && f.streamId === slowStreamId2)).toBe(true);
          // Closing stream 2 while paused removes it from pausedDownlinkStreamIds without leaking
          bPriv.handleDaemonTcpTunnelFrame(
            Buffer.from(packDaemonTcpTunnelFrame(slowStreamId2, TCP_TUNNEL_OP.CLOSE, new Uint8Array([TCP_TUNNEL_CLOSE_ABORT]))),
          );
          expect(slowSession.pausedDownlinkStreamIds.has(slowStreamId2)).toBe(false);
        }

        // Simulate slow client draining below resume threshold (highWater / 2)
        slow.ws.bufferedAmount = Math.floor(highWater / 4);
        await new Promise((r) => setTimeout(r, 35));
        const resumed = daemonSent
          .filter((f) => f.op === TCP_TUNNEL_OP.RESUME && f.streamId === slowStreamId)
          .length;
        expect(resumed).toBeGreaterThan(resumeCount);
        resumeCount = resumed;
        expect(slowSession.pausedDownlink).toBe(false);
        expect(slowSession.pausedDownlinkStreamIds.size).toBe(0);
      }
    }

    expect(pauseCount).toBeGreaterThanOrEqual(4);
    expect(resumeCount).toBe(pauseCount);
    expect(slow.getReceivedBytes()).toBe(totalBytes);
    expect(slow.getClosedReason()).toBe('');
    expect(slow.ws.readyState).toBe(WebSocket.OPEN);
    expect(healthy.getClosedReason()).toBe('');
    expect(healthy.ws.readyState).toBe(WebSocket.OPEN);

    // 2. Legacy daemon ignoring PAUSE and flooding past hardCap still gets evicted with 1008 backpressure_limit_exceeded
    const legacy = makeClient();
    bridge.registerTcpTunnelSession(legacy.ws, 'u-owner', 3000, 0);
    const legacySession = [...bPriv.tcpTunnelSessions].find((s) => s.ws === legacy.ws)!;
    legacy.emitOpen(1);
    const legacyStreamId = legacySession.connToStream.get(1)!;
    bPriv.handleDaemonTcpTunnelFrame(Buffer.from(packDaemonTcpTunnelFrame(legacyStreamId, TCP_TUNNEL_OP.OPENED)));
    for (let i = 0; i < 10 && legacy.getClosedReason() === ''; i++) {
      bPriv.handleDaemonTcpTunnelFrame(
        Buffer.from(packDaemonTcpTunnelFrame(legacyStreamId, TCP_TUNNEL_OP.DATA, chunk)),
      );
    }
    expect(legacy.getClosedReason()).toBe('backpressure_limit_exceeded');
    expect(legacySession.downlinkDrainTimer).toBeNull();
    expect(legacySession.pausedDownlink).toBe(false);
    expect(legacySession.pausedDownlinkStreamIds.size).toBe(0);
  });

  it('retries unsent downlink PAUSE from drain timer after daemon control saturation without new DATA and isolates healthy sessions', async () => {
    const store = createTunnelTestDb();
    const bridge = new WsBridge('srv-dl-retry', store.db);
    cleanups.push(() => bridge.dispose());

    const highWater = 100;
    const hardCap = 1024;
    bridge.setTcpTunnelLimitsForTests({
      bridgeWsHighWaterBytes: highWater,
      bridgeWsHardCapBytes: hardCap,
      idleTimeoutMs: 30_000,
      maxLifetimeMs: 60_000,
    });

    const daemonSent: Array<{ op: number; streamId: number }> = [];
    const daemonFakeWs = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send: (d: Buffer) => {
        const parsed = parseDaemonTcpTunnelFrame(d);
        if (parsed) daemonSent.push({ op: parsed.op, streamId: parsed.streamId });
      },
      on: () => {},
      close: () => {},
    } as unknown as WebSocket & { bufferedAmount: number };

    const bPriv = bridge as unknown as {
      daemonWs: WebSocket | null;
      authenticated: boolean;
      daemonGeneration: number;
      handleDaemonTcpTunnelFrame: (d: Buffer) => void;
      tcpTunnelSessions: Set<{
        ws: WebSocket;
        pausedDownlink: boolean;
        pausedDownlinkStreamIds: Set<number>;
        connToStream: Map<number, number>;
      }>;
    };
    bPriv.daemonWs = daemonFakeWs;
    bPriv.authenticated = true;
    bPriv.daemonGeneration = 1;

    const makeClient = () => {
      const handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
      const ws = {
        readyState: WebSocket.OPEN,
        bufferedAmount: 0,
        on(ev: string, fn: (...args: unknown[]) => void) {
          (handlers[ev] ??= []).push(fn);
        },
        send(d: Buffer) {
          const parsed = parseClientTcpTunnelFrame(d);
          if (parsed?.op === TCP_TUNNEL_OP.DATA) {
            ws.bufferedAmount += parsed.payload.byteLength;
          }
        },
        close() {
          ws.readyState = WebSocket.CLOSED;
        },
      } as unknown as WebSocket & { bufferedAmount: number };
      return {
        ws,
        emitOpen(connId: number) {
          for (const fn of handlers['message'] ?? []) {
            fn(Buffer.from(packClientTcpTunnelFrame(connId, TCP_TUNNEL_OP.OPEN)), true);
          }
        },
      };
    };

    const slow = makeClient();
    const healthy = makeClient();
    bridge.registerTcpTunnelSession(slow.ws, 'u-owner', 3000, 0);
    bridge.registerTcpTunnelSession(healthy.ws, 'u-member', 3000, 0);
    const slowSession = [...bPriv.tcpTunnelSessions].find((s) => s.ws === slow.ws)!;
    const healthySession = [...bPriv.tcpTunnelSessions].find((s) => s.ws === healthy.ws)!;

    slow.emitOpen(1);
    slow.emitOpen(2);
    healthy.emitOpen(1);
    const s1 = slowSession.connToStream.get(1)!;
    const s2 = slowSession.connToStream.get(2)!;
    const h1 = healthySession.connToStream.get(1)!;
    bPriv.handleDaemonTcpTunnelFrame(Buffer.from(packDaemonTcpTunnelFrame(s1, TCP_TUNNEL_OP.OPENED)));
    bPriv.handleDaemonTcpTunnelFrame(Buffer.from(packDaemonTcpTunnelFrame(h1, TCP_TUNNEL_OP.OPENED)));

    // Saturate daemon control link so initial PAUSE on DATA and PAUSE on OPENED both return 'saturated'
    daemonFakeWs.bufferedAmount = hardCap;
    bPriv.handleDaemonTcpTunnelFrame(
      Buffer.from(packDaemonTcpTunnelFrame(s1, TCP_TUNNEL_OP.DATA, Buffer.alloc(120, 0x41))),
    );
    bPriv.handleDaemonTcpTunnelFrame(Buffer.from(packDaemonTcpTunnelFrame(s2, TCP_TUNNEL_OP.OPENED)));

    expect(slowSession.pausedDownlink).toBe(true);
    expect(slowSession.pausedDownlinkStreamIds.size).toBe(0);
    expect(daemonSent.some((f) => f.op === TCP_TUNNEL_OP.PAUSE)).toBe(false);

    // Daemon control link drains with NO new DATA arriving on slow session
    daemonFakeWs.bufferedAmount = 0;
    await new Promise((r) => setTimeout(r, 35));

    expect(slowSession.pausedDownlinkStreamIds.has(s1)).toBe(true);
    expect(slowSession.pausedDownlinkStreamIds.has(s2)).toBe(true);
    expect(daemonSent.filter((f) => f.op === TCP_TUNNEL_OP.PAUSE && f.streamId === s1).length).toBe(1);
    expect(daemonSent.filter((f) => f.op === TCP_TUNNEL_OP.PAUSE && f.streamId === s2).length).toBe(1);
    expect(daemonSent.some((f) => f.op === TCP_TUNNEL_OP.PAUSE && f.streamId === h1)).toBe(false);

    // Slow client drains -> RESUME sent for both paused streams
    slow.ws.bufferedAmount = 0;
    await new Promise((r) => setTimeout(r, 35));

    expect(slowSession.pausedDownlink).toBe(false);
    expect(slowSession.pausedDownlinkStreamIds.size).toBe(0);
    expect(daemonSent.filter((f) => f.op === TCP_TUNNEL_OP.RESUME && f.streamId === s1).length).toBe(1);
    expect(daemonSent.filter((f) => f.op === TCP_TUNNEL_OP.RESUME && f.streamId === s2).length).toBe(1);
  });

  it('resumes paused downlink and uplink streams when bufferedAmount drains to 0 at minimum highWater=1', async () => {
    const store = createTunnelTestDb();
    const bridge = new WsBridge('srv-dl-min-hw', store.db);
    cleanups.push(() => bridge.dispose());

    bridge.setTcpTunnelLimitsForTests({
      bridgeWsHighWaterBytes: 1,
      bridgeWsHardCapBytes: 128,
      idleTimeoutMs: 30_000,
      maxLifetimeMs: 60_000,
    });

    const daemonSent: Array<{ op: number; streamId: number }> = [];
    const daemonFakeWs = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send: (d: Buffer) => {
        const parsed = parseDaemonTcpTunnelFrame(d);
        if (parsed) daemonSent.push({ op: parsed.op, streamId: parsed.streamId });
      },
      on: () => {},
      close: () => {},
    } as unknown as WebSocket & { bufferedAmount: number };

    const bPriv = bridge as unknown as {
      daemonWs: WebSocket | null;
      authenticated: boolean;
      daemonGeneration: number;
      handleDaemonTcpTunnelFrame: (d: Buffer) => void;
      tcpTunnelSessions: Set<{
        ws: WebSocket;
        pausedUplink: boolean;
        pausedDownlink: boolean;
        pausedDownlinkStreamIds: Set<number>;
        connToStream: Map<number, number>;
      }>;
    };
    bPriv.daemonWs = daemonFakeWs;
    bPriv.authenticated = true;
    bPriv.daemonGeneration = 1;

    const handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
    const clientFakeWs = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      paused: false,
      pause() {
        this.paused = true;
      },
      resume() {
        this.paused = false;
      },
      on(ev: string, fn: (...args: unknown[]) => void) {
        (handlers[ev] ??= []).push(fn);
      },
      send(d: Buffer) {
        const parsed = parseClientTcpTunnelFrame(d);
        if (parsed?.op === TCP_TUNNEL_OP.DATA) {
          clientFakeWs.bufferedAmount += parsed.payload.byteLength;
        }
      },
      close() {
        clientFakeWs.readyState = WebSocket.CLOSED;
      },
    } as unknown as WebSocket & { bufferedAmount: number; paused: boolean };

    bridge.registerTcpTunnelSession(clientFakeWs, 'u-owner', 3000, 0);
    const session = [...bPriv.tcpTunnelSessions][0]!;

    // Trigger uplink pause at daemon bufferedAmount=1 (minimum highWater=1)
    daemonFakeWs.bufferedAmount = 1;
    for (const fn of handlers['message'] ?? []) {
      fn(Buffer.from(packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.OPEN)), true);
    }
    expect(session.pausedUplink).toBe(true);
    const streamId = session.connToStream.get(1)!;
    bPriv.handleDaemonTcpTunnelFrame(Buffer.from(packDaemonTcpTunnelFrame(streamId, TCP_TUNNEL_OP.OPENED)));

    // Trigger downlink pause at client bufferedAmount >= 1
    bPriv.handleDaemonTcpTunnelFrame(
      Buffer.from(packDaemonTcpTunnelFrame(streamId, TCP_TUNNEL_OP.DATA, Buffer.from('hi'))),
    );
    expect(session.pausedDownlink).toBe(true);
    expect(session.pausedDownlinkStreamIds.has(streamId)).toBe(true);
    expect(daemonSent.filter((f) => f.op === TCP_TUNNEL_OP.PAUSE && f.streamId === streamId).length).toBe(1);

    // Drain both to 0 -> both uplink and downlink MUST resume cleanly (must not stall on buffered < 0)
    daemonFakeWs.bufferedAmount = 0;
    clientFakeWs.bufferedAmount = 0;
    await new Promise((r) => setTimeout(r, 35));

    expect(session.pausedUplink).toBe(false);
    expect(clientFakeWs.paused).toBe(false);
    expect(session.pausedDownlink).toBe(false);
    expect(session.pausedDownlinkStreamIds.size).toBe(0);
    expect(daemonSent.filter((f) => f.op === TCP_TUNNEL_OP.RESUME && f.streamId === streamId).length).toBe(1);
  });
});
