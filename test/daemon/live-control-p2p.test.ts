import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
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

const execFileAsync = promisify(execFile);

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
  setLocalDescCalls = 0;

  close(): void { this.closed = true; }
  setLocalDescription(): void {
    this.setLocalDescCalls += 1;
    throw new Error('DaemonLiveControlP2pManager must rely on auto-answer, not setLocalDescription("answer")');
  }
  setRemoteDescription(sdp: string): void {
    this.remoteDesc = sdp;
    // Mirror real node-datachannel auto-negotiation behavior.
    this.localDescCb?.('v=0\r\nanswer', 'answer');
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

  it('bridges loopback WS with buffered initial session.init, 200KB chunking, RESET_UPSTREAM, PING/PONG, provider_busy, and takeover', async () => {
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
      expect(peer.setLocalDescCalls).toBe(0);
      expect(peer.remoteCandidates).toEqual([{ candidate: 'candidate:1', mid: '0' }]);
      expect(signals.filter((m) => m.type === LIVE_CONTROL_P2P_MSG.ANSWER && m.sessionId === 's2')).toHaveLength(1);

      const dc = new FakeDataChannel(LIVE_CONTROL_P2P_CHANNEL);
      peer.triggerDataChannel(dc);
      dc.triggerOpen();
      // Send initial session.init immediately while upstream is still dialing -> must be buffered & flushed!
      for (const chunk of encodeLiveControlP2pTextChunks('{"type":"session.init"}', 1)) {
        dc.triggerMessage(chunk);
      }

      const reasm = new LiveControlP2pReassembler();
      let gotInitReady = false;
      let initEcho: Record<string, unknown> | null = null;
      await waitFor(() => {
        while (dc.sent.length > 0) {
          const res = reasm.push(dc.sent.shift()!);
          if (res.kind === 'complete') {
            if (res.message.frameType === LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_READY) {
              gotInitReady = true;
            } else if (res.message.frameType === LIVE_CONTROL_P2P_FRAME_TYPE.TEXT) {
              const textRes = decodeLiveControlP2pUtf8(res.message.payload);
              if (textRes.ok) initEcho = JSON.parse(textRes.text) as Record<string, unknown>;
            }
          }
        }
        return gotInitReady && initEcho;
      });
      expect(initEcho).toMatchObject({ connId: 1, subproto: 'map.realtime', payload: '{"type":"session.init"}' });

      // Send 200KB frame via chunked binary frames
      const big = 'Q'.repeat(200_000);
      for (const chunk of encodeLiveControlP2pTextChunks(big, 2)) {
        dc.triggerMessage(chunk);
      }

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

      // RESET_UPSTREAM -> UPSTREAM_READY echoing exact reset msgId + connection #2
      dc.triggerMessage(encodeLiveControlP2pControlFrame(LIVE_CONTROL_P2P_FRAME_TYPE.RESET_UPSTREAM, 8));
      let gotResetReady = false;
      await waitFor(() => {
        while (dc.sent.length > 0) {
          const res = reasm.push(dc.sent.shift()!);
          if (res.kind === 'complete' && res.message.frameType === LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_READY) {
            gotResetReady = res.message.msgId === 8;
          }
        }
        return gotResetReady;
      });
      expect(connCount).toBe(2);

      peer.triggerState('closed');
      expect(manager.isActive()).toBe(false);
      expect(peer.closed).toBe(true);
    } finally {
      wss.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it('safely aborts CONNECTING upstream WS on stop/reset/takeover/timeout without uncaught errors and releases stalled slots', async () => {
    // Open a raw TCP server that accepts connections but never completes the HTTP upgrade handshake.
    const rawServer = createTcpServer((socket) => {
      socket.on('error', () => {});
    });
    await new Promise<void>((resolve) => rawServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = rawServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const rtc: DaemonNodeDataChannelLike = {
        PeerConnection: class {
          constructor() {
            return new FakePeerConnection();
          }
        },
      };
      const signals: Array<Record<string, unknown>> = [];
      const emit = (m: Record<string, unknown>) => signals.push(m);
      const manager = new DaemonLiveControlP2pManager({
        getRtc: () => rtc,
        handshakeTimeoutMs: 60,
        upstreamConnectTimeoutMs: 60,
        deferNativeClose: false,
      });

      // Prepare timeout releases active slot
      manager.handleMessage({ type: LIVE_CONTROL_P2P_MSG.PREPARE, sessionId: 'stall-1', localPort: port }, emit);
      await waitFor(() => !manager.isActive(), 1_000);
      expect(signals.some((m) => m.sessionId === 'stall-1' && m.code === LIVE_CONTROL_P2P_ERROR.HANDSHAKE_TIMEOUT)).toBe(true);

      // closePending releases unestablished session
      const longMgr = new DaemonLiveControlP2pManager({
        getRtc: () => rtc,
        upstreamConnectTimeoutMs: 80,
        deferNativeClose: false,
      });
      longMgr.handleMessage({ type: LIVE_CONTROL_P2P_MSG.PREPARE, sessionId: 'p-1', localPort: port }, emit);
      expect(longMgr.isActive()).toBe(true);
      longMgr.closePending('ws_disconnected');
      expect(longMgr.isActive()).toBe(false);

      // Abort a CONNECTING upstream via reset, takeover, stop, and timeout (zero uncaught exceptions!)
      const peerList: FakePeerConnection[] = [];
      const rtcTrack: DaemonNodeDataChannelLike = {
        PeerConnection: class {
          constructor() {
            const p = new FakePeerConnection();
            peerList.push(p);
            return p;
          }
        },
      };
      const mgr = new DaemonLiveControlP2pManager({
        getRtc: () => rtcTrack,
        upstreamConnectTimeoutMs: 80,
        deferNativeClose: false,
      });
      mgr.handleMessage({ type: LIVE_CONTROL_P2P_MSG.PREPARE, sessionId: 'u-1', localPort: port, wsPath: '/v1/realtime' }, emit);
      const dc1 = new FakeDataChannel(LIVE_CONTROL_P2P_CHANNEL);
      peerList[0]!.triggerDataChannel(dc1);
      dc1.triggerOpen();
      // Reset while CONNECTING
      dc1.triggerMessage(encodeLiveControlP2pControlFrame(LIVE_CONTROL_P2P_FRAME_TYPE.RESET_UPSTREAM, 1));
      // Takeover while CONNECTING
      mgr.handleMessage({ type: LIVE_CONTROL_P2P_MSG.PREPARE, sessionId: 'u-2', localPort: port, wsPath: '/v1/realtime', takeover: true }, emit);
      const dc2 = new FakeDataChannel(LIVE_CONTROL_P2P_CHANNEL);
      peerList[1]!.triggerDataChannel(dc2);
      dc2.triggerOpen();
      // Stop while CONNECTING
      mgr.handleMessage({ type: LIVE_CONTROL_P2P_MSG.STOP, sessionId: 'u-2' }, emit);
      await new Promise((r) => setTimeout(r, 120));
      expect(mgr.isActive()).toBe(false);
    } finally {
      rawServer.close();
    }
  });

  it('completes real node-datachannel dual-peer negotiation, 200KB round-trip, reset, and clean exit in child process', async () => {
    const repoRoot = resolve(import.meta.dirname, '../..');
    const script = `
      import { createServer } from 'node:http';
      import { WebSocketServer } from 'ws';
      import rtc from 'node-datachannel';
      import { DaemonLiveControlP2pManager, initializeLiveControlP2p } from './src/daemon/live-control-p2p.ts';
      import {
        LIVE_CONTROL_P2P_CHANNEL,
        LIVE_CONTROL_P2P_FRAME_TYPE,
        LIVE_CONTROL_P2P_MSG,
        LiveControlP2pReassembler,
        decodeLiveControlP2pUtf8,
        encodeLiveControlP2pControlFrame,
        encodeLiveControlP2pTextChunks,
      } from './shared/live-control-p2p.ts';

      const ok = await initializeLiveControlP2p();
      if (!ok) throw new Error('node-datachannel unavailable');

      let connCount = 0;
      const httpServer = createServer();
      const wss = new WebSocketServer({ server: httpServer });
      wss.on('connection', (ws) => {
        const id = ++connCount;
        ws.on('message', (d) => ws.send(JSON.stringify({ id, len: d.toString('utf8').length })));
      });
      await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
      const port = httpServer.address().port;

      const mgr = new DaemonLiveControlP2pManager({ deferNativeClose: false });
      const client = new rtc.PeerConnection('client-test', { iceServers: [] });
      let answers = 0;

      const emit = (msg) => {
        if (msg.type === LIVE_CONTROL_P2P_MSG.ANSWER) {
          answers += 1;
          client.setRemoteDescription(msg.sdp.sdp, 'answer');
        } else if (msg.type === LIVE_CONTROL_P2P_MSG.ICE && msg.candidate?.candidate) {
          client.addRemoteCandidate(msg.candidate.candidate, msg.candidate.sdpMid || '0');
        }
      };

      client.onLocalDescription((sdp, type) => {
        if (type === 'offer') {
          mgr.handleMessage({ type: LIVE_CONTROL_P2P_MSG.OFFER, sessionId: 'real-1', sdp: { type: 'offer', sdp } }, emit);
        }
      });
      client.onLocalCandidate((candidate, mid) => {
        if (candidate) {
          mgr.handleMessage({ type: LIVE_CONTROL_P2P_MSG.ICE, sessionId: 'real-1', candidate: { candidate, sdpMid: mid } }, emit);
        }
      });

      mgr.handleMessage({
        type: LIVE_CONTROL_P2P_MSG.PREPARE,
        sessionId: 'real-1',
        localPort: port,
        wsPath: '/v1/realtime',
        subprotocol: 'map.realtime',
        iceServers: [],
      }, emit);

      const dc = client.createDataChannel(LIVE_CONTROL_P2P_CHANNEL);
      const reasm = new LiveControlP2pReassembler();
      let stage = 'init';
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout at stage ' + stage)), 10000);
        dc.onMessage((raw) => {
          const bytes = Buffer.isBuffer(raw) ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) : new Uint8Array(raw);
          const res = reasm.push(bytes);
          if (res.kind !== 'complete') return;
          if (stage === 'init' && res.message.frameType === LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_READY) {
            stage = 'echo200k';
            for (const c of encodeLiveControlP2pTextChunks('X'.repeat(200000), 1)) {
              dc.sendMessageBinary(c);
            }
          } else if (stage === 'echo200k' && res.message.frameType === LIVE_CONTROL_P2P_FRAME_TYPE.TEXT) {
            const txt = decodeLiveControlP2pUtf8(res.message.payload);
            const parsed = JSON.parse(txt.text);
            if (parsed.id !== 1 || parsed.len !== 200000) return reject(new Error('bad echo: ' + txt.text));
            stage = 'reset';
            dc.sendMessageBinary(encodeLiveControlP2pControlFrame(LIVE_CONTROL_P2P_FRAME_TYPE.RESET_UPSTREAM, 2));
          } else if (stage === 'reset' && res.message.frameType === LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_READY) {
            if (connCount !== 2) return reject(new Error('expected 2 upstream conns, got ' + connCount));
            clearTimeout(timer);
            resolve();
          }
        });
      });

      if (answers !== 1) throw new Error('expected 1 answer, got ' + answers);
      mgr.handleMessage({ type: LIVE_CONTROL_P2P_MSG.STOP, sessionId: 'real-1' }, emit);
      dc.close();
      client.close();
      wss.close();
      await new Promise((r) => httpServer.close(r));
      console.log(JSON.stringify({ ok: true, answers, connCount }));
      process.exit(0);
    `;
    const { stdout } = await execFileAsync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: repoRoot,
      timeout: 20_000,
    });
    expect(JSON.parse(stdout.trim())).toEqual({ ok: true, answers: 1, connCount: 2 });
  });
});
