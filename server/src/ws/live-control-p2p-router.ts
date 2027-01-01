/**
 * Lightweight WebRTC signaling router for account-shared Live Control P2P
 * direct DataChannel sessions.
 *
 * Security & traffic invariants:
 * - Single-use pod-local tickets (30s TTL), consumed atomically before any
 *   validation or async work.
 * - Strictly relays ONLY SDP/ICE/status/error/stop signaling frames. Audio,
 *   video, and realtime application frames are rejected and NEVER relayed.
 * - After the P2P DataChannel reaches `ready`/`upstream_connected`, clients
 *   may close their signaling WebSocket without tearing down the active host
 *   P2P session.
 */
import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { WebSocket, WebSocketServer } from 'ws';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import type { EnterpriseIceServerAuthorityContext } from '../enterprise-contract.js';
import { resolveTurnIceServerAuthority, type TurnIceServerAuthority } from './turn-credentials.js';
import {
  LIVE_CONTROL_P2P_CAPABILITY,
  LIVE_CONTROL_P2P_DEFAULT_PORT,
  LIVE_CONTROL_P2P_DEFAULT_WS_PATH,
  LIVE_CONTROL_P2P_ERROR,
  LIVE_CONTROL_P2P_HANDSHAKE_TIMEOUT_MS,
  LIVE_CONTROL_P2P_MSG,
  LIVE_CONTROL_P2P_MSG_PREFIX,
  LIVE_CONTROL_P2P_STATUS,
  LIVE_CONTROL_P2P_TICKET_TTL_MS,
  validateLiveControlP2pLocalPort,
  validateLiveControlP2pSubprotocol,
  validateLiveControlP2pWsPath,
  type LiveControlP2pErrorCode,
  type LiveControlP2pIceCandidatePayload,
  type LiveControlP2pSdpPayload,
} from '../../../shared/live-control-p2p.js';

const MAX_OUTSTANDING_TICKETS = 4096;
const MAX_SDP_CHARS = 65_536;
const MAX_CANDIDATE_CHARS = 4_096;
const MAX_REASON_CHARS = 256;
const MAX_ACTIVE_SESSIONS_PER_HOST = 4;

const HOST_ALLOWED_TYPES = new Set<string>([
  LIVE_CONTROL_P2P_MSG.ANSWER,
  LIVE_CONTROL_P2P_MSG.ICE,
  LIVE_CONTROL_P2P_MSG.STATUS,
  LIVE_CONTROL_P2P_MSG.ERROR,
  LIVE_CONTROL_P2P_MSG.STOP,
]);

const VALID_STATUS_STATES = new Set<string>(Object.values(LIVE_CONTROL_P2P_STATUS));

const VALID_ERROR_CODES = new Set<string>(Object.values(LIVE_CONTROL_P2P_ERROR));

interface TicketRecord {
  userId: string;
  serverId: string;
  expiresAt: number;
}

export interface SignalingSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: 'message', listener: (data: unknown) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  on(event: 'error', listener: (err: unknown) => void): unknown;
}

export interface LiveControlP2pHostAdapter {
  isHostOnline(serverId: string): boolean;
  hostHasCapability(serverId: string, capability: string): boolean;
  sendToHost(serverId: string, message: Record<string, unknown>): boolean;
}

export interface LiveControlP2pRouterOptions {
  hostAdapter?: LiveControlP2pHostAdapter;
  resolveIceServers?: (
    db: Database | null | undefined,
    ctx: EnterpriseIceServerAuthorityContext,
  ) => Promise<TurnIceServerAuthority>;
  handshakeTimeoutMs?: number;
  ticketTtlMs?: number;
  now?: () => number;
}

interface ActiveSession {
  sessionId: string;
  userId: string;
  serverId: string;
  clientWs: SignalingSocketLike;
  clientDetached: boolean;
  established: boolean;
  handshakeTimer: ReturnType<typeof setTimeout> | null;
}

const WS_READY_STATE_OPEN = 1;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeSendJson(ws: SignalingSocketLike | null | undefined, payload: Record<string, unknown>): void {
  if (!ws || ws.readyState !== WS_READY_STATE_OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // ignore send error on closing socket
  }
}

function safeCloseSocket(ws: SignalingSocketLike | null | undefined, code = 1000, reason = ''): void {
  if (!ws || ws.readyState !== WS_READY_STATE_OPEN) return;
  try {
    ws.close(code, reason);
  } catch {
    // ignore close error
  }
}

function parseSdpPayload(raw: unknown, expectedType: 'offer' | 'answer'): LiveControlP2pSdpPayload | null {
  if (!isPlainRecord(raw)) return null;
  if (raw.type !== expectedType) return null;
  if (typeof raw.sdp !== 'string' || !raw.sdp || raw.sdp.length > MAX_SDP_CHARS) return null;
  return { type: expectedType, sdp: raw.sdp };
}

function parseIceCandidatePayload(raw: unknown): LiveControlP2pIceCandidatePayload | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.candidate !== 'string' || raw.candidate.length > MAX_CANDIDATE_CHARS) return null;
  const out: LiveControlP2pIceCandidatePayload = { candidate: raw.candidate };
  if (raw.sdpMid !== undefined && raw.sdpMid !== null) {
    if (typeof raw.sdpMid !== 'string' || raw.sdpMid.length > 64) return null;
    out.sdpMid = raw.sdpMid;
  } else if (raw.sdpMid === null) {
    out.sdpMid = null;
  }
  if (raw.sdpMLineIndex !== undefined && raw.sdpMLineIndex !== null) {
    if (typeof raw.sdpMLineIndex !== 'number' || !Number.isInteger(raw.sdpMLineIndex) || raw.sdpMLineIndex < 0 || raw.sdpMLineIndex > 64) {
      return null;
    }
    out.sdpMLineIndex = raw.sdpMLineIndex;
  } else if (raw.sdpMLineIndex === null) {
    out.sdpMLineIndex = null;
  }
  if (raw.usernameFragment !== undefined && raw.usernameFragment !== null) {
    if (typeof raw.usernameFragment !== 'string' || raw.usernameFragment.length > 256) return null;
    out.usernameFragment = raw.usernameFragment;
  } else if (raw.usernameFragment === null) {
    out.usernameFragment = null;
  }
  return out;
}

function decodeIncomingJson(raw: unknown): Record<string, unknown> | null {
  let text: string;
  if (typeof raw === 'string') {
    text = raw;
  } else if (Buffer.isBuffer(raw)) {
    text = raw.toString('utf8');
  } else if (raw instanceof ArrayBuffer) {
    text = Buffer.from(raw).toString('utf8');
  } else if (ArrayBuffer.isView(raw)) {
    text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8');
  } else {
    return null;
  }
  if (text.length > MAX_SDP_CHARS + 4096) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export class LiveControlP2pRouter {
  private readonly tickets = new Map<string, TicketRecord>();
  private readonly sessionsById = new Map<string, ActiveSession>();
  private readonly sessionIdsByServer = new Map<string, Set<string>>();
  private hostAdapter: LiveControlP2pHostAdapter | null;
  private readonly resolveIceServers: (
    db: Database | null | undefined,
    ctx: EnterpriseIceServerAuthorityContext,
  ) => Promise<TurnIceServerAuthority>;
  private readonly handshakeTimeoutMs: number;
  private readonly ticketTtlMs: number;
  private readonly now: () => number;

  constructor(opts: LiveControlP2pRouterOptions = {}) {
    this.hostAdapter = opts.hostAdapter ?? null;
    this.resolveIceServers = opts.resolveIceServers ?? ((db, ctx) => resolveTurnIceServerAuthority(db, ctx));
    this.handshakeTimeoutMs = opts.handshakeTimeoutMs ?? LIVE_CONTROL_P2P_HANDSHAKE_TIMEOUT_MS;
    this.ticketTtlMs = opts.ticketTtlMs ?? LIVE_CONTROL_P2P_TICKET_TTL_MS;
    this.now = opts.now ?? (() => Date.now());
  }

  configureHostAdapter(adapter: LiveControlP2pHostAdapter): void {
    this.hostAdapter = adapter;
  }

  get activeSessionCount(): number {
    return this.sessionsById.size;
  }

  get outstandingTicketCount(): number {
    return this.tickets.size;
  }

  clearForTests(): void {
    for (const session of this.sessionsById.values()) {
      if (session.handshakeTimer) clearTimeout(session.handshakeTimer);
    }
    this.tickets.clear();
    this.sessionsById.clear();
    this.sessionIdsByServer.clear();
  }

  private sweepExpiredTickets(nowMs: number): void {
    for (const [token, record] of this.tickets) {
      if (record.expiresAt <= nowMs) {
        this.tickets.delete(token);
      }
    }
  }

  issueTicket(params: { userId: string; serverId: string }): { ticket: string; expiresInMs: number } {
    const nowMs = this.now();
    this.sweepExpiredTickets(nowMs);
    if (this.tickets.size >= MAX_OUTSTANDING_TICKETS) {
      const oldestKey = this.tickets.keys().next().value;
      if (oldestKey !== undefined) {
        this.tickets.delete(oldestKey);
      }
    }
    const ticket = randomBytes(24).toString('base64url');
    this.tickets.set(ticket, {
      userId: params.userId,
      serverId: params.serverId,
      expiresAt: nowMs + this.ticketTtlMs,
    });
    return { ticket, expiresInMs: this.ticketTtlMs };
  }

  consumeTicket(token: string, serverId: string): { userId: string; serverId: string } | null {
    if (!token || !serverId) return null;
    const record = this.tickets.get(token);
    if (!record) return null;
    // Delete atomically BEFORE expiry/serverId checks so replay is impossible.
    this.tickets.delete(token);
    if (record.expiresAt <= this.now()) return null;
    if (record.serverId !== serverId) return null;
    return { userId: record.userId, serverId: record.serverId };
  }

  private sendError(ws: SignalingSocketLike, code: LiveControlP2pErrorCode, message: string, sessionId?: string): void {
    safeSendJson(ws, {
      type: LIVE_CONTROL_P2P_MSG.ERROR,
      ...(sessionId ? { sessionId } : {}),
      code,
      message,
    });
  }

  private registerSession(session: ActiveSession): void {
    this.sessionsById.set(session.sessionId, session);
    let set = this.sessionIdsByServer.get(session.serverId);
    if (!set) {
      set = new Set();
      this.sessionIdsByServer.set(session.serverId, set);
    }
    set.add(session.sessionId);
  }

  private removeSession(sessionId: string): ActiveSession | null {
    const session = this.sessionsById.get(sessionId);
    if (!session) return null;
    this.sessionsById.delete(sessionId);
    if (session.handshakeTimer) {
      clearTimeout(session.handshakeTimer);
      session.handshakeTimer = null;
    }
    const set = this.sessionIdsByServer.get(session.serverId);
    if (set) {
      set.delete(sessionId);
      if (set.size === 0) this.sessionIdsByServer.delete(session.serverId);
    }
    return session;
  }

  private notifyHostStop(serverId: string, sessionId: string, reason: string): void {
    this.hostAdapter?.sendToHost(serverId, {
      type: LIVE_CONTROL_P2P_MSG.STOP,
      sessionId,
      reason: reason.slice(0, MAX_REASON_CHARS),
    });
  }

  handleClientConnection(
    ws: SignalingSocketLike,
    params: { userId: string; serverId: string; db?: Database | null },
  ): void {
    let activeSession: ActiveSession | null = null;
    let startInFlight = false;
    let socketClosed = false;

    const initialTimer = setTimeout(() => {
      if (!activeSession && !socketClosed) {
        this.sendError(ws, LIVE_CONTROL_P2P_ERROR.HANDSHAKE_TIMEOUT, 'Signaling start timeout');
        safeCloseSocket(ws, 4008, LIVE_CONTROL_P2P_ERROR.HANDSHAKE_TIMEOUT);
      }
    }, this.handshakeTimeoutMs);
    initialTimer.unref?.();

    const clearInitialTimer = () => {
      clearTimeout(initialTimer);
    };

    const cleanupOnClose = () => {
      if (socketClosed) return;
      socketClosed = true;
      clearInitialTimer();
      if (!activeSession) return;
      // Once the P2P DataChannel is established, clients may close their
      // signaling WebSocket without tearing down the active host session.
      if (activeSession.established) {
        activeSession.clientDetached = true;
        return;
      }
      const removed = this.removeSession(activeSession.sessionId);
      if (removed) {
        this.notifyHostStop(removed.serverId, removed.sessionId, 'client_disconnected');
      }
    };

    ws.on('close', cleanupOnClose);
    ws.on('error', () => {
      cleanupOnClose();
    });

    ws.on('message', (raw: unknown) => {
      const msg = decodeIncomingJson(raw);
      if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith(LIVE_CONTROL_P2P_MSG_PREFIX)) {
        this.sendError(ws, LIVE_CONTROL_P2P_ERROR.INVALID_REQUEST, 'Only live_control_p2p signaling frames are allowed');
        return;
      }

      if (msg.type === LIVE_CONTROL_P2P_MSG.START) {
        if (activeSession || startInFlight) {
          this.sendError(ws, LIVE_CONTROL_P2P_ERROR.INVALID_REQUEST, 'Session already started');
          return;
        }
        const portRes = msg.localPort === undefined || msg.localPort === null
          ? { ok: true as const, port: LIVE_CONTROL_P2P_DEFAULT_PORT }
          : validateLiveControlP2pLocalPort(msg.localPort);
        if (!portRes.ok) {
          this.sendError(ws, LIVE_CONTROL_P2P_ERROR.INVALID_REQUEST, portRes.error);
          safeCloseSocket(ws, 4000, LIVE_CONTROL_P2P_ERROR.INVALID_REQUEST);
          return;
        }
        const pathRes = msg.wsPath === undefined || msg.wsPath === null
          ? { ok: true as const, path: LIVE_CONTROL_P2P_DEFAULT_WS_PATH }
          : validateLiveControlP2pWsPath(msg.wsPath);
        if (!pathRes.ok) {
          this.sendError(ws, LIVE_CONTROL_P2P_ERROR.INVALID_REQUEST, pathRes.error);
          safeCloseSocket(ws, 4000, LIVE_CONTROL_P2P_ERROR.INVALID_REQUEST);
          return;
        }
        const subRes = validateLiveControlP2pSubprotocol(msg.subprotocol);
        if (!subRes.ok) {
          this.sendError(ws, LIVE_CONTROL_P2P_ERROR.INVALID_REQUEST, subRes.error);
          safeCloseSocket(ws, 4000, LIVE_CONTROL_P2P_ERROR.INVALID_REQUEST);
          return;
        }
        const takeover = msg.takeover === true;

        if (!this.hostAdapter?.isHostOnline(params.serverId)) {
          this.sendError(ws, LIVE_CONTROL_P2P_ERROR.HOST_OFFLINE, 'Target host is offline');
          safeCloseSocket(ws, 4004, LIVE_CONTROL_P2P_ERROR.HOST_OFFLINE);
          return;
        }
        if (!this.hostAdapter.hostHasCapability(params.serverId, LIVE_CONTROL_P2P_CAPABILITY)) {
          this.sendError(ws, LIVE_CONTROL_P2P_ERROR.HOST_UPGRADE_REQUIRED, 'Target host requires upgrade for P2P live control');
          safeCloseSocket(ws, 4005, LIVE_CONTROL_P2P_ERROR.HOST_UPGRADE_REQUIRED);
          return;
        }
        const existingForHost = this.sessionIdsByServer.get(params.serverId);
        if (!takeover && existingForHost && existingForHost.size >= MAX_ACTIVE_SESSIONS_PER_HOST) {
          this.sendError(ws, LIVE_CONTROL_P2P_ERROR.PROVIDER_BUSY, 'Too many active P2P sessions on target host');
          safeCloseSocket(ws, 4009, LIVE_CONTROL_P2P_ERROR.PROVIDER_BUSY);
          return;
        }

        startInFlight = true;
        clearInitialTimer();
        const sessionId = randomBytes(16).toString('hex');
        void this.resolveIceServers(params.db, {
          purpose: 'remote_desktop',
          userId: params.userId,
          serverId: params.serverId,
          sessionId,
        }).then((authority) => {
          startInFlight = false;
          if (socketClosed) return;
          if (!this.hostAdapter?.isHostOnline(params.serverId)) {
            this.sendError(ws, LIVE_CONTROL_P2P_ERROR.HOST_OFFLINE, 'Target host went offline', sessionId);
            safeCloseSocket(ws, 4004, LIVE_CONTROL_P2P_ERROR.HOST_OFFLINE);
            return;
          }
          if (!this.hostAdapter.hostHasCapability(params.serverId, LIVE_CONTROL_P2P_CAPABILITY)) {
            this.sendError(ws, LIVE_CONTROL_P2P_ERROR.HOST_UPGRADE_REQUIRED, 'Target host requires upgrade', sessionId);
            safeCloseSocket(ws, 4005, LIVE_CONTROL_P2P_ERROR.HOST_UPGRADE_REQUIRED);
            return;
          }

          const handshakeTimer = setTimeout(() => {
            const current = this.sessionsById.get(sessionId);
            if (!current || current.established) return;
            this.removeSession(sessionId);
            this.notifyHostStop(current.serverId, sessionId, LIVE_CONTROL_P2P_ERROR.HANDSHAKE_TIMEOUT);
            if (!current.clientDetached) {
              this.sendError(current.clientWs, LIVE_CONTROL_P2P_ERROR.HANDSHAKE_TIMEOUT, 'WebRTC handshake timed out', sessionId);
              safeCloseSocket(current.clientWs, 4008, LIVE_CONTROL_P2P_ERROR.HANDSHAKE_TIMEOUT);
            }
          }, this.handshakeTimeoutMs);
          handshakeTimer.unref?.();

          const session: ActiveSession = {
            sessionId,
            userId: params.userId,
            serverId: params.serverId,
            clientWs: ws,
            clientDetached: false,
            established: false,
            handshakeTimer,
          };
          this.registerSession(session);
          activeSession = session;

          const sent = this.hostAdapter.sendToHost(params.serverId, {
            type: LIVE_CONTROL_P2P_MSG.PREPARE,
            sessionId,
            localPort: portRes.port,
            wsPath: pathRes.path,
            subprotocol: subRes.subprotocol,
            takeover,
            iceServers: authority.iceServers,
            ...(authority.credentialExpiresAt !== undefined ? { credentialExpiresAt: authority.credentialExpiresAt } : {}),
            ...(authority.relayBitrateCapBps !== undefined ? { relayBitrateCapBps: authority.relayBitrateCapBps } : {}),
          });
          if (!sent) {
            this.removeSession(sessionId);
            activeSession = null;
            this.sendError(ws, LIVE_CONTROL_P2P_ERROR.HOST_OFFLINE, 'Failed to deliver prepare frame to host', sessionId);
            safeCloseSocket(ws, 4004, LIVE_CONTROL_P2P_ERROR.HOST_OFFLINE);
            return;
          }

          safeSendJson(ws, {
            type: LIVE_CONTROL_P2P_MSG.AUTHORIZED,
            sessionId,
            serverId: params.serverId,
            iceServers: authority.iceServers,
            ...(authority.credentialExpiresAt !== undefined ? { credentialExpiresAt: authority.credentialExpiresAt } : {}),
            ...(authority.relayBitrateCapBps !== undefined ? { relayBitrateCapBps: authority.relayBitrateCapBps } : {}),
          });
        }).catch(() => {
          startInFlight = false;
          if (!socketClosed) {
            this.sendError(ws, LIVE_CONTROL_P2P_ERROR.INTERNAL_ERROR, 'Failed to resolve ICE servers');
            safeCloseSocket(ws, 1011, LIVE_CONTROL_P2P_ERROR.INTERNAL_ERROR);
          }
        });
        return;
      }

      if (!activeSession || msg.sessionId !== activeSession.sessionId) {
        this.sendError(ws, LIVE_CONTROL_P2P_ERROR.INVALID_REQUEST, 'Invalid or missing sessionId');
        return;
      }

      if (msg.type === LIVE_CONTROL_P2P_MSG.OFFER) {
        const sdp = parseSdpPayload(msg.sdp, 'offer');
        if (!sdp) {
          this.sendError(ws, LIVE_CONTROL_P2P_ERROR.INVALID_REQUEST, 'Invalid SDP offer', activeSession.sessionId);
          return;
        }
        this.hostAdapter?.sendToHost(activeSession.serverId, {
          type: LIVE_CONTROL_P2P_MSG.OFFER,
          sessionId: activeSession.sessionId,
          sdp,
        });
        return;
      }

      if (msg.type === LIVE_CONTROL_P2P_MSG.ICE) {
        const candidate = parseIceCandidatePayload(msg.candidate);
        if (!candidate) {
          this.sendError(ws, LIVE_CONTROL_P2P_ERROR.INVALID_REQUEST, 'Invalid ICE candidate', activeSession.sessionId);
          return;
        }
        this.hostAdapter?.sendToHost(activeSession.serverId, {
          type: LIVE_CONTROL_P2P_MSG.ICE,
          sessionId: activeSession.sessionId,
          candidate,
        });
        return;
      }

      if (msg.type === LIVE_CONTROL_P2P_MSG.STOP) {
        const reason = typeof msg.reason === 'string' ? msg.reason.slice(0, MAX_REASON_CHARS) : 'client_stop';
        const removed = this.removeSession(activeSession.sessionId);
        if (removed) {
          this.notifyHostStop(removed.serverId, removed.sessionId, reason);
        }
        activeSession = null;
        safeCloseSocket(ws, 1000, 'stopped');
        return;
      }

      this.sendError(ws, LIVE_CONTROL_P2P_ERROR.INVALID_REQUEST, 'Unsupported client signaling message', activeSession.sessionId);
    });
  }

  /**
   * Handle an inbound `live_control_p2p.*` message from an authenticated host
   * (Controlled Node or Daemon). Returns `true` if the message belonged to the
   * `live_control_p2p.` namespace and was consumed.
   */
  handleHostMessage(serverId: string, msg: Record<string, unknown>): boolean {
    if (typeof msg.type !== 'string' || !msg.type.startsWith(LIVE_CONTROL_P2P_MSG_PREFIX)) {
      return false;
    }
    if (!HOST_ALLOWED_TYPES.has(msg.type)) {
      return true;
    }
    const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
    if (!sessionId) return true;
    const session = this.sessionsById.get(sessionId);
    if (!session || session.serverId !== serverId) return true;

    if (msg.type === LIVE_CONTROL_P2P_MSG.ANSWER) {
      const sdp = parseSdpPayload(msg.sdp, 'answer');
      if (!sdp) return true;
      if (!session.clientDetached) {
        safeSendJson(session.clientWs, {
          type: LIVE_CONTROL_P2P_MSG.ANSWER,
          sessionId,
          sdp,
        });
      }
      return true;
    }

    if (msg.type === LIVE_CONTROL_P2P_MSG.ICE) {
      const candidate = parseIceCandidatePayload(msg.candidate);
      if (!candidate) return true;
      if (!session.clientDetached) {
        safeSendJson(session.clientWs, {
          type: LIVE_CONTROL_P2P_MSG.ICE,
          sessionId,
          candidate,
        });
      }
      return true;
    }

    if (msg.type === LIVE_CONTROL_P2P_MSG.STATUS) {
      const state = typeof msg.state === 'string' ? msg.state : '';
      if (!VALID_STATUS_STATES.has(state)) return true;
      // Only consider the session fully established once the host has BOTH
      // opened the DataChannel and connected to its local upstream WS.
      if (state === LIVE_CONTROL_P2P_STATUS.UPSTREAM_CONNECTED) {
        session.established = true;
        if (session.handshakeTimer) {
          clearTimeout(session.handshakeTimer);
          session.handshakeTimer = null;
        }
      }
      if (!session.clientDetached) {
        safeSendJson(session.clientWs, {
          type: LIVE_CONTROL_P2P_MSG.STATUS,
          sessionId,
          state,
          ...(typeof msg.detail === 'string' ? { detail: msg.detail.slice(0, MAX_REASON_CHARS) } : {}),
        });
      }
      if (state === LIVE_CONTROL_P2P_STATUS.CLOSED) {
        this.removeSession(sessionId);
      }
      return true;
    }

    if (msg.type === LIVE_CONTROL_P2P_MSG.ERROR) {
      const code = typeof msg.code === 'string' && VALID_ERROR_CODES.has(msg.code)
        ? (msg.code as LiveControlP2pErrorCode)
        : LIVE_CONTROL_P2P_ERROR.INTERNAL_ERROR;
      const message = typeof msg.message === 'string' ? msg.message.slice(0, MAX_REASON_CHARS) : code;
      if (!session.clientDetached) {
        this.sendError(session.clientWs, code, message, sessionId);
      }
      if (
        !session.established
        || code === LIVE_CONTROL_P2P_ERROR.PROVIDER_BUSY
        || code === LIVE_CONTROL_P2P_ERROR.P2P_CONNECT_FAILED
        || code === LIVE_CONTROL_P2P_ERROR.INVALID_REQUEST
        || code === LIVE_CONTROL_P2P_ERROR.HANDSHAKE_TIMEOUT
      ) {
        this.removeSession(sessionId);
      }
      return true;
    }

    if (msg.type === LIVE_CONTROL_P2P_MSG.STOP) {
      if (!session.clientDetached) {
        safeSendJson(session.clientWs, {
          type: LIVE_CONTROL_P2P_MSG.STOP,
          sessionId,
          ...(typeof msg.reason === 'string' ? { reason: msg.reason.slice(0, MAX_REASON_CHARS) } : {}),
        });
        safeCloseSocket(session.clientWs, 1000, 'host_stop');
      }
      this.removeSession(sessionId);
      return true;
    }

    return true;
  }

  handleHostDisconnected(serverId: string): void {
    const ids = this.sessionIdsByServer.get(serverId);
    if (!ids) return;
    for (const sessionId of [...ids]) {
      const session = this.removeSession(sessionId);
      if (session && !session.clientDetached) {
        this.sendError(session.clientWs, LIVE_CONTROL_P2P_ERROR.HOST_OFFLINE, 'Host disconnected', sessionId);
        safeCloseSocket(session.clientWs, 4004, LIVE_CONTROL_P2P_ERROR.HOST_OFFLINE);
      }
    }
  }
}

export const defaultLiveControlP2pRouter = new LiveControlP2pRouter();

function rejectUpgrade(socket: Duplex, statusLine: string): void {
  try {
    socket.write(`HTTP/1.1 ${statusLine}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
  } catch {
    // ignore
  }
  try {
    socket.destroy();
  } catch {
    // ignore
  }
}

export function handleLiveControlP2pWsUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  url: URL,
  wss: WebSocketServer,
  env: Env,
  validateOriginFn: (origin: string, e: Env) => boolean,
  router: LiveControlP2pRouter = defaultLiveControlP2pRouter,
): void {
  const origin = req.headers['origin'] ?? '';
  if (origin && !validateOriginFn(origin, env)) {
    rejectUpgrade(socket, '403 Forbidden');
    return;
  }
  const serverId = url.searchParams.get('serverId')?.trim() ?? '';
  const ticket = url.searchParams.get('ticket')?.trim() ?? '';
  const entry = router.consumeTicket(ticket, serverId);
  if (!entry) {
    rejectUpgrade(socket, '401 Unauthorized');
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
    router.handleClientConnection(ws, {
      userId: entry.userId,
      serverId: entry.serverId,
      db: env.DB,
    });
  });
}
