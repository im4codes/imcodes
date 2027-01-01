import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  LIVE_CONTROL_P2P_CHANNEL,
  LIVE_CONTROL_P2P_ERROR,
  LIVE_CONTROL_P2P_FRAME_TYPE,
  LIVE_CONTROL_P2P_MSG,
  LiveControlP2pReassembler,
  decodeLiveControlP2pUtf8,
  encodeLiveControlP2pControlFrame,
  encodeLiveControlP2pTextChunks,
} from '../../shared/live-control-p2p.js';
import {
  DaemonLiveControlP2pManager,
  toDaemonIceServers,
  type DaemonNodeDataChannelLike,
  type DaemonP2pDataChannelLike,
  type DaemonP2pPeerConnectionLike,
} from '../../src/daemon/live-control-p2p.js';

class FakeDataChannel implements DaemonP2pDataChannelLike {
  private openCb: (() => void) | null = null;
  private closeCb: (() => void) | null = null;
  private errCb: ((err: string) => void) | null = null;
  private msgCb: ((msg: string | Buffer | ArrayBuffer) => void) | null = null;
  open = true;
  closed = false;
  sent: Uint8Array[] = [];

  constructor(private readonly label: string) {}
  getLabel(): string { return this.label; }
  isOpen(): boolean { return this.open && !this.closed; }
  sendMessageBinary(buffer: Buffer | Uint8Array): boolean {
    if (!this.isOpen()) return false;
    this.sent.push(new Uint8Array(buffer));
    return true;
  }
  close(): void {
    this.open = false;
    this.closed = true;
    this.closeCb?.();
  }
  onOpen(cb: () => void): void { this.openCb = cb; }
  onClosed(cb: () => void): void { this.closeCb = cb; }
  onError(cb: (err: string) => void): void { this.errCb = cb; }
  onMessage(cb: (msg: string | Buffer | ArrayBuffer) => void): void { this.msgCb = cb; }

  triggerOpen(): void { this.openCb?.(); }
  triggerMessage(buf: Uint8Array): void { this.msgCb?.(Buffer.from(buf)); }
  triggerError(err: string): void { this.errCb?.(err); }
}

class FakePeerConnection implements DaemonP2pPeerConnectionLike {
  private localDescCb: ((sdp: string, type: 'offer' | 'answer' | 'pranswer' | 'rollback') => void) | null = null;
  private localCandCb: ((cand: string, mid: string) => void) | null = null;
  private stateCb: ((state: string) => void) | null = null;
  private dcCb: ((dc: DaemonP2pDataChannelLike) => void) | null = null;
  remoteCandidates: Array<{ candidate: string; mid: string }> = [];
  closed = false;
  remoteDesc: string | null = null;

  close(): void { this.closed = true; }
  setLocalDescription(): void {
    this.localDescCb?.('v=0\r\nanswer', 'answer');
  }
  setRemoteDescription(sdp: string): void {
    this.remoteDesc = sdp;
  }
  addRemoteCandidate(candidate: string, mid: string): void {
    this.remoteCandidates.push({ candidate, mid });
  }
  onLocalDescription(cb: (sdp: string, type: 'offer' | 'answer' | 'pranswer' | 'rollback') => void): void {
    this.localDescCb = cb;
  }
  onLocalCandidate(cb: (candidate: string, mid: string) => void): void {
    this.localCandCb = cb;
  }
  onStateChange(cb: (state: string) => void): void {
    this.stateCb = cb;
  }
  onDataChannel(cb: (dc: DaemonP2pDataChannelLike) => void): void {
    this.dcCb = cb;
  }

  triggerDataChannel(dc: FakeDataChannel): void { this.dcCb?.(dc); }
  triggerCandidate(cand: string, mid: string): void { this.localCandCb?.(cand, mid); }
  triggerState(state: string): void { this.stateCb?.(state); }
}

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 3_000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitFor timed out');
}

describe('daemon/live-control-p2p', () => {
  it('converts ICE servers cleanly and degrades safely when node-datachannel is unavailable', () => {
    const converted = toDaemonIceServers([
      { urls: 'stun:stun.example.com:3478' },
      { urls: ['turn:turn.example.com:3478?transport=tcp'], username: 'u', credential: 'p' },
      { urls: 'turn:missing-auth.example.com:3478' },
    ]);
    expect(converted).toEqual([
      'stun:stun.example.com:3478',
      { hostname: 'turn.example.com', port: 3478, username: 'u', password: 'p', relayType: 'TurnTcp' },
    ]);

    const signals: Array<Record<string, unknown>> = [];
    const manager = new DaemonLiveControlP2pManager({ getRtc: () => null, deferNativeClose: false });
    manager.handleMessage({ type: LIVE_CONTROL_P2P_MSG.PREPARE, sessionId: 's1' }, (m) => signals.push(m));
    expect(signals[0]).toMatchObject({
      type: LIVE_CONTROL_P2P_MSG.ERROR,
      code: LIVE_CONTROL_P2P_ERROR.HOST_UPGRADE_REQUIRED,
    });
  });

  it('bridges loopback WS with 200KB chunking, RESET_UPSTREAM, PING/PONG, provider_busy, and takeover', async () => {
    let connCount = 0;
    let seenSubproto = '';
    const httpServer = createServer();
    const wss = new WebSocketServer({
      server: httpServer,
      handleProtocols: (protos) => {
        const first = [...protos][0] ?? '';
        seenSubproto = first;
        return first || false;
      },
    });
    wss.on('connection', (ws) => {
      const id = ++connCount;
      ws.on('message', (data) => {
        ws.send(JSON.stringify({ connId: id, subproto: seenSubproto, payload: data.toString('utf8') }));
      });
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const peers: FakePeerConnection[] = [];
      const rtc: DaemonNodeDataChannelLike = {
        PeerConnection: class {
          constructor() {
            const p = new FakePeerConnection();
            peers.push(p);
            return p;
          }
        },
      };
      const signals: Array<Record<string, unknown>> = [];
      const emit = (m: Record<string, unknown>) => signals.push(m);
      const manager = new DaemonLiveControlP2pManager({
        getRtc: () => rtc,
        disconnectGraceMs: 50,
        deferNativeClose: false,
      });

      // Invalid SSRF path rejected before creating PeerConnection
      manager.handleMessage({
        type: LIVE_CONTROL_P2P_MSG.PREPARE,
        sessionId: 'bad',
        localPort: port,
        wsPath: '//evil.com/v1',
      }, emit);
      expect(signals.at(-1)).toMatchObject({ type: LIVE_CONTROL_P2P_MSG.ERROR, code: LIVE_CONTROL_P2P_ERROR.INVALID_REQUEST });
      expect(peers).toHaveLength(0);

      // Prepare s1
      manager.handleMessage({
        type: LIVE_CONTROL_P2P_MSG.PREPARE,
        sessionId: 's1',
        localPort: port,
        wsPath: '/v1/realtime',
        subprotocol: 'map.realtime',
        iceServers: [],
      }, emit);
      expect(manager.activeSessionId()).toBe('s1');

      // Busy without takeover
      manager.handleMessage({
        type: LIVE_CONTROL_P2P_MSG.PREPARE,
        sessionId: 's-busy',
        localPort: port,
        wsPath: '/v1/realtime',
      }, emit);
      expect(signals.at(-1)).toMatchObject({ type: LIVE_CONTROL_P2P_MSG.ERROR, sessionId: 's-busy', code: LIVE_CONTROL_P2P_ERROR.PROVIDER_BUSY });

      // Takeover replaces s1 cleanly
      manager.handleMessage({
        type: LIVE_CONTROL_P2P_MSG.PREPARE,
        sessionId: 's2',
        localPort: port,
        wsPath: '/v1/realtime',
        subprotocol: 'map.realtime',
        takeover: true,
      }, emit);
      expect(peers[0]?.closed).toBe(true);
      expect(manager.activeSessionId()).toBe('s2');

      const peer = peers[1]!;
      // ICE buffered until offer arrives
      manager.handleMessage({
        type: LIVE_CONTROL_P2P_MSG.ICE,
        sessionId: 's2',
        candidate: { candidate: 'candidate:1', sdpMid: '0' },
      }, emit);
      expect(peer.remoteCandidates).toHaveLength(0);

      manager.handleMessage({
        type: LIVE_CONTROL_P2P_MSG.OFFER,
        sessionId: 's2',
        sdp: { type: 'offer', sdp: 'v=0\r\noffer' },
      }, emit);
      expect(peer.remoteCandidates).toEqual([{ candidate: 'candidate:1', mid: '0' }]);
      expect(signals.some((m) => m.type === LIVE_CONTROL_P2P_MSG.ANSWER && m.sessionId === 's2')).toBe(true);

      // Open DataChannel and wait for upstream connection #1
      const dc = new FakeDataChannel(LIVE_CONTROL_P2P_CHANNEL);
      peer.triggerDataChannel(dc);
      dc.triggerOpen();
      await waitFor(() => signals.some((m) => m.type === LIVE_CONTROL_P2P_MSG.STATUS && m.state === 'upstream_connected'));

      // Send 200KB frame via chunked binary frames
      const big = 'Q'.repeat(200_000);
      for (const chunk of encodeLiveControlP2pTextChunks(big, 1)) {
        dc.triggerMessage(chunk);
      }

      const reasm = new LiveControlP2pReassembler();
      let echoed: Record<string, unknown> | null = null;
      await waitFor(() => {
        while (dc.sent.length > 0) {
          const res = reasm.push(dc.sent.shift()!);
          if (res.kind === 'complete' && res.message.frameType === LIVE_CONTROL_P2P_FRAME_TYPE.TEXT) {
            const textRes = decodeLiveControlP2pUtf8(res.message.payload);
            if (textRes.ok) echoed = JSON.parse(textRes.text) as Record<string, unknown>;
          }
        }
        return echoed;
      });
      expect(echoed).toMatchObject({ connId: 1, subproto: 'map.realtime' });
      expect(String((echoed as Record<string, unknown>).payload)).toHaveLength(200_000);

      // PING -> PONG
      dc.triggerMessage(encodeLiveControlP2pControlFrame(LIVE_CONTROL_P2P_FRAME_TYPE.PING, 7));
      let gotPong = false;
      await waitFor(() => {
        while (dc.sent.length > 0) {
          const res = reasm.push(dc.sent.shift()!);
          if (res.kind === 'complete' && res.message.frameType === LIVE_CONTROL_P2P_FRAME_TYPE.PONG) {
            gotPong = res.message.msgId === 7;
          }
        }
        return gotPong;
      });

      // RESET_UPSTREAM -> UPSTREAM_READY + connection #2
      dc.triggerMessage(encodeLiveControlP2pControlFrame(LIVE_CONTROL_P2P_FRAME_TYPE.RESET_UPSTREAM, 8));
      let gotReady = false;
      await waitFor(() => {
        while (dc.sent.length > 0) {
          const res = reasm.push(dc.sent.shift()!);
          if (res.kind === 'complete' && res.message.frameType === LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_READY) {
            gotReady = true;
          }
        }
        return gotReady;
      });
      expect(connCount).toBe(2);

      // Peer close tears down session cleanly
      peer.triggerState('closed');
      expect(manager.isActive()).toBe(false);
      expect(peer.closed).toBe(true);
    } finally {
      wss.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
