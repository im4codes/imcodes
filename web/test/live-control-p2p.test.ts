import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LIVE_CONTROL_P2P_CAPABILITY,
  LIVE_CONTROL_P2P_CHANNEL,
  LIVE_CONTROL_P2P_ERROR,
  LIVE_CONTROL_P2P_FRAME_TYPE,
  LIVE_CONTROL_P2P_MSG,
  LIVE_CONTROL_P2P_STATUS,
  LiveControlP2pReassembler,
  decodeLiveControlP2pFrame,
  decodeLiveControlP2pUtf8,
  encodeLiveControlP2pControlFrame,
  encodeLiveControlP2pTextChunks,
} from '@shared/live-control-p2p.js';
import {
  P2pRealtimeWebSocket,
  type P2pRouteKind,
} from '../src/lib/live-control/p2p-realtime-socket.js';
import { MiniCpmOLiveControlProvider } from '../src/lib/live-control/providers/minicpm-o.js';
import {
  LiveControlP2pRouter,
  type SignalingSocketLike,
} from '../../server/src/ws/live-control-p2p-router.js';
import * as apiModule from '../src/api.js';
import type { LiveControlProviderConfig, LiveVisionSource, LiveControlExecutor } from '@shared/live-control.js';

class MockSignalingWs {
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  closed = false;
  onopen: ((ev: Event) => unknown) | null = null;
  onmessage: ((ev: MessageEvent) => unknown) | null = null;
  onerror: ((ev: Event) => unknown) | null = null;
  onclose: ((ev: CloseEvent) => unknown) | null = null;

  constructor(public readonly url: string) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code = 1000, reason = ''): void {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.(new CloseEvent('close', { code, reason, wasClean: code === 1000 }));
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }

  receive(payload: Record<string, unknown>): void {
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(payload) }));
  }
}

function createCoupledSignalingSocket(url: string, router: LiveControlP2pRouter): {
  clientWs: WebSocket;
  isClosed: () => boolean;
} {
  const emitter = new EventEmitter();
  let readyState = 1;
  const serverView: SignalingSocketLike = {
    get readyState() { return readyState; },
    send(data: string) {
      clientView.onmessage?.(new MessageEvent('message', { data }));
    },
    close(code = 1000, reason = '') {
      if (readyState === 3) return;
      readyState = 3;
      emitter.emit('close');
      clientView.onclose?.(new CloseEvent('close', { code, reason, wasClean: code === 1000 }));
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      return emitter.on(event, listener);
    },
  };
  const clientView = {
    url,
    get readyState() { return readyState; },
    onopen: null as ((ev: Event) => unknown) | null,
    onmessage: null as ((ev: MessageEvent) => unknown) | null,
    onerror: null as ((ev: Event) => unknown) | null,
    onclose: null as ((ev: CloseEvent) => unknown) | null,
    send(data: string) {
      emitter.emit('message', data);
    },
    close(code = 1000, reason = '') {
      if (readyState === 3) return;
      readyState = 3;
      emitter.emit('close');
      this.onclose?.(new CloseEvent('close', { code, reason, wasClean: code === 1000 }));
    },
  };
  router.handleClientConnection(serverView, { userId: 'user-a', serverId: 'srv-alpha' });
  setTimeout(() => {
    if (readyState === 1) clientView.onopen?.(new Event('open'));
  }, 0);
  return {
    clientWs: clientView as unknown as WebSocket,
    isClosed: () => readyState === 3,
  };
}

class MockDataChannel {
  readyState: RTCDataChannelState = 'connecting';
  binaryType: BinaryType = 'arraybuffer';
  bufferedAmount = 0;
  sent: Uint8Array[] = [];
  onopen: ((ev: Event) => unknown) | null = null;
  onmessage: ((ev: MessageEvent) => unknown) | null = null;
  onerror: ((ev: Event) => unknown) | null = null;
  onclose: ((ev: Event) => unknown) | null = null;

  constructor(public readonly label: string) {}

  send(data: ArrayBufferView): void {
    this.sent.push(new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)));
  }

  close(): void {
    this.readyState = 'closed';
  }

  triggerOpen(): void {
    this.readyState = 'open';
    this.onopen?.(new Event('open'));
  }

  triggerBinary(bytes: Uint8Array): void {
    this.onmessage?.(new MessageEvent('message', { data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }));
  }
}

class MockPeerConnection {
  connectionState: RTCPeerConnectionState = 'new';
  onicecandidate: ((ev: RTCPeerConnectionIceEvent) => unknown) | null = null;
  onconnectionstatechange: (() => unknown) | null = null;
  dc: MockDataChannel | null = null;
  remoteDesc: RTCSessionDescriptionInit | null = null;
  addedIce: RTCIceCandidateInit[] = [];
  closed = false;

  constructor(
    public readonly config: RTCConfiguration,
    private readonly statsReports: Array<Record<string, unknown>> = [
      { id: 't-1', type: 'transport', selectedCandidatePairId: 'pair-1' },
      { id: 'pair-1', type: 'candidate-pair', selected: true, localCandidateId: 'loc-1', remoteCandidateId: 'rem-1' },
      { id: 'loc-1', type: 'local-candidate', candidateType: 'host' },
      { id: 'rem-1', type: 'remote-candidate', candidateType: 'srflx' },
    ],
  ) {}

  createDataChannel(label: string): RTCDataChannel {
    this.dc = new MockDataChannel(label);
    return this.dc as unknown as RTCDataChannel;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'offer', sdp: 'v=0\r\noffer' };
  }

  async setLocalDescription(): Promise<void> {}

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDesc = desc;
  }

  async addIceCandidate(cand: RTCIceCandidateInit): Promise<void> {
    this.addedIce.push(cand);
  }

  async getStats(): Promise<RTCStatsReport> {
    return {
      forEach: (cb: (val: unknown) => void) => this.statsReports.forEach(cb),
    } as unknown as RTCStatsReport;
  }

  close(): void {
    this.closed = true;
    this.connectionState = 'closed';
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

afterEach(() => {
  apiModule.configure('');
  vi.restoreAllMocks();
});

describe('web/src/lib/live-control/p2p-realtime-socket', () => {
  it('uses API base origin for signaling WS URL on split-origin clients and keeps same-origin working', async () => {
    apiModule.configure('https://api.example.test:8443');
    let capturedUrl = '';
    const sock = new P2pRealtimeWebSocket({
      hostServerId: 'srv-alpha',
      fetchTicket: async () => ({
        ok: true,
        ticket: 'tok+1/2',
        serverId: 'srv-alpha',
        wsPath: '/api/live-control/p2p/ws?serverId=srv-alpha',
        expiresInMs: 30_000,
      }),
      createSignalingSocket: (url) => {
        capturedUrl = url;
        return new MockSignalingWs(url) as unknown as WebSocket;
      },
    });
    await flush();
    expect(capturedUrl).toBe('wss://api.example.test:8443/api/live-control/p2p/ws?serverId=srv-alpha&ticket=tok%2B1%2F2');
    sock.close();

    apiModule.configure('');
    let sameOriginUrl = '';
    const sock2 = new P2pRealtimeWebSocket({
      hostServerId: 'srv-alpha',
      fetchTicket: async () => ({
        ok: true,
        ticket: 'tok-same',
        serverId: 'srv-alpha',
        wsPath: '/api/live-control/p2p/ws?serverId=srv-alpha',
        expiresInMs: 30_000,
      }),
      createSignalingSocket: (url) => {
        sameOriginUrl = url;
        return new MockSignalingWs(url) as unknown as WebSocket;
      },
    });
    await flush();
    expect(sameOriginUrl).toContain('/api/live-control/p2p/ws?serverId=srv-alpha&ticket=tok-same');
    sock2.close();
  });

  it('coupled router+adapter: DC open and DC UPSTREAM_READY before signaling UPSTREAM_CONNECTED emits zero STOP and keeps session alive', async () => {
    const sentToHost: Array<Record<string, unknown>> = [];
    const router = new LiveControlP2pRouter({
      hostAdapter: {
        isHostOnline: () => true,
        hostHasCapability: (_id, cap) => cap === LIVE_CONTROL_P2P_CAPABILITY,
        sendToHost: (_id, msg) => {
          sentToHost.push(msg);
          return true;
        },
      },
      resolveIceServers: async () => ({ iceServers: [] }),
    });

    // Order A: DC open -> DC UPSTREAM_READY -> signaling UPSTREAM_CONNECTED
    let pcA: MockPeerConnection | null = null;
    let sigClosedA: (() => boolean) | null = null;
    const sockA = new P2pRealtimeWebSocket({
      hostServerId: 'srv-alpha',
      fetchTicket: async () => ({
        ok: true,
        ticket: 't-a',
        serverId: 'srv-alpha',
        wsPath: '/api/live-control/p2p/ws?serverId=srv-alpha',
        expiresInMs: 30_000,
      }),
      createSignalingSocket: (url) => {
        const coupled = createCoupledSignalingSocket(url, router);
        sigClosedA = coupled.isClosed;
        return coupled.clientWs;
      },
      createPeerConnection: (cfg) => {
        pcA = new MockPeerConnection(cfg);
        return pcA as unknown as RTCPeerConnection;
      },
    });
    const openA = vi.fn();
    sockA.addEventListener('open', openA);
    await flush();
    const sidA = String(sentToHost[0]!.sessionId);
    pcA!.dc!.triggerOpen();
    pcA!.dc!.triggerBinary(encodeLiveControlP2pControlFrame(LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_READY, 1));
    await flush();
    // MUST still be waiting for server-relayed UPSTREAM_CONNECTED!
    expect(openA).not.toHaveBeenCalled();
    expect(sigClosedA!()).toBe(false);
    expect(router.activeSessionCount).toBe(1);

    router.handleHostMessage('srv-alpha', {
      type: LIVE_CONTROL_P2P_MSG.STATUS,
      sessionId: sidA,
      state: LIVE_CONTROL_P2P_STATUS.UPSTREAM_CONNECTED,
    });
    await flush();
    expect(openA).toHaveBeenCalledTimes(1);
    expect(sigClosedA!()).toBe(true);
    expect(sentToHost.some((m) => m.type === LIVE_CONTROL_P2P_MSG.STOP && m.sessionId === sidA)).toBe(false);
    expect(router.activeSessionCount).toBe(1);

    // Order B: true early cancel before signaling confirmation MUST emit STOP
    const sockB = new P2pRealtimeWebSocket({
      hostServerId: 'srv-alpha',
      fetchTicket: async () => ({
        ok: true,
        ticket: 't-b',
        serverId: 'srv-alpha',
        wsPath: '/api/live-control/p2p/ws?serverId=srv-alpha',
        expiresInMs: 30_000,
      }),
      createSignalingSocket: (url) => createCoupledSignalingSocket(url, router).clientWs,
      createPeerConnection: (cfg) => new MockPeerConnection(cfg) as unknown as RTCPeerConnection,
    });
    await flush();
    const sidB = String(sentToHost.findLast((m) => m.type === LIVE_CONTROL_P2P_MSG.PREPARE)!.sessionId);
    sockB.close();
    await flush();
    expect(sentToHost.some((m) => m.type === LIVE_CONTROL_P2P_MSG.STOP && m.sessionId === sidB)).toBe(true);
    sockA.close();
  });

  it('requires all 3 readiness signals, handles correlated reset success/failure/duplicate/timeout, and cleans up', async () => {
    let sigWs: MockSignalingWs | null = null;
    let pc: MockPeerConnection | null = null;
    const routes: P2pRouteKind[] = [];
    const upstreamStatuses: string[] = [];

    const sock = new P2pRealtimeWebSocket({
      hostServerId: 'srv-alpha',
      localPort: 8066,
      wsPath: '/v1/realtime',
      subprotocol: 'map.realtime',
      resetTimeoutMs: 100,
      fetchTicket: async () => ({
        ok: true,
        ticket: 'tok-123',
        serverId: 'srv-alpha',
        wsPath: '/api/live-control/p2p/ws?serverId=srv-alpha',
        expiresInMs: 30_000,
      }),
      createSignalingSocket: (url) => {
        sigWs = new MockSignalingWs(url);
        return sigWs as unknown as WebSocket;
      },
      createPeerConnection: (cfg) => {
        pc = new MockPeerConnection(cfg);
        return pc as unknown as RTCPeerConnection;
      },
      onRouteKind: (k) => routes.push(k),
      onUpstreamStatus: (s) => upstreamStatuses.push(s),
    });

    await flush();
    sigWs!.open();
    sigWs!.receive({
      type: LIVE_CONTROL_P2P_MSG.AUTHORIZED,
      sessionId: 'sess-1',
      serverId: 'srv-alpha',
      iceServers: [{ urls: ['stun:stun.example.com:3478'] }],
    });
    await flush();
    expect(pc!.dc?.label).toBe(LIVE_CONTROL_P2P_CHANNEL);

    const openSpy = vi.fn();
    sock.addEventListener('open', openSpy);
    // Signaling UPSTREAM_CONNECTED first -> DC open -> still waits for DC UPSTREAM_READY!
    sigWs!.receive({
      type: LIVE_CONTROL_P2P_MSG.STATUS,
      sessionId: 'sess-1',
      state: LIVE_CONTROL_P2P_STATUS.UPSTREAM_CONNECTED,
    });
    pc!.dc!.triggerOpen();
    await flush();
    expect(openSpy).not.toHaveBeenCalled();
    expect(sigWs!.closed).toBe(false);

    pc!.dc!.triggerBinary(encodeLiveControlP2pControlFrame(LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_READY, 1));
    await flush();
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(sigWs!.closed).toBe(true);
    expect(routes).toEqual(['direct']);

    // 200KB frame round-trip
    const big = JSON.stringify({ payload: 'M'.repeat(200_000) });
    sock.send(big);
    const senderReasm = new LiveControlP2pReassembler();
    let reconstructed = '';
    for (const chunk of pc!.dc!.sent) {
      const res = senderReasm.push(chunk);
      if (res.kind === 'complete') {
        const textRes = decodeLiveControlP2pUtf8(res.message.payload);
        if (textRes.ok) reconstructed = textRes.text;
      }
    }
    expect(reconstructed).toBe(big);

    // Correlated reset: duplicate rejected, stale UPSTREAM_READY ignored, matching READY flushes buffered frame
    const beforeReset = pc!.dc!.sent.length;
    expect(sock.resetUpstream()).toBe(true);
    expect(sock.resetUpstream()).toBe(false); // single in-flight
    const resetFrame = decodeLiveControlP2pFrame(pc!.dc!.sent[beforeReset]!);
    expect(resetFrame.ok).toBe(true);
    const resetMsgId = resetFrame.ok ? resetFrame.frame.msgId : -1;
    sock.send('{"type":"after_reset"}');
    expect(pc!.dc!.sent.length).toBe(beforeReset + 1);
    // Stale READY with wrong msgId ignored!
    pc!.dc!.triggerBinary(encodeLiveControlP2pControlFrame(LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_READY, resetMsgId + 99));
    expect(pc!.dc!.sent.length).toBe(beforeReset + 1);
    // Matching READY clears wait and flushes buffered frame!
    pc!.dc!.triggerBinary(encodeLiveControlP2pControlFrame(LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_READY, resetMsgId));
    expect(pc!.dc!.sent.length).toBe(beforeReset + 2);

    // Second reset redial fails with matching UPSTREAM_CLOSED -> must emit error + close and clear readyState!
    const beforeFailReset = pc!.dc!.sent.length;
    expect(sock.resetUpstream()).toBe(true);
    const failResetDecoded = decodeLiveControlP2pFrame(pc!.dc!.sent[beforeFailReset]!);
    const failResetId = failResetDecoded.ok ? failResetDecoded.frame.msgId : -1;
    const errs: string[] = [];
    const closes: number[] = [];
    sock.addEventListener('error', (ev) => errs.push(String((ev as unknown as { code: string }).code)));
    sock.addEventListener('close', (ev) => closes.push((ev as CloseEvent).code));
    sock.send('{"type":"should_not_strand"}');
    pc!.dc!.triggerBinary(encodeLiveControlP2pControlFrame(LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_CLOSED, failResetId, 'refused'));
    expect(errs).toEqual([LIVE_CONTROL_P2P_ERROR.UPSTREAM_CONNECT_FAILED]);
    expect(closes).toEqual([1006]);
    expect(sock.readyState).toBe(3);
  });

  it('fails closed when resetUpstream reply times out', async () => {
    let sigWs: MockSignalingWs | null = null;
    let pc: MockPeerConnection | null = null;
    const sock = new P2pRealtimeWebSocket({
      hostServerId: 'srv-alpha',
      resetTimeoutMs: 50,
      fetchTicket: async () => ({
        ok: true,
        ticket: 't-to',
        serverId: 'srv-alpha',
        wsPath: '/api/live-control/p2p/ws?serverId=srv-alpha',
        expiresInMs: 30_000,
      }),
      createSignalingSocket: (url) => { sigWs = new MockSignalingWs(url); return sigWs as unknown as WebSocket; },
      createPeerConnection: (cfg) => { pc = new MockPeerConnection(cfg); return pc as unknown as RTCPeerConnection; },
    });
    const errs: string[] = [];
    sock.addEventListener('error', (ev) => errs.push(String((ev as unknown as { code: string }).code)));
    await flush();
    sigWs!.open();
    sigWs!.receive({ type: LIVE_CONTROL_P2P_MSG.AUTHORIZED, sessionId: 's-to', serverId: 'srv-alpha', iceServers: [] });
    await flush();
    sigWs!.receive({ type: LIVE_CONTROL_P2P_MSG.STATUS, sessionId: 's-to', state: LIVE_CONTROL_P2P_STATUS.UPSTREAM_CONNECTED });
    pc!.dc!.triggerOpen();
    pc!.dc!.triggerBinary(encodeLiveControlP2pControlFrame(LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_READY, 1));
    await flush();
    expect(sock.resetUpstream()).toBe(true);
    await new Promise((r) => setTimeout(r, 90));
    expect(errs).toEqual([LIVE_CONTROL_P2P_ERROR.UPSTREAM_CONNECT_FAILED]);
    expect(sock.readyState).toBe(3);
  });

  it('classifies remote-only relay as relay and keeps ambiguous multiple nominated pairs unknown', async () => {
    const makeAndOpen = async (statsReports: Array<Record<string, unknown>>) => {
      let sigWs: MockSignalingWs | null = null;
      let pc: MockPeerConnection | null = null;
      const sock = new P2pRealtimeWebSocket({
        hostServerId: 'srv-alpha',
        fetchTicket: async () => ({
          ok: true,
          ticket: 't',
          serverId: 'srv-alpha',
          wsPath: '/api/live-control/p2p/ws?serverId=srv-alpha',
          expiresInMs: 30_000,
        }),
        createSignalingSocket: (url) => { sigWs = new MockSignalingWs(url); return sigWs as unknown as WebSocket; },
        createPeerConnection: (cfg) => { pc = new MockPeerConnection(cfg, statsReports); return pc as unknown as RTCPeerConnection; },
      });
      await flush();
      sigWs!.open();
      sigWs!.receive({ type: LIVE_CONTROL_P2P_MSG.AUTHORIZED, sessionId: 's', serverId: 'srv-alpha', iceServers: [] });
      await flush();
      sigWs!.receive({ type: LIVE_CONTROL_P2P_MSG.STATUS, sessionId: 's', state: LIVE_CONTROL_P2P_STATUS.UPSTREAM_CONNECTED });
      pc!.dc!.triggerOpen();
      pc!.dc!.triggerBinary(encodeLiveControlP2pControlFrame(LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_READY, 1));
      await flush();
      return sock;
    };

    const remoteRelay = await makeAndOpen([
      { id: 't-1', type: 'transport', selectedCandidatePairId: 'pair-1' },
      { id: 'pair-1', type: 'candidate-pair', localCandidateId: 'loc-1', remoteCandidateId: 'rem-1' },
      { id: 'loc-1', type: 'local-candidate', candidateType: 'host' },
      { id: 'rem-1', type: 'remote-candidate', candidateType: 'relay' },
    ]);
    expect(remoteRelay.getRouteKind()).toBe('relay');
    remoteRelay.close();

    const ambiguous = await makeAndOpen([
      { id: 'pair-1', type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'l1', remoteCandidateId: 'r1' },
      { id: 'pair-2', type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'l2', remoteCandidateId: 'r2' },
      { id: 'l1', type: 'local-candidate', candidateType: 'host' },
      { id: 'r1', type: 'remote-candidate', candidateType: 'host' },
      { id: 'l2', type: 'local-candidate', candidateType: 'relay' },
      { id: 'r2', type: 'remote-candidate', candidateType: 'relay' },
    ]);
    expect(ambiguous.getRouteKind()).toBe('unknown');
    ambiguous.close();
  });

  it('plugs directly into MiniCpmOLiveControlProvider createWebSocket contract', async () => {
    let created: P2pRealtimeWebSocket | null = null;
    let sigWs: MockSignalingWs | null = null;
    let pc: MockPeerConnection | null = null;

    const provider = new MiniCpmOLiveControlProvider({
      createWebSocket: () => {
        created = new P2pRealtimeWebSocket({
          hostServerId: 'srv-alpha',
          fetchTicket: async () => ({
            ok: true,
            ticket: 'tok-p',
            serverId: 'srv-alpha',
            wsPath: '/api/live-control/p2p/ws?serverId=srv-alpha',
            expiresInMs: 30_000,
          }),
          createSignalingSocket: (url) => {
            sigWs = new MockSignalingWs(url);
            return sigWs as unknown as WebSocket;
          },
          createPeerConnection: (cfg) => {
            pc = new MockPeerConnection(cfg);
            return pc as unknown as RTCPeerConnection;
          },
        });
        return created;
      },
    });

    const config: LiveControlProviderConfig = {
      id: 'p1',
      name: 'Shared Alpha',
      provider: 'minicpm-o',
      endpointUrl: 'ws://127.0.0.1:8066/v1/realtime',
      model: 'minicpm-o-5.5',
      voice: null,
      speed: null,
      hasApiKey: false,
      maskedApiKey: null,
      extraConfig: null,
      transport: 'p2p',
      hostServerId: 'srv-alpha',
      localPort: 8066,
      wsPath: '/v1/realtime',
    };
    const visionSource: LiveVisionSource = {
      id: 'test-vision',
      listTargets: () => [],
      captureFrame: async () => null,
    };
    const executor: LiveControlExecutor = {
      executeTool: async () => ({ ok: true }),
      stopActions: async () => {},
    };

    const connectPromise = provider.connect({ config, visionSource, executor, tools: [] });
    await flush();
    expect(created).not.toBeNull();
    sigWs!.open();
    sigWs!.receive({ type: LIVE_CONTROL_P2P_MSG.AUTHORIZED, sessionId: 's-p', serverId: 'srv-alpha', iceServers: [] });
    await flush();
    sigWs!.receive({ type: LIVE_CONTROL_P2P_MSG.STATUS, sessionId: 's-p', state: LIVE_CONTROL_P2P_STATUS.UPSTREAM_CONNECTED });
    pc!.dc!.triggerOpen();
    pc!.dc!.triggerBinary(encodeLiveControlP2pControlFrame(LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_READY, 1));
    await flush();
    for (const chunk of encodeLiveControlP2pTextChunks(JSON.stringify({ type: 'session.created', session: { id: 'mcpm-1' } }), 2)) {
      pc!.dc!.triggerBinary(chunk);
    }
    await connectPromise;
    await provider.disconnect();
    expect(created!.readyState).toBe(3);
  });
});
