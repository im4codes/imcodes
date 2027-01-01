/**
 * Node.js Daemon host-side bridge for account-shared Live Control WebRTC P2P
 * direct DataChannel sessions.
 *
 * Parity with `crates/imcodes-edge/src/live_control_p2p.rs`:
 * - Reuses `shared/live-control-p2p.ts` constants, binary 16 KiB framing,
 *   reassembler, and strict loopback validation (zero hardcoded duplicates).
 * - Advertises `LIVE_CONTROL_P2P_CAPABILITY` only when `node-datachannel` loads;
 *   degrades silently otherwise.
 * - Dials ONLY `ws://127.0.0.1:{localPort}{wsPath}` with optional
 *   `Sec-WebSocket-Protocol` (zero SSRF).
 * - Single active session: returns `provider_busy` without `takeover: true`,
 *   gracefully tears down the previous session when `takeover: true`.
 * - Supports `RESET_UPSTREAM (0x02)` -> `UPSTREAM_READY (0x06)` in-place WS
 *   reconnect and `PING` -> `PONG`.
 */
import WebSocket from 'ws';
import {
  LIVE_CONTROL_P2P_CHANNEL,
  LIVE_CONTROL_P2P_DEFAULT_PORT,
  LIVE_CONTROL_P2P_DEFAULT_WS_PATH,
  LIVE_CONTROL_P2P_DISCONNECT_GRACE_MS,
  LIVE_CONTROL_P2P_ERROR,
  LIVE_CONTROL_P2P_FRAME_TYPE,
  LIVE_CONTROL_P2P_MSG,
  LIVE_CONTROL_P2P_MSG_PREFIX,
  LiveControlP2pReassembler,
  buildLiveControlP2pLoopbackUrl,
  decodeLiveControlP2pUtf8,
  encodeLiveControlP2pControlFrame,
  encodeLiveControlP2pTextChunks,
  validateLiveControlP2pLocalPort,
  validateLiveControlP2pSubprotocol,
  validateLiveControlP2pWsPath,
  type LiveControlP2pIceServer,
} from '../../shared/live-control-p2p.js';

type NodeDataChannelDescriptionType = 'offer' | 'answer' | 'pranswer' | 'rollback';

interface NodeDataChannelIceServerConfig {
  hostname: string;
  port: number;
  username: string;
  password: string;
  relayType: 'TurnUdp' | 'TurnTcp' | 'TurnTls';
}

export interface DaemonP2pDataChannelLike {
  getLabel(): string;
  sendMessageBinary(buffer: Buffer | Uint8Array): boolean;
  isOpen(): boolean;
  close(): void;
  onOpen(cb: () => void): void;
  onClosed(cb: () => void): void;
  onError(cb: (err: string) => void): void;
  onMessage(cb: (msg: string | Buffer | ArrayBuffer) => void): void;
}

export interface DaemonP2pPeerConnectionLike {
  close(): void;
  setLocalDescription(type?: NodeDataChannelDescriptionType): void;
  setRemoteDescription(sdp: string, type: NodeDataChannelDescriptionType): void;
  addRemoteCandidate(candidate: string, mid: string): void;
  onLocalDescription(cb: (sdp: string, type: NodeDataChannelDescriptionType) => void): void;
  onLocalCandidate(cb: (candidate: string, mid: string) => void): void;
  onStateChange(cb: (state: string) => void): void;
  onDataChannel(cb: (dc: DaemonP2pDataChannelLike) => void): void;
}

export interface DaemonNodeDataChannelLike {
  PeerConnection: new (
    peerName: string,
    config: { iceServers: Array<string | NodeDataChannelIceServerConfig> },
  ) => DaemonP2pPeerConnectionLike;
}

const TURN_URL_RE = /^(turns?):(\[[0-9a-f:]+\]|[^:/?#]+)(?::(\d+))?(?:\?transport=(udp|tcp))?$/i;
const UPSTREAM_CONNECT_TIMEOUT_MS = 5_000;

let loadedRtc: DaemonNodeDataChannelLike | null = null;
let loadAttempted = false;

export async function initializeLiveControlP2p(): Promise<boolean> {
  if (loadAttempted) return loadedRtc !== null;
  loadAttempted = true;
  try {
    const specifier = 'node-datachannel';
    const mod = (await import(specifier)) as unknown as DaemonNodeDataChannelLike;
    if (mod && typeof mod.PeerConnection === 'function') {
      loadedRtc = mod;
    }
  } catch {
    loadedRtc = null;
  }
  return loadedRtc !== null;
}

export function isLiveControlP2pAvailable(): boolean {
  return loadedRtc !== null;
}

export function toDaemonIceServers(
  iceServers: readonly LiveControlP2pIceServer[] | undefined,
): Array<string | NodeDataChannelIceServerConfig> {
  if (!Array.isArray(iceServers)) return [];
  const out: Array<string | NodeDataChannelIceServerConfig> = [];
  for (const entry of iceServers) {
    const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
    for (const rawUrl of urls) {
      if (typeof rawUrl !== 'string' || !rawUrl) continue;
      if (/^stuns?:/i.test(rawUrl)) {
        out.push(rawUrl);
        continue;
      }
      const match = TURN_URL_RE.exec(rawUrl);
      if (!match || !entry.username || !entry.credential) continue;
      const secure = match[1]!.toLowerCase() === 'turns';
      const port = Number(match[3] ?? (secure ? 5349 : 3478));
      if (!Number.isInteger(port) || port < 1 || port > 65_535) continue;
      out.push({
        hostname: match[2]!.replace(/^\[|\]$/g, ''),
        port,
        username: entry.username,
        password: entry.credential,
        relayType: secure ? 'TurnTls' : match[4]?.toLowerCase() === 'tcp' ? 'TurnTcp' : 'TurnUdp',
      });
    }
  }
  return out;
}

interface DaemonLiveControlP2pSession {
  sessionId: string;
  localPort: number;
  wsPath: string;
  subprotocol: string | null;
  peer: DaemonP2pPeerConnectionLike;
  dc: DaemonP2pDataChannelLike | null;
  upstream: WebSocket | null;
  upstreamConnectTimer: ReturnType<typeof setTimeout> | null;
  disconnectTimer: ReturnType<typeof setTimeout> | null;
  pendingIce: Array<{ candidate: string; mid: string }>;
  remoteDescSet: boolean;
  msgSeq: number;
  reassembler: LiveControlP2pReassembler;
  closed: boolean;
  sendSignal: (msg: Record<string, unknown>) => void;
}

export interface DaemonLiveControlP2pOptions {
  getRtc?: () => DaemonNodeDataChannelLike | null;
  createUpstreamWebSocket?: (url: string, subprotocol: string | null) => WebSocket;
  disconnectGraceMs?: number;
  deferNativeClose?: boolean;
}

function toUint8Array(raw: string | Buffer | ArrayBuffer): Uint8Array | null {
  if (typeof raw === 'string') return null;
  if (Buffer.isBuffer(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  return null;
}

export class DaemonLiveControlP2pManager {
  private active: DaemonLiveControlP2pSession | null = null;
  private readonly getRtc: () => DaemonNodeDataChannelLike | null;
  private readonly createUpstreamWs: (url: string, subprotocol: string | null) => WebSocket;
  private readonly disconnectGraceMs: number;
  private readonly deferNativeClose: boolean;

  constructor(opts: DaemonLiveControlP2pOptions = {}) {
    this.getRtc = opts.getRtc ?? (() => loadedRtc);
    this.createUpstreamWs = opts.createUpstreamWebSocket ?? ((url, subprotocol) => (
      subprotocol ? new WebSocket(url, subprotocol) : new WebSocket(url)
    ));
    this.disconnectGraceMs = opts.disconnectGraceMs ?? LIVE_CONTROL_P2P_DISCONNECT_GRACE_MS;
    this.deferNativeClose = opts.deferNativeClose ?? true;
  }

  isActive(): boolean {
    return this.active !== null && !this.active.closed;
  }

  activeSessionId(): string | null {
    return this.active && !this.active.closed ? this.active.sessionId : null;
  }

  closeAll(reason = 'shutdown'): void {
    if (this.active) {
      const sess = this.active;
      this.active = null;
      this.teardownSession(sess, reason, false);
    }
  }

  private clearUpstream(session: DaemonLiveControlP2pSession): void {
    if (session.upstreamConnectTimer) {
      clearTimeout(session.upstreamConnectTimer);
      session.upstreamConnectTimer = null;
    }
    const ws = session.upstream;
    session.upstream = null;
    if (ws) {
      ws.removeAllListeners();
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      } catch {
        // ignore close error
      }
    }
  }

  private sendDcText(session: DaemonLiveControlP2pSession, text: string): void {
    const dc = session.dc;
    if (!dc || session.closed || !dc.isOpen()) return;
    const msgId = session.msgSeq++;
    try {
      const chunks = encodeLiveControlP2pTextChunks(text, msgId >>> 0);
      for (const chunk of chunks) {
        dc.sendMessageBinary(chunk);
      }
    } catch {
      // ignore send failure for oversized/closing channel
    }
  }

  private sendDcControl(
    session: DaemonLiveControlP2pSession,
    frameType: Exclude<(typeof LIVE_CONTROL_P2P_FRAME_TYPE)[keyof typeof LIVE_CONTROL_P2P_FRAME_TYPE], typeof LIVE_CONTROL_P2P_FRAME_TYPE.TEXT>,
    msgId: number,
    reason?: string,
  ): void {
    const dc = session.dc;
    if (!dc || session.closed || !dc.isOpen()) return;
    try {
      dc.sendMessageBinary(encodeLiveControlP2pControlFrame(frameType, msgId >>> 0, reason));
    } catch {
      // ignore
    }
  }

  private connectUpstream(session: DaemonLiveControlP2pSession, isReset: boolean): void {
    if (session.closed) return;
    this.clearUpstream(session);
    const url = buildLiveControlP2pLoopbackUrl(session.localPort, session.wsPath);
    let ws: WebSocket;
    try {
      ws = this.createUpstreamWs(url, session.subprotocol);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      session.sendSignal({
        type: LIVE_CONTROL_P2P_MSG.ERROR,
        sessionId: session.sessionId,
        code: LIVE_CONTROL_P2P_ERROR.UPSTREAM_CONNECT_FAILED,
        message: detail,
      });
      this.sendDcControl(session, LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_CLOSED, session.msgSeq++, detail);
      return;
    }
    session.upstream = ws;
    session.upstreamConnectTimer = setTimeout(() => {
      if (session.upstream !== ws || session.closed) return;
      if (ws.readyState !== WebSocket.OPEN) {
        this.clearUpstream(session);
        session.sendSignal({
          type: LIVE_CONTROL_P2P_MSG.ERROR,
          sessionId: session.sessionId,
          code: LIVE_CONTROL_P2P_ERROR.UPSTREAM_CONNECT_FAILED,
          message: 'upstream_connect_timeout',
        });
        this.sendDcControl(
          session,
          LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_CLOSED,
          session.msgSeq++,
          'upstream_connect_timeout',
        );
      }
    }, UPSTREAM_CONNECT_TIMEOUT_MS);
    session.upstreamConnectTimer.unref?.();

    ws.on('open', () => {
      if (session.upstream !== ws || session.closed) return;
      if (session.upstreamConnectTimer) {
        clearTimeout(session.upstreamConnectTimer);
        session.upstreamConnectTimer = null;
      }
      session.sendSignal({
        type: LIVE_CONTROL_P2P_MSG.STATUS,
        sessionId: session.sessionId,
        state: 'upstream_connected',
      });
      if (isReset) {
        this.sendDcControl(session, LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_READY, session.msgSeq++);
      }
    });

    ws.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
      if (session.upstream !== ws || session.closed) return;
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        const decoded = decodeLiveControlP2pUtf8(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
        if (decoded.ok) {
          this.sendDcText(session, decoded.text);
        }
        return;
      }
      const text = typeof data === 'string'
        ? data
        : Buffer.isBuffer(data)
          ? data.toString('utf8')
          : Array.isArray(data)
            ? Buffer.concat(data).toString('utf8')
            : Buffer.from(data).toString('utf8');
      this.sendDcText(session, text);
    });

    ws.on('error', (err: Error) => {
      if (session.upstream !== ws || session.closed) return;
      session.sendSignal({
        type: LIVE_CONTROL_P2P_MSG.ERROR,
        sessionId: session.sessionId,
        code: LIVE_CONTROL_P2P_ERROR.UPSTREAM_CONNECT_FAILED,
        message: err.message,
      });
    });

    ws.on('close', () => {
      if (session.upstream !== ws || session.closed) return;
      this.clearUpstream(session);
      this.sendDcControl(session, LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_CLOSED, session.msgSeq++, 'upstream_closed');
      session.sendSignal({
        type: LIVE_CONTROL_P2P_MSG.STATUS,
        sessionId: session.sessionId,
        state: 'upstream_closed',
      });
    });
  }

  private teardownSession(session: DaemonLiveControlP2pSession, reason: string, emitSignal: boolean): void {
    if (session.closed) return;
    session.closed = true;
    if (this.active === session) {
      this.active = null;
    }
    if (session.disconnectTimer) {
      clearTimeout(session.disconnectTimer);
      session.disconnectTimer = null;
    }
    session.reassembler.clear();
    this.clearUpstream(session);
    const dc = session.dc;
    session.dc = null;
    const closeHandles = () => {
      try { dc?.close(); } catch { /* ignore */ }
      try { session.peer.close(); } catch { /* ignore */ }
    };
    if (this.deferNativeClose) {
      // Defer close past the active native callback frame to avoid the
      // node-datachannel 0.32.3 ThreadSafeCallback teardown race.
      setImmediate(closeHandles);
    } else {
      closeHandles();
    }
    if (emitSignal) {
      session.sendSignal({
        type: LIVE_CONTROL_P2P_MSG.STATUS,
        sessionId: session.sessionId,
        state: 'closed',
        detail: reason,
      });
    }
  }

  handleMessage(msg: Record<string, unknown>, sendSignal: (payload: Record<string, unknown>) => void): boolean {
    const type = typeof msg.type === 'string' ? msg.type : '';
    if (!type.startsWith(LIVE_CONTROL_P2P_MSG_PREFIX)) return false;
    const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
    if (!sessionId) return true;

    switch (type) {
      case LIVE_CONTROL_P2P_MSG.PREPARE:
        this.handlePrepare(msg, sessionId, sendSignal);
        break;
      case LIVE_CONTROL_P2P_MSG.OFFER:
        this.handleOffer(msg, sessionId, sendSignal);
        break;
      case LIVE_CONTROL_P2P_MSG.ICE:
        this.handleIce(msg, sessionId);
        break;
      case LIVE_CONTROL_P2P_MSG.STOP:
        if (this.active && this.active.sessionId === sessionId) {
          this.teardownSession(this.active, 'stopped', true);
        }
        break;
      default:
        break;
    }
    return true;
  }

  private handlePrepare(
    msg: Record<string, unknown>,
    sessionId: string,
    sendSignal: (payload: Record<string, unknown>) => void,
  ): void {
    const rtc = this.getRtc();
    if (!rtc) {
      sendSignal({
        type: LIVE_CONTROL_P2P_MSG.ERROR,
        sessionId,
        code: LIVE_CONTROL_P2P_ERROR.HOST_UPGRADE_REQUIRED,
        message: 'node-datachannel is unavailable on this daemon',
      });
      return;
    }
    const portRes = msg.localPort === undefined || msg.localPort === null
      ? { ok: true as const, port: LIVE_CONTROL_P2P_DEFAULT_PORT }
      : validateLiveControlP2pLocalPort(msg.localPort);
    if (!portRes.ok) {
      sendSignal({ type: LIVE_CONTROL_P2P_MSG.ERROR, sessionId, code: LIVE_CONTROL_P2P_ERROR.INVALID_REQUEST, message: portRes.error });
      return;
    }
    const pathRes = msg.wsPath === undefined || msg.wsPath === null
      ? { ok: true as const, path: LIVE_CONTROL_P2P_DEFAULT_WS_PATH }
      : validateLiveControlP2pWsPath(msg.wsPath);
    if (!pathRes.ok) {
      sendSignal({ type: LIVE_CONTROL_P2P_MSG.ERROR, sessionId, code: LIVE_CONTROL_P2P_ERROR.INVALID_REQUEST, message: pathRes.error });
      return;
    }
    const subRes = validateLiveControlP2pSubprotocol(msg.subprotocol);
    if (!subRes.ok) {
      sendSignal({ type: LIVE_CONTROL_P2P_MSG.ERROR, sessionId, code: LIVE_CONTROL_P2P_ERROR.INVALID_REQUEST, message: subRes.error });
      return;
    }
    const takeover = msg.takeover === true;
    if (this.active && !this.active.closed) {
      if (!takeover) {
        sendSignal({
          type: LIVE_CONTROL_P2P_MSG.ERROR,
          sessionId,
          code: LIVE_CONTROL_P2P_ERROR.PROVIDER_BUSY,
          message: 'Another live-control P2P session is already active',
        });
        return;
      }
      this.teardownSession(this.active, 'takeover', true);
    }

    let peer: DaemonP2pPeerConnectionLike;
    try {
      peer = new rtc.PeerConnection(`imcodes-lc-p2p-${sessionId.slice(0, 12)}`, {
        iceServers: toDaemonIceServers(msg.iceServers as LiveControlP2pIceServer[] | undefined),
      });
    } catch (err) {
      sendSignal({
        type: LIVE_CONTROL_P2P_MSG.ERROR,
        sessionId,
        code: LIVE_CONTROL_P2P_ERROR.P2P_CONNECT_FAILED,
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const session: DaemonLiveControlP2pSession = {
      sessionId,
      localPort: portRes.port,
      wsPath: pathRes.path,
      subprotocol: subRes.subprotocol,
      peer,
      dc: null,
      upstream: null,
      upstreamConnectTimer: null,
      disconnectTimer: null,
      pendingIce: [],
      remoteDescSet: false,
      msgSeq: 1,
      reassembler: new LiveControlP2pReassembler(),
      closed: false,
      sendSignal,
    };
    this.active = session;

    peer.onLocalDescription((sdp, type) => {
      if (session.closed || type !== 'answer') return;
      session.sendSignal({
        type: LIVE_CONTROL_P2P_MSG.ANSWER,
        sessionId,
        sdp: { type: 'answer', sdp },
      });
    });

    peer.onLocalCandidate((candidate, mid) => {
      if (session.closed || !candidate) return;
      session.sendSignal({
        type: LIVE_CONTROL_P2P_MSG.ICE,
        sessionId,
        candidate: {
          candidate,
          sdpMid: mid,
        },
      });
    });

    peer.onStateChange((state) => {
      if (session.closed) return;
      const lower = state.toLowerCase();
      if (lower === 'connected') {
        if (session.disconnectTimer) {
          clearTimeout(session.disconnectTimer);
          session.disconnectTimer = null;
        }
      } else if (lower === 'disconnected') {
        if (!session.disconnectTimer) {
          session.disconnectTimer = setTimeout(() => {
            session.disconnectTimer = null;
            this.teardownSession(session, 'peer_disconnected', true);
          }, this.disconnectGraceMs);
          session.disconnectTimer.unref?.();
        }
      } else if (lower === 'failed' || lower === 'closed') {
        this.teardownSession(session, `peer_${lower}`, true);
      }
    });

    peer.onDataChannel((dc) => {
      if (session.closed || dc.getLabel() !== LIVE_CONTROL_P2P_CHANNEL) return;
      session.dc = dc;

      dc.onOpen(() => {
        if (session.closed) return;
        session.sendSignal({
          type: LIVE_CONTROL_P2P_MSG.STATUS,
          sessionId,
          state: 'ready',
        });
        this.connectUpstream(session, false);
      });

      dc.onMessage((raw) => {
        if (session.closed) return;
        const bytes = toUint8Array(raw);
        if (!bytes) return;
        const res = session.reassembler.push(bytes);
        if (res.kind !== 'complete') return;
        if (res.message.frameType === LIVE_CONTROL_P2P_FRAME_TYPE.TEXT) {
          const decoded = decodeLiveControlP2pUtf8(res.message.payload);
          if (decoded.ok && session.upstream?.readyState === WebSocket.OPEN) {
            try {
              session.upstream.send(decoded.text);
            } catch {
              // ignore send error on closing upstream
            }
          }
        } else if (res.message.frameType === LIVE_CONTROL_P2P_FRAME_TYPE.RESET_UPSTREAM) {
          this.connectUpstream(session, true);
        } else if (res.message.frameType === LIVE_CONTROL_P2P_FRAME_TYPE.PING) {
          this.sendDcControl(session, LIVE_CONTROL_P2P_FRAME_TYPE.PONG, res.message.msgId);
        }
      });

      dc.onClosed(() => {
        if (!session.closed) {
          this.teardownSession(session, 'datachannel_closed', true);
        }
      });

      dc.onError(() => {
        // State transition / close will handle cleanup cleanly.
      });
    });

    sendSignal({
      type: LIVE_CONTROL_P2P_MSG.STATUS,
      sessionId,
      state: 'preparing',
    });
  }

  private handleOffer(
    msg: Record<string, unknown>,
    sessionId: string,
    sendSignal: (payload: Record<string, unknown>) => void,
  ): void {
    const session = this.active;
    if (!session || session.closed || session.sessionId !== sessionId) {
      sendSignal({
        type: LIVE_CONTROL_P2P_MSG.ERROR,
        sessionId,
        code: LIVE_CONTROL_P2P_ERROR.INVALID_REQUEST,
        message: 'Unknown sessionId for offer',
      });
      return;
    }
    const sdpObj = msg.sdp as { sdp?: unknown } | undefined;
    const sdp = typeof sdpObj?.sdp === 'string' ? sdpObj.sdp : '';
    if (!sdp) {
      sendSignal({
        type: LIVE_CONTROL_P2P_MSG.ERROR,
        sessionId,
        code: LIVE_CONTROL_P2P_ERROR.INVALID_REQUEST,
        message: 'Missing SDP offer',
      });
      return;
    }
    try {
      session.peer.setRemoteDescription(sdp, 'offer');
      session.remoteDescSet = true;
      const queued = session.pendingIce.splice(0, session.pendingIce.length);
      for (const item of queued) {
        session.peer.addRemoteCandidate(item.candidate, item.mid);
      }
      session.peer.setLocalDescription('answer');
    } catch (err) {
      sendSignal({
        type: LIVE_CONTROL_P2P_MSG.ERROR,
        sessionId,
        code: LIVE_CONTROL_P2P_ERROR.P2P_CONNECT_FAILED,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private handleIce(msg: Record<string, unknown>, sessionId: string): void {
    const session = this.active;
    if (!session || session.closed || session.sessionId !== sessionId) return;
    const candObj = msg.candidate as { candidate?: unknown; sdpMid?: unknown; sdpMLineIndex?: unknown } | undefined;
    const candidate = typeof candObj?.candidate === 'string' ? candObj.candidate : '';
    if (!candidate) return;
    const mid = typeof candObj?.sdpMid === 'string'
      ? candObj.sdpMid
      : typeof candObj?.sdpMLineIndex === 'number'
        ? String(candObj.sdpMLineIndex)
        : '0';
    if (session.remoteDescSet) {
      try {
        session.peer.addRemoteCandidate(candidate, mid);
      } catch {
        // ignore invalid remote candidate
      }
    } else if (session.pendingIce.length < 64) {
      session.pendingIce.push({ candidate, mid });
    }
  }
}

export const defaultDaemonLiveControlP2pManager = new DaemonLiveControlP2pManager();
