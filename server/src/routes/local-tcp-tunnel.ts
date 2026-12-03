import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { Hono } from 'hono';
import type { WebSocketServer } from 'ws';
import type { Env } from '../env.js';
import { AUTH_ERROR_CODES } from '../../../shared/auth-error-codes.js';
import { TCP_TUNNEL_LIMITS, parseTcpTunnelPort } from '../../../shared/local-tcp-tunnel.js';
import { requireAuth } from '../security/authorization.js';
import { randomHex } from '../security/crypto.js';
import { evaluateUserAccess, loadUserAccess } from '../security/user-status.js';
import { daemonPodRebalancer } from '../ws/daemon-pod-rebalance.js';
import { WsBridge } from '../ws/bridge.js';
import { resolveStandardServerTunnelAccess } from './share-http-auth.js';

interface TcpTunnelTicketRecord {
  userId: string;
  serverId: string;
  port: number;
  sessionsValidAfter: number;
  expiresAt: number;
}

const MAX_OUTSTANDING_TICKETS = 4096;
const ticketStore = new Map<string, TcpTunnelTicketRecord>();

function sweepExpiredTickets(now: number): void {
  for (const [token, record] of ticketStore) {
    if (record.expiresAt <= now) {
      ticketStore.delete(token);
    }
  }
}

function consumeTicket(token: string, serverId: string, now = Date.now()): TcpTunnelTicketRecord | null {
  if (!token) return null;
  const record = ticketStore.get(token);
  if (!record) return null;
  // Consume atomically BEFORE any expiry/serverId check or async work so a ticket can never be replayed.
  ticketStore.delete(token);
  if (record.expiresAt <= now) return null;
  if (record.serverId !== serverId) return null;
  return record;
}

export function clearTcpTunnelTicketsForTests(): void {
  ticketStore.clear();
}

export const localTcpTunnelRoutes = new Hono<{
  Bindings: Env;
  Variables: { userId: string; role: string };
}>();

localTcpTunnelRoutes.post(
  '/:id/tcp-tunnel/ticket',
  requireAuth({ refuseDaemonCredential: true }),
  async (c) => {
    const userId = c.get('userId' as never) as string;
    const serverId = c.req.param('id')!;

    const access = await resolveStandardServerTunnelAccess(c.env.DB, { serverId, userId });
    if (!access.ok) {
      const status = access.reason === 'server_not_found' ? 404 : 403;
      return c.json({ error: access.reason === 'controlled_node_denied' ? 'controlled_node_denied' : 'forbidden', reason: access.reason }, status);
    }

    const body = (await c.req.json().catch(() => null)) as { port?: unknown } | null;
    const port = parseTcpTunnelPort(body?.port);
    if (port === null) {
      return c.json({ error: 'invalid_port' }, 400);
    }

    const userAccess = await loadUserAccess(c.env.DB, userId);
    const decision = evaluateUserAccess(userAccess);
    if (!decision.ok) {
      return c.json({ error: decision.code }, 401);
    }
    if (userAccess?.passwordMustChange) {
      return c.json({ error: AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED }, 403);
    }

    const bridge = WsBridge.get(serverId);
    if (!bridge.isDaemonConnected()) {
      daemonPodRebalancer.requestDaemonRebalance(serverId, c.env.DB);
      return c.json({ error: 'daemon_offline' }, 503);
    }
    if (bridge.isControlledNode()) {
      return c.json({ error: 'controlled_node_denied', reason: 'controlled_node_denied' }, 403);
    }
    if (!bridge.hasTcpTunnelCapacity(userId)) {
      return c.json({ error: 'tunnel_limit_exceeded' }, 429);
    }

    const now = Date.now();
    sweepExpiredTickets(now);
    if (ticketStore.size >= MAX_OUTSTANDING_TICKETS) {
      return c.json({ error: 'too_many_requests' }, 429);
    }

    const ticket = randomHex(32);
    const expiresAt = now + TCP_TUNNEL_LIMITS.TICKET_TTL_MS;
    ticketStore.set(ticket, {
      userId,
      serverId,
      port,
      sessionsValidAfter: userAccess?.sessionsValidAfter ?? 0,
      expiresAt,
    });

    c.header('Cache-Control', 'no-store');
    return c.json({
      ok: true,
      ticket,
      serverId,
      port,
      wsPath: `/api/server/${encodeURIComponent(serverId)}/tcp-tunnel`,
      expiresAt,
    });
  },
);

function rejectUpgrade(socket: Duplex, statusLine: string, body?: string): void {
  try {
    if (body) {
      socket.write(
        `HTTP/1.1 ${statusLine}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
    } else {
      socket.write(`HTTP/1.1 ${statusLine}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    }
  } catch {
    // ignore write failure on closing socket
  }
  try {
    socket.destroy();
  } catch {
    // ignore
  }
}

export async function handleTcpTunnelWsUpgrade(
  serverId: string,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  url: URL,
  wss: WebSocketServer,
  env: Env,
  validateOriginFn: (origin: string, e: Env) => boolean,
): Promise<void> {
  // Desktop Electron main process and native mobile WebSocket clients do not send Origin.
  // Reject untrusted Origins when an Origin header IS present; authentication relies on the
  // single-use high-entropy ticket, never browser session cookies.
  const origin = req.headers['origin'] ?? '';
  if (origin && !validateOriginFn(origin, env)) {
    rejectUpgrade(socket, '403 Forbidden');
    return;
  }

  const ticket = url.searchParams.get('ticket') ?? '';
  const entry = consumeTicket(ticket, serverId);
  if (!entry) {
    rejectUpgrade(socket, '401 Unauthorized');
    return;
  }

  let currentSva = entry.sessionsValidAfter;
  try {
    const userAccess = await loadUserAccess(env.DB, entry.userId);
    const decision = evaluateUserAccess(userAccess);
    if (!decision.ok || (userAccess && userAccess.sessionsValidAfter > entry.sessionsValidAfter)) {
      rejectUpgrade(socket, '401 Unauthorized');
      return;
    }
    if (userAccess?.passwordMustChange) {
      rejectUpgrade(
        socket,
        '403 Forbidden',
        JSON.stringify({ error: AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED }),
      );
      return;
    }
    currentSva = userAccess?.sessionsValidAfter ?? entry.sessionsValidAfter;

    const access = await resolveStandardServerTunnelAccess(env.DB, {
      serverId,
      userId: entry.userId,
    });
    if (!access.ok) {
      rejectUpgrade(socket, '403 Forbidden');
      return;
    }
  } catch {
    rejectUpgrade(socket, '500 Internal Server Error');
    return;
  }

  const bridge = WsBridge.get(serverId);
  if (!bridge.isDaemonConnected()) {
    daemonPodRebalancer.requestDaemonRebalance(serverId, env.DB);
    rejectUpgrade(socket, '503 Service Unavailable');
    return;
  }
  if (bridge.isControlledNode()) {
    rejectUpgrade(socket, '403 Forbidden');
    return;
  }
  if (!bridge.hasTcpTunnelCapacity(entry.userId)) {
    rejectUpgrade(socket, '429 Too Many Requests');
    return;
  }

  try {
    wss.handleUpgrade(req, socket, head, (ws) => {
      bridge.registerTcpTunnelSession(
        ws as unknown as import('ws').WebSocket,
        entry.userId,
        entry.port,
        currentSva,
        env.DB,
      );
    });
  } catch {
    try {
      socket.destroy();
    } catch {
      // ignore
    }
  }
}
