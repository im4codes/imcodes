/**
 * WebSocket-compatible WebRTC DataChannel adapter for account-shared
 * MiniCPM-o realtime connections.
 *
 * Compatible with `MiniCpmOLiveControlProvider`'s `createWebSocket` hook:
 * - Pulls a single-use signaling ticket (`fetchLiveControlP2pTicket`) and builds
 *   the signaling WS URL from the active API base origin (`buildApiWsUrl`) so
 *   split-origin / native mobile / PC clients always hit the ticket-issuing host.
 * - Fires `open` and closes the signaling WS ONLY after BOTH the ordered
 *   DataChannel (`imcodes-lc-realtime`) AND the host's local upstream WS are
 *   ready (`dcOpen && upstreamReady`), preventing premature signaling teardown
 *   and lost initial `session.init` frames.
 * - Buffers bounded outbound payloads during `resetUpstream()` until
 *   `UPSTREAM_READY` arrives, and maps initial refusal or unexpected upstream
 *   close to standard WebSocket `error`/`close` events.
 * - Checks BOTH local and remote candidates on the selected candidate pair
 *   (preferring `transport.selectedCandidatePairId`) in `getRouteKind()`.
 */
import {
  LIVE_CONTROL_P2P_CHANNEL,
  LIVE_CONTROL_P2P_DEFAULT_PORT,
  LIVE_CONTROL_P2P_DEFAULT_SUBPROTOCOL,
  LIVE_CONTROL_P2P_DEFAULT_WS_PATH,
  LIVE_CONTROL_P2P_ERROR,
  LIVE_CONTROL_P2P_FRAME_TYPE,
  LIVE_CONTROL_P2P_HANDSHAKE_TIMEOUT_MS,
  LIVE_CONTROL_P2P_MAX_PENDING_OUTBOUND_BYTES,
  LIVE_CONTROL_P2P_MAX_PENDING_OUTBOUND_FRAMES,
  LIVE_CONTROL_P2P_MSG,
  LIVE_CONTROL_P2P_STATUS,
  LiveControlP2pReassembler,
  decodeLiveControlP2pUtf8,
  encodeLiveControlP2pControlFrame,
  encodeLiveControlP2pTextChunks,
  type LiveControlP2pErrorCode,
  type LiveControlP2pTicketResponse,
} from '@shared/live-control-p2p.js';
import { buildApiWsUrl } from '../../api.js';
import { fetchLiveControlP2pTicket } from '../../api/live-control.js';

export type P2pRouteKind = 'direct' | 'relay' | 'unknown';

export interface P2pRealtimeWebSocketOptions {
  hostServerId: string;
  localPort?: number;
  wsPath?: string;
  subprotocol?: string | null;
  takeover?: boolean;
  handshakeTimeoutMs?: number;
  resetTimeoutMs?: number;
  fetchTicket?: (hostServerId: string) => Promise<LiveControlP2pTicketResponse>;
  createSignalingSocket?: (url: string) => WebSocket;
  createPeerConnection?: (config: RTCConfiguration) => RTCPeerConnection;
  onRouteKind?: (kind: P2pRouteKind) => void;
  onUpstreamStatus?: (state: 'ready' | 'closed', detail?: string) => void;
}

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const WS_CLOSING = 2;
const WS_CLOSED = 3;

const KNOWN_ERROR_MAP: Record<string, LiveControlP2pErrorCode> = {
  [LIVE_CONTROL_P2P_ERROR.HOST_OFFLINE]: LIVE_CONTROL_P2P_ERROR.HOST_OFFLINE,
  [LIVE_CONTROL_P2P_ERROR.HOST_UPGRADE_REQUIRED]: LIVE_CONTROL_P2P_ERROR.HOST_UPGRADE_REQUIRED,
  [LIVE_CONTROL_P2P_ERROR.PROVIDER_BUSY]: LIVE_CONTROL_P2P_ERROR.PROVIDER_BUSY,
  [LIVE_CONTROL_P2P_ERROR.UPSTREAM_CONNECT_FAILED]: LIVE_CONTROL_P2P_ERROR.UPSTREAM_CONNECT_FAILED,
  [LIVE_CONTROL_P2P_ERROR.P2P_CONNECT_FAILED]: LIVE_CONTROL_P2P_ERROR.P2P_CONNECT_FAILED,
  [LIVE_CONTROL_P2P_ERROR.HANDSHAKE_TIMEOUT]: LIVE_CONTROL_P2P_ERROR.HANDSHAKE_TIMEOUT,
  [LIVE_CONTROL_P2P_ERROR.UNAUTHORIZED]: LIVE_CONTROL_P2P_ERROR.UNAUTHORIZED,
  [LIVE_CONTROL_P2P_ERROR.FORBIDDEN]: LIVE_CONTROL_P2P_ERROR.FORBIDDEN,
  [LIVE_CONTROL_P2P_ERROR.INVALID_TICKET]: LIVE_CONTROL_P2P_ERROR.INVALID_TICKET,
};

function mapP2pErrorCode(raw: unknown): LiveControlP2pErrorCode {
  if (typeof raw === 'string' && raw in KNOWN_ERROR_MAP) {
    return KNOWN_ERROR_MAP[raw]!;
  }
  if (raw instanceof Error) {
    for (const key of Object.keys(KNOWN_ERROR_MAP)) {
      if (raw.message.includes(key)) return KNOWN_ERROR_MAP[key]!;
    }
  }
  return LIVE_CONTROL_P2P_ERROR.P2P_CONNECT_FAILED;
}

function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export class P2pRealtimeWebSocket implements WebSocket {
  readonly CONNECTING = WS_CONNECTING;
  readonly OPEN = WS_OPEN;
  readonly CLOSING = WS_CLOSING;
  readonly CLOSED = WS_CLOSED;
  readonly url: string;
  readonly protocol: string;
  readonly extensions = '';
  binaryType: BinaryType = 'arraybuffer';

  readyState: 0 | 1 | 2 | 3 = WS_CONNECTING;
  onopen: ((this: WebSocket, ev: Event) => unknown) | null = null;
  onmessage: ((this: WebSocket, ev: MessageEvent) => unknown) | null = null;
  onerror: ((this: WebSocket, ev: Event) => unknown) | null = null;
  onclose: ((this: WebSocket, ev: CloseEvent) => unknown) | null = null;

  private readonly listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  private readonly opts: P2pRealtimeWebSocketOptions;
  private readonly reassembler = new LiveControlP2pReassembler();
  private msgSeq = 1;
  private sessionId: string | null = null;
  private signalingWs: WebSocket | null = null;
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private routeKind: P2pRouteKind = 'unknown';
  private closedFlag = false;
  private openedFlag = false;
  private dcOpen = false;
  private dcUpstreamReady = false;
  private signalingUpstreamConnected = false;
  private resettingUpstream = false;
  private activeResetMsgId: number | null = null;
  private resetTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingOutbound: string[] = [];
  private pendingOutboundBytes = 0;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingIce: RTCIceCandidateInit[] = [];
  private remoteDescSet = false;
  private lastErrorCode: LiveControlP2pErrorCode | null = null;

  constructor(opts: P2pRealtimeWebSocketOptions) {
    this.opts = opts;
    const port = opts.localPort ?? LIVE_CONTROL_P2P_DEFAULT_PORT;
    const wsPath = opts.wsPath ?? LIVE_CONTROL_P2P_DEFAULT_WS_PATH;
    this.url = `p2p://${opts.hostServerId}:${port}${wsPath}`;
    this.protocol = opts.subprotocol ?? LIVE_CONTROL_P2P_DEFAULT_SUBPROTOCOL;
    void this.start();
  }

  get bufferedAmount(): number {
    return this.dc?.bufferedAmount ?? 0;
  }

  getRouteKind(): P2pRouteKind {
    return this.routeKind;
  }

  getLastErrorCode(): LiveControlP2pErrorCode | null {
    return this.lastErrorCode;
  }

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    _options?: boolean | AddEventListenerOptions,
  ): void {
    if (!listener) return;
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    _options?: boolean | EventListenerOptions,
  ): void {
    if (!listener) return;
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event: Event): boolean {
    const handler = (this as unknown as Record<string, ((this: WebSocket, ev: Event) => unknown) | null>)[`on${event.type}`];
    if (typeof handler === 'function') {
      handler.call(this, event);
    }
    const set = this.listeners.get(event.type);
    if (set) {
      for (const listener of [...set]) {
        if (typeof listener === 'function') {
          listener.call(this, event);
        } else {
          listener.handleEvent(event);
        }
      }
    }
    return !event.defaultPrevented;
  }

  private sendRawTextNow(text: string): void {
    if (!this.dc || this.dc.readyState !== 'open') {
      throw new Error('P2pRealtimeWebSocket is not open');
    }
    const chunks = encodeLiveControlP2pTextChunks(text, this.msgSeq++ >>> 0);
    for (const chunk of chunks) {
      this.dc.send(chunk as unknown as ArrayBufferView<ArrayBuffer>);
    }
  }

  private bufferOutbound(text: string): void {
    const len = utf8ByteLength(text);
    if (len > LIVE_CONTROL_P2P_MAX_PENDING_OUTBOUND_BYTES) return;
    while (
      this.pendingOutbound.length >= LIVE_CONTROL_P2P_MAX_PENDING_OUTBOUND_FRAMES
      || this.pendingOutboundBytes + len > LIVE_CONTROL_P2P_MAX_PENDING_OUTBOUND_BYTES
    ) {
      const dropped = this.pendingOutbound.shift();
      if (dropped !== undefined) {
        this.pendingOutboundBytes = Math.max(0, this.pendingOutboundBytes - utf8ByteLength(dropped));
      } else {
        break;
      }
    }
    this.pendingOutbound.push(text);
    this.pendingOutboundBytes += len;
  }

  private flushPendingOutbound(): void {
    if (!this.dc || this.dc.readyState !== 'open') return;
    while (this.pendingOutbound.length > 0) {
      const text = this.pendingOutbound.shift()!;
      this.pendingOutboundBytes = Math.max(0, this.pendingOutboundBytes - utf8ByteLength(text));
      this.sendRawTextNow(text);
    }
  }

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    if (this.readyState !== WS_OPEN || !this.dc || this.dc.readyState !== 'open') {
      throw new Error('P2pRealtimeWebSocket is not open');
    }
    const text = typeof data === 'string'
      ? data
      : new TextDecoder().decode(toUint8Array(data) ?? new Uint8Array(0));
    if (this.resettingUpstream) {
      this.bufferOutbound(text);
      return;
    }
    this.sendRawTextNow(text);
  }

  resetUpstream(): boolean {
    if (this.readyState !== WS_OPEN || !this.dc || this.dc.readyState !== 'open') {
      return false;
    }
    // Allow only one in-flight reset at a time so callers cannot strand or clobber correlation state.
    if (this.activeResetMsgId !== null) {
      return false;
    }
    const resetMsgId = this.msgSeq++ >>> 0;
    this.activeResetMsgId = resetMsgId;
    this.resettingUpstream = true;
    const timeoutMs = this.opts.resetTimeoutMs ?? (LIVE_CONTROL_P2P_HANDSHAKE_TIMEOUT_MS > 10_000 ? 10_000 : LIVE_CONTROL_P2P_HANDSHAKE_TIMEOUT_MS);
    this.resetTimer = setTimeout(() => {
      this.resetTimer = null;
      if (this.closedFlag || this.activeResetMsgId !== resetMsgId) return;
      this.fail(LIVE_CONTROL_P2P_ERROR.UPSTREAM_CONNECT_FAILED, 'upstream_reset_timeout');
    }, timeoutMs);
    const frame = encodeLiveControlP2pControlFrame(
      LIVE_CONTROL_P2P_FRAME_TYPE.RESET_UPSTREAM,
      resetMsgId,
    );
    this.dc.send(frame as unknown as ArrayBufferView<ArrayBuffer>);
    return true;
  }

  close(code = 1000, reason = ''): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    this.readyState = WS_CLOSING;
    if (this.signalingWs && this.signalingWs.readyState === WS_OPEN && this.sessionId) {
      try {
        this.signalingWs.send(JSON.stringify({
          type: LIVE_CONTROL_P2P_MSG.STOP,
          sessionId: this.sessionId,
          reason: reason || 'client_close',
        }));
      } catch {
        // ignore
      }
    }
    this.cleanupResources();
    this.readyState = WS_CLOSED;
    this.emitClose(code, reason);
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  private clearResetTimer(): void {
    if (this.resetTimer) {
      clearTimeout(this.resetTimer);
      this.resetTimer = null;
    }
  }

  private cleanupSignalingSocket(): void {
    const ws = this.signalingWs;
    this.signalingWs = null;
    if (!ws) return;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    try {
      if (ws.readyState === WS_OPEN || ws.readyState === WS_CONNECTING) {
        ws.close(1000, 'p2p_open');
      }
    } catch {
      // ignore
    }
  }

  private cleanupResources(): void {
    this.clearHandshakeTimer();
    this.clearResetTimer();
    this.activeResetMsgId = null;
    this.resettingUpstream = false;
    this.pendingOutbound = [];
    this.pendingOutboundBytes = 0;
    this.reassembler.clear();
    this.cleanupSignalingSocket();
    const dc = this.dc;
    this.dc = null;
    if (dc) {
      dc.onopen = null;
      dc.onmessage = null;
      dc.onerror = null;
      dc.onclose = null;
      try { dc.close(); } catch { /* ignore */ }
    }
    const pc = this.pc;
    this.pc = null;
    if (pc) {
      pc.onicecandidate = null;
      pc.onconnectionstatechange = null;
      try { pc.close(); } catch { /* ignore */ }
    }
  }

  private emitError(code: LiveControlP2pErrorCode, message?: string): void {
    this.lastErrorCode = code;
    const ev = new Event('error');
    (ev as unknown as { code: string; message: string }).code = code;
    (ev as unknown as { code: string; message: string }).message = message ?? code;
    this.dispatchEvent(ev);
  }

  private emitClose(code: number, reason: string): void {
    const ev = typeof CloseEvent === 'function'
      ? new CloseEvent('close', { code, reason, wasClean: code === 1000 })
      : Object.assign(new Event('close'), { code, reason, wasClean: code === 1000 });
    this.dispatchEvent(ev);
  }

  private fail(code: LiveControlP2pErrorCode, message?: string): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    this.readyState = WS_CLOSED;
    this.cleanupResources();
    this.emitError(code, message);
    this.emitClose(1006, code);
  }

  private maybeCompleteOpen(): void {
    // Require ALL THREE signals before firing open and closing signaling WS:
    // 1. DataChannel is open
    // 2. Host's initial DataChannel UPSTREAM_READY frame has arrived (prevents late initial READY colliding with reset)
    // 3. Server-relayed signaling STATUS.UPSTREAM_CONNECTED has arrived (guarantees server marked session established)
    if (
      this.closedFlag
      || this.openedFlag
      || !this.dcOpen
      || !this.dcUpstreamReady
      || !this.signalingUpstreamConnected
    ) {
      return;
    }
    this.openedFlag = true;
    this.readyState = WS_OPEN;
    this.clearHandshakeTimer();
    this.cleanupSignalingSocket();
    if (this.pc) {
      void this.detectRouteKind(this.pc);
    }
    this.dispatchEvent(new Event('open'));
  }

  private async detectRouteKind(pc: RTCPeerConnection): Promise<void> {
    if (typeof pc.getStats !== 'function') return;
    try {
      const stats = await pc.getStats();
      const byId = new Map<string, Record<string, unknown>>();
      const entries: Array<Record<string, unknown>> = [];
      stats.forEach((report) => {
        const rec = report as unknown as Record<string, unknown>;
        entries.push(rec);
        if (typeof rec.id === 'string') {
          byId.set(rec.id, rec);
        }
      });

      let selectedPair: Record<string, unknown> | undefined;
      for (const r of entries) {
        if (r.type === 'transport' && typeof r.selectedCandidatePairId === 'string') {
          const found = byId.get(r.selectedCandidatePairId);
          if (found) {
            selectedPair = found;
            break;
          }
        }
      }
      if (!selectedPair) {
        selectedPair = entries.find((r) => r.type === 'candidate-pair' && r.selected === true);
      }
      if (!selectedPair) {
        const nominated = entries.filter(
          (r) => r.type === 'candidate-pair' && r.nominated === true && r.state === 'succeeded',
        );
        // If multiple nominated pairs exist without an authoritative selected pair, stay unknown.
        if (nominated.length === 1) {
          selectedPair = nominated[0];
        }
      }
      if (!selectedPair) return;

      const localCand = typeof selectedPair.localCandidateId === 'string'
        ? byId.get(selectedPair.localCandidateId)
        : undefined;
      const remoteCand = typeof selectedPair.remoteCandidateId === 'string'
        ? byId.get(selectedPair.remoteCandidateId)
        : undefined;
      const localType = typeof localCand?.candidateType === 'string' ? localCand.candidateType.toLowerCase() : '';
      const remoteType = typeof remoteCand?.candidateType === 'string' ? remoteCand.candidateType.toLowerCase() : '';

      if (localType === 'relay' || remoteType === 'relay') {
        this.routeKind = 'relay';
        this.opts.onRouteKind?.('relay');
      } else if (localType && remoteType) {
        this.routeKind = 'direct';
        this.opts.onRouteKind?.('direct');
      }
    } catch {
      // keep unknown route kind
    }
  }

  private async start(): Promise<void> {
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null;
      if (!this.openedFlag && !this.closedFlag) {
        this.fail(LIVE_CONTROL_P2P_ERROR.HANDSHAKE_TIMEOUT, 'P2P live-control handshake timed out');
      }
    }, this.opts.handshakeTimeoutMs ?? LIVE_CONTROL_P2P_HANDSHAKE_TIMEOUT_MS);

    let ticket: LiveControlP2pTicketResponse;
    try {
      const fetcher = this.opts.fetchTicket ?? ((id: string) => fetchLiveControlP2pTicket(id));
      ticket = await fetcher(this.opts.hostServerId);
    } catch (err) {
      this.fail(mapP2pErrorCode(err), err instanceof Error ? err.message : String(err));
      return;
    }
    if (this.closedFlag) return;

    const sigUrl = buildApiWsUrl(ticket.wsPath, ticket.ticket);
    const sigWs = this.opts.createSignalingSocket
      ? this.opts.createSignalingSocket(sigUrl)
      : new WebSocket(sigUrl);
    this.signalingWs = sigWs;

    sigWs.onopen = () => {
      if (this.closedFlag) return;
      sigWs.send(JSON.stringify({
        type: LIVE_CONTROL_P2P_MSG.START,
        localPort: this.opts.localPort ?? LIVE_CONTROL_P2P_DEFAULT_PORT,
        wsPath: this.opts.wsPath ?? LIVE_CONTROL_P2P_DEFAULT_WS_PATH,
        subprotocol: this.opts.subprotocol ?? LIVE_CONTROL_P2P_DEFAULT_SUBPROTOCOL,
        takeover: this.opts.takeover === true,
      }));
    };

    sigWs.onmessage = (ev: MessageEvent) => {
      if (this.closedFlag) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      void this.handleSignalingMessage(msg);
    };

    sigWs.onerror = () => {
      if (!this.openedFlag && !this.closedFlag) {
        this.fail(LIVE_CONTROL_P2P_ERROR.P2P_CONNECT_FAILED, 'Signaling socket error');
      }
    };

    sigWs.onclose = (ev: CloseEvent) => {
      if (this.openedFlag || this.closedFlag) return;
      this.fail(
        mapP2pErrorCode(ev.reason),
        ev.reason || 'Signaling closed before DataChannel and upstream were ready',
      );
    };
  }

  private async handleSignalingMessage(msg: Record<string, unknown>): Promise<void> {
    const type = typeof msg.type === 'string' ? msg.type : '';
    if (type === LIVE_CONTROL_P2P_MSG.ERROR) {
      const code = mapP2pErrorCode(msg.code);
      this.fail(code, typeof msg.message === 'string' ? msg.message : code);
      return;
    }

    if (type === LIVE_CONTROL_P2P_MSG.STATUS) {
      const state = typeof msg.state === 'string' ? msg.state : '';
      if (state === LIVE_CONTROL_P2P_STATUS.UPSTREAM_CONNECTED) {
        this.signalingUpstreamConnected = true;
        this.maybeCompleteOpen();
      } else if (state === LIVE_CONTROL_P2P_STATUS.UPSTREAM_CLOSED && !this.openedFlag) {
        this.fail(
          LIVE_CONTROL_P2P_ERROR.UPSTREAM_CONNECT_FAILED,
          typeof msg.detail === 'string' ? msg.detail : 'Upstream closed before ready',
        );
      }
      return;
    }

    if (type === LIVE_CONTROL_P2P_MSG.AUTHORIZED) {
      const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
      if (!sessionId) {
        this.fail(LIVE_CONTROL_P2P_ERROR.P2P_CONNECT_FAILED, 'Missing sessionId');
        return;
      }
      this.sessionId = sessionId;
      const iceServers = Array.isArray(msg.iceServers) ? (msg.iceServers as RTCIceServer[]) : [];
      const pc = this.opts.createPeerConnection
        ? this.opts.createPeerConnection({ iceServers })
        : new RTCPeerConnection({ iceServers });
      this.pc = pc;

      pc.onicecandidate = (ev: RTCPeerConnectionIceEvent) => {
        if (this.closedFlag || !ev.candidate || !this.signalingWs || this.signalingWs.readyState !== WS_OPEN) return;
        const init = typeof ev.candidate.toJSON === 'function'
          ? ev.candidate.toJSON()
          : {
              candidate: ev.candidate.candidate,
              sdpMid: ev.candidate.sdpMid,
              sdpMLineIndex: ev.candidate.sdpMLineIndex,
            };
        this.signalingWs.send(JSON.stringify({
          type: LIVE_CONTROL_P2P_MSG.ICE,
          sessionId,
          candidate: init,
        }));
      };

      pc.onconnectionstatechange = () => {
        if (this.closedFlag) return;
        const st = pc.connectionState;
        if (st === 'failed' || st === 'closed') {
          this.fail(LIVE_CONTROL_P2P_ERROR.P2P_CONNECT_FAILED, `PeerConnection ${st}`);
        }
      };

      const dc = pc.createDataChannel(LIVE_CONTROL_P2P_CHANNEL, { ordered: true });
      dc.binaryType = 'arraybuffer';
      this.dc = dc;

      dc.onopen = () => {
        if (this.closedFlag) return;
        this.dcOpen = true;
        this.maybeCompleteOpen();
      };

      dc.onmessage = (ev: MessageEvent) => {
        if (this.closedFlag) return;
        const bytes = toUint8Array(ev.data);
        if (!bytes) return;
        const res = this.reassembler.push(bytes);
        if (res.kind !== 'complete') return;
        const { frameType, payload } = res.message;
        if (frameType === LIVE_CONTROL_P2P_FRAME_TYPE.TEXT) {
          const decoded = decodeLiveControlP2pUtf8(payload);
          if (decoded.ok) {
            this.dispatchEvent(new MessageEvent('message', { data: decoded.text }));
          }
        } else if (frameType === LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_READY) {
          if (!this.openedFlag) {
            this.dcUpstreamReady = true;
            this.maybeCompleteOpen();
            this.opts.onUpstreamStatus?.('ready');
          } else if (this.resettingUpstream && res.message.msgId === this.activeResetMsgId) {
            this.clearResetTimer();
            this.activeResetMsgId = null;
            this.resettingUpstream = false;
            this.flushPendingOutbound();
            this.opts.onUpstreamStatus?.('ready');
          }
          // Ignore stale/mismatched UPSTREAM_READY frames during an active reset.
        } else if (frameType === LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_CLOSED) {
          const decoded = decodeLiveControlP2pUtf8(payload);
          const detail = decoded.ok ? decoded.text : undefined;
          if (!this.openedFlag) {
            this.opts.onUpstreamStatus?.('closed', detail);
            this.fail(LIVE_CONTROL_P2P_ERROR.UPSTREAM_CONNECT_FAILED, detail || 'Upstream connect failed');
          } else if (this.resettingUpstream) {
            // Only fail the active reset when the CLOSED frame correlates to it (or untagged legacy 0).
            if (res.message.msgId === this.activeResetMsgId || res.message.msgId === 0) {
              this.opts.onUpstreamStatus?.('closed', detail);
              this.fail(LIVE_CONTROL_P2P_ERROR.UPSTREAM_CONNECT_FAILED, detail || 'Upstream reset failed');
            }
          } else {
            this.opts.onUpstreamStatus?.('closed', detail);
            this.fail(LIVE_CONTROL_P2P_ERROR.UPSTREAM_CONNECT_FAILED, detail || 'Upstream closed');
          }
        }
      };

      dc.onerror = () => {
        if (!this.openedFlag && !this.closedFlag) {
          this.fail(LIVE_CONTROL_P2P_ERROR.P2P_CONNECT_FAILED, 'DataChannel error');
        }
      };

      dc.onclose = () => {
        if (!this.closedFlag) {
          this.closedFlag = true;
          this.readyState = WS_CLOSED;
          this.cleanupResources();
          this.emitClose(1000, 'datachannel_closed');
        }
      };

      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        if (this.closedFlag || !this.signalingWs || this.signalingWs.readyState !== WS_OPEN) return;
        this.signalingWs.send(JSON.stringify({
          type: LIVE_CONTROL_P2P_MSG.OFFER,
          sessionId,
          sdp: { type: 'offer', sdp: offer.sdp ?? '' },
        }));
      } catch (err) {
        this.fail(LIVE_CONTROL_P2P_ERROR.P2P_CONNECT_FAILED, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (type === LIVE_CONTROL_P2P_MSG.ANSWER && this.pc) {
      const sdp = msg.sdp as RTCSessionDescriptionInit | undefined;
      if (!sdp?.sdp) return;
      try {
        await this.pc.setRemoteDescription({ type: 'answer', sdp: sdp.sdp });
        this.remoteDescSet = true;
        const queued = this.pendingIce.splice(0, this.pendingIce.length);
        for (const cand of queued) {
          await this.pc.addIceCandidate(cand).catch(() => {});
        }
      } catch (err) {
        this.fail(LIVE_CONTROL_P2P_ERROR.P2P_CONNECT_FAILED, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (type === LIVE_CONTROL_P2P_MSG.ICE && this.pc) {
      const cand = msg.candidate as RTCIceCandidateInit | undefined;
      if (!cand?.candidate) return;
      if (this.remoteDescSet) {
        await this.pc.addIceCandidate(cand).catch(() => {});
      } else if (this.pendingIce.length < 64) {
        this.pendingIce.push(cand);
      }
      return;
    }

    if (type === LIVE_CONTROL_P2P_MSG.STOP && !this.openedFlag) {
      this.fail(LIVE_CONTROL_P2P_ERROR.SESSION_CLOSED, typeof msg.reason === 'string' ? msg.reason : 'host_stop');
    }
  }
}
