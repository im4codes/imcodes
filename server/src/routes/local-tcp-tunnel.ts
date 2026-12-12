import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { Hono } from 'hono';
import type { WebSocketServer } from 'ws';
import type { Env } from '../env.js';
import { AUTH_ERROR_CODES } from '../../../shared/auth-error-codes.js';
import { TCP_TUNNEL_LIMITS, parseTcpTunnelPort } from '../../../shared/local-tcp-tunnel.js';
import { requireAuth } from '../security/authorization.js';
import {
  COMPANION_REVOKED_WS_REASON,
  resolveCompanionProvenanceFromContext,
  verifyCompanionAuthorization,
  type CompanionProvenance,
} from '../security/companion-ws.js';
import { randomHex } from '../security/crypto.js';
import { evaluateUserAccess, loadUserAccess } from '../security/user-status.js';
import { getAccountRevocationPodEpoch } from '../ws/account-watch.js';
import { daemonPodRebalancer } from '../ws/daemon-pod-rebalance.js';
import { getMachineGroupInvalidationPodEpoch } from '../ws/machine-group-revalidation.js';
import { WsBridge } from '../ws/bridge.js';
import { resolveStandardServerTunnelAccess } from './share-http-auth.js';

interface TcpTunnelTicketRecord {
  userId: string;
  serverId: string;
  port: number;
  sessionsValidAfter: number;
  expiresAt: number;
  companion?: CompanionProvenance;
  targetIssuedAt?: number;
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
    const authIssuedAt = c.get('authIssuedAt' as never) as number | undefined;
    const authSva = c.get('authSessionsValidAfter' as never) as number | undefined;
    const companion = resolveCompanionProvenanceFromContext(c);
    if (companion.kind === 'invalid') {
      return c.json({ error: 'forbidden' }, 403);
    }
    const serverId = c.req.param('id')!;

    const body = (await c.req.json().catch(() => null)) as { port?: unknown } | null;
    const port = parseTcpTunnelPort(body?.port);

    let ticketSva = 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      const beforeGroupEpoch = getMachineGroupInvalidationPodEpoch();
      const beforeAccountEpoch = getAccountRevocationPodEpoch();

      const access = await resolveStandardServerTunnelAccess(c.env.DB, { serverId, userId });
      if (!access.ok) {
        const status = access.reason === 'server_not_found' ? 404 : 403;
        return c.json({ error: access.reason === 'controlled_node_denied' ? 'controlled_node_denied' : 'forbidden', reason: access.reason }, status);
      }

      if (port === null) {
        return c.json({ error: 'invalid_port' }, 400);
      }

      let userAccess = await loadUserAccess(c.env.DB, userId);
      if (companion.kind === 'companion') {
        const compCheck = await verifyCompanionAuthorization(c.env.DB, {
          targetUserId: userId,
          ...companion.provenance,
          ...(authIssuedAt !== undefined ? { targetIat: authIssuedAt } : {}),
        });
        if (!compCheck.ok) {
          if (compCheck.denied === AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED) {
            return c.json({ error: AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED }, 403);
          }
          if (compCheck.denied) {
            return c.json({ error: compCheck.denied }, 401);
          }
          return c.json({ error: 'forbidden', reason: COMPANION_REVOKED_WS_REASON }, 403);
        }
        userAccess = compCheck.targetAccess;
      } else {
        const decision = evaluateUserAccess(userAccess, authIssuedAt);
        if (!decision.ok) {
          return c.json({ error: decision.code }, 401);
        }
        if (userAccess?.passwordMustChange) {
          return c.json({ error: AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED }, 403);
        }
      }
      if (authSva !== undefined && userAccess && userAccess.sessionsValidAfter > authSva) {
        return c.json({ error: 'session_revoked' }, 401);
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

      if (
        getMachineGroupInvalidationPodEpoch() !== beforeGroupEpoch
        || getAccountRevocationPodEpoch() !== beforeAccountEpoch
      ) {
        if (attempt === 0) continue;
        return c.json({ error: 'session_revoked' }, 401);
      }

      ticketSva = Math.max(authSva ?? 0, userAccess?.sessionsValidAfter ?? 0);
      break;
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
      port: port!,
      sessionsValidAfter: ticketSva,
      expiresAt,
      ...(companion.kind === 'companion' ? { companion: companion.provenance } : {}),
      ...(authIssuedAt !== undefined ? { targetIssuedAt: authIssuedAt } : {}),
    });

    c.header('Cache-Control', 'no-store');
    return c.json({
      ok: true,
      ticket,
      serverId,
      port: port!,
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

  const bridge = WsBridge.get(serverId);
  const pending = bridge.beginPendingTcpTunnelRegistration(
    entry.userId,
    entry.sessionsValidAfter,
    entry.companion,
    entry.targetIssuedAt,
  );
  let pendingReleased = false;
  const releasePending = () => {
    if (!pendingReleased) {
      pendingReleased = true;
      bridge.endPendingTcpTunnelRegistration(pending);
    }
  };
  const rejectAndRelease = (statusLine: string, body?: string) => {
    releasePending();
    rejectUpgrade(socket, statusLine, body);
  };
  socket.once?.('close', releasePending);

  let currentSva = entry.sessionsValidAfter;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (pending.revoked) {
        rejectAndRelease(pending.revokedHttpStatus, pending.revokedBody);
        return;
      }
      const beforeGroupEpoch = getMachineGroupInvalidationPodEpoch();
      const beforeAccountEpoch = getAccountRevocationPodEpoch();

      let userAccess = null;
      if (entry.companion) {
        const compCheck = await verifyCompanionAuthorization(env.DB, {
          targetUserId: entry.userId,
          ...entry.companion,
          ...(entry.targetIssuedAt !== undefined ? { targetIat: entry.targetIssuedAt } : {}),
        });
        if (pending.revoked) {
          rejectAndRelease(pending.revokedHttpStatus, pending.revokedBody);
          return;
        }
        if (!compCheck.ok) {
          if (compCheck.denied === AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED) {
            rejectAndRelease(
              '403 Forbidden',
              JSON.stringify({ error: AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED }),
            );
            return;
          }
          if (compCheck.reason === 'plugin_denied' || compCheck.reason === 'slot_denied') {
            rejectAndRelease('403 Forbidden');
            return;
          }
          rejectAndRelease('401 Unauthorized');
          return;
        }
        userAccess = compCheck.targetAccess;
        if (userAccess.sessionsValidAfter > entry.sessionsValidAfter) {
          rejectAndRelease('401 Unauthorized');
          return;
        }
      } else {
        userAccess = await loadUserAccess(env.DB, entry.userId);
        if (pending.revoked) {
          rejectAndRelease(pending.revokedHttpStatus, pending.revokedBody);
          return;
        }
        const decision = evaluateUserAccess(userAccess, entry.targetIssuedAt);
        if (!decision.ok || (userAccess && userAccess.sessionsValidAfter > entry.sessionsValidAfter)) {
          rejectAndRelease('401 Unauthorized');
          return;
        }
        if (userAccess?.passwordMustChange) {
          rejectAndRelease(
            '403 Forbidden',
            JSON.stringify({ error: AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED }),
          );
          return;
        }
      }
      currentSva = Math.max(entry.sessionsValidAfter, userAccess?.sessionsValidAfter ?? 0);

      const access = await resolveStandardServerTunnelAccess(env.DB, {
        serverId,
        userId: entry.userId,
      });
      if (pending.revoked) {
        rejectAndRelease(pending.revokedHttpStatus, pending.revokedBody);
        return;
      }
      if (!access.ok) {
        rejectAndRelease('403 Forbidden');
        return;
      }

      if (
        getMachineGroupInvalidationPodEpoch() !== beforeGroupEpoch
        || getAccountRevocationPodEpoch() !== beforeAccountEpoch
      ) {
        if (attempt === 0) continue;
        rejectAndRelease('401 Unauthorized');
        return;
      }
      break;
    }

    if (pending.revoked) {
      rejectAndRelease(pending.revokedHttpStatus, pending.revokedBody);
      return;
    }
    if (!bridge.isDaemonConnected()) {
      daemonPodRebalancer.requestDaemonRebalance(serverId, env.DB);
      rejectAndRelease('503 Service Unavailable');
      return;
    }
    if (bridge.isControlledNode()) {
      rejectAndRelease('403 Forbidden');
      return;
    }
    if (!bridge.hasTcpTunnelCapacity(entry.userId)) {
      rejectAndRelease('429 Too Many Requests');
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      try {
        if (pending.revoked) {
          try {
            ws.close(pending.revokedCloseCode, pending.revokedReason);
          } catch {
            // ignore
          }
          return;
        }
        bridge.registerTcpTunnelSession(
          ws as unknown as import('ws').WebSocket,
          entry.userId,
          entry.port,
          currentSva,
          env.DB,
          pending,
          entry.companion,
          entry.targetIssuedAt,
        );
      } finally {
        releasePending();
      }
    });
  } catch {
    rejectAndRelease('500 Internal Server Error');
  }
}
