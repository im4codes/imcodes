import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LIVE_CONTROL_P2P_CHANNEL,
  LIVE_CONTROL_P2P_ERROR,
  LIVE_CONTROL_P2P_FRAME_TYPE,
  LIVE_CONTROL_P2P_MSG,
  LIVE_CONTROL_P2P_STATUS,
  LiveControlP2pReassembler,
  decodeLiveControlP2pUtf8,
  encodeLiveControlP2pControlFrame,
  encodeLiveControlP2pTextChunks,
} from '@shared/live-control-p2p.js';
import {
  P2pRealtimeWebSocket,
  type P2pRouteKind,
} from '../src/lib/live-control/p2p-realtime-socket.js';
import { MiniCpmOLiveControlProvider } from '../src/lib/live-control/providers/minicpm-o.js';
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
  for (let i = 0; i < 6; i += 1) {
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

  it('waits for BOTH DC open and upstream ready before firing open/closing signaling, and buffers frames during reset', async () => {
    let sigWs: MockSignalingWs | null = null;
    let pc: MockPeerConnection | null = null;
    const routes: P2pRouteKind[] = [];
    const upstreamStatuses: string[] = [];

    const sock = new P2pRealtimeWebSocket({
      hostServerId: 'srv-alpha',
      localPort: 8066,
      wsPath: '/v1/realtime',
      subprotocol: 'map.realtime',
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
    const received: string[] = [];
    sock.addEventListener('open', openSpy);
    sock.addEventListener('message', (ev) => {
      received.push(String((ev as MessageEvent).data));
    });

    // Order A: DC opens FIRST -> MUST NOT fire open or close signaling WS yet!
    pc!.dc!.triggerOpen();
    await flush();
    expect(openSpy).not.toHaveBeenCalled();
    expect(sigWs!.closed).toBe(false);
    expect(sock.readyState).toBe(0);

    // Now upstream_connected arrives -> open fires ONCE and signaling WS closes!
    sigWs!.receive({
      type: LIVE_CONTROL_P2P_MSG.STATUS,
      sessionId: 'sess-1',
      state: LIVE_CONTROL_P2P_STATUS.UPSTREAM_CONNECTED,
    });
    await flush();
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(sock.readyState).toBe(1);
    expect(sigWs!.closed).toBe(true);
    expect(sock.getRouteKind()).toBe('direct');
    expect(routes).toEqual(['direct']);

    // Send 200KB frame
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

    // Receive chunked 200KB frame
    for (const chunk of encodeLiveControlP2pTextChunks(big, 99)) {
      pc!.dc!.triggerBinary(chunk);
    }
    expect(received).toEqual([big]);

    // During resetUpstream(), outbound send is buffered and flushed on UPSTREAM_READY!
    const beforeLen = pc!.dc!.sent.length;
    expect(sock.resetUpstream()).toBe(true);
    sock.send('{"type":"after_reset"}');
    expect(pc!.dc!.sent.length).toBe(beforeLen + 1); // only RESET_UPSTREAM sent so far
    pc!.dc!.triggerBinary(encodeLiveControlP2pControlFrame(LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_READY, 11));
    expect(pc!.dc!.sent.length).toBe(beforeLen + 2); // buffered frame flushed
    expect(upstreamStatuses).toEqual(['ready']);

    // Unexpected non-reset UPSTREAM_CLOSED must emit error + close!
    const errs: string[] = [];
    const closes: number[] = [];
    sock.addEventListener('error', (ev) => errs.push(String((ev as unknown as { code: string }).code)));
    sock.addEventListener('close', (ev) => closes.push((ev as CloseEvent).code));
    pc!.dc!.triggerBinary(encodeLiveControlP2pControlFrame(LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_CLOSED, 12, 'eof'));
    expect(errs).toEqual([LIVE_CONTROL_P2P_ERROR.UPSTREAM_CONNECT_FAILED]);
    expect(closes).toEqual([1006]);
    expect(sock.readyState).toBe(3);
  });

  it('handles upstream_connected before DC open and fails on initial upstream refusal', async () => {
    let sig1: MockSignalingWs | null = null;
    let pc1: MockPeerConnection | null = null;
    const sock1 = new P2pRealtimeWebSocket({
      hostServerId: 'srv-alpha',
      fetchTicket: async () => ({
        ok: true,
        ticket: 't1',
        serverId: 'srv-alpha',
        wsPath: '/api/live-control/p2p/ws?serverId=srv-alpha',
        expiresInMs: 30_000,
      }),
      createSignalingSocket: (url) => { sig1 = new MockSignalingWs(url); return sig1 as unknown as WebSocket; },
      createPeerConnection: (cfg) => { pc1 = new MockPeerConnection(cfg); return pc1 as unknown as RTCPeerConnection; },
    });
    const open1 = vi.fn();
    sock1.addEventListener('open', open1);
    await flush();
    sig1!.open();
    sig1!.receive({ type: LIVE_CONTROL_P2P_MSG.AUTHORIZED, sessionId: 's1', serverId: 'srv-alpha', iceServers: [] });
    await flush();
    // Order B: upstream_connected arrives BEFORE dc.open
    sig1!.receive({ type: LIVE_CONTROL_P2P_MSG.STATUS, sessionId: 's1', state: LIVE_CONTROL_P2P_STATUS.UPSTREAM_CONNECTED });
    await flush();
    expect(open1).not.toHaveBeenCalled();
    expect(sig1!.closed).toBe(false);
    pc1!.dc!.triggerOpen();
    await flush();
    expect(open1).toHaveBeenCalledTimes(1);
    expect(sig1!.closed).toBe(true);
    sock1.close();

    // Initial upstream refused before open -> error + close (upstream_connect_failed)
    let sig2: MockSignalingWs | null = null;
    let pc2: MockPeerConnection | null = null;
    const sock2 = new P2pRealtimeWebSocket({
      hostServerId: 'srv-alpha',
      fetchTicket: async () => ({
        ok: true,
        ticket: 't2',
        serverId: 'srv-alpha',
        wsPath: '/api/live-control/p2p/ws?serverId=srv-alpha',
        expiresInMs: 30_000,
      }),
      createSignalingSocket: (url) => { sig2 = new MockSignalingWs(url); return sig2 as unknown as WebSocket; },
      createPeerConnection: (cfg) => { pc2 = new MockPeerConnection(cfg); return pc2 as unknown as RTCPeerConnection; },
    });
    const err2: string[] = [];
    sock2.addEventListener('error', (ev) => err2.push(String((ev as unknown as { code: string }).code)));
    await flush();
    sig2!.open();
    sig2!.receive({ type: LIVE_CONTROL_P2P_MSG.AUTHORIZED, sessionId: 's2', serverId: 'srv-alpha', iceServers: [] });
    await flush();
    pc2!.dc!.triggerOpen();
    pc2!.dc!.triggerBinary(encodeLiveControlP2pControlFrame(LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_CLOSED, 1, 'refused'));
    await flush();
    expect(err2).toEqual([LIVE_CONTROL_P2P_ERROR.UPSTREAM_CONNECT_FAILED]);
    expect(sock2.readyState).toBe(3);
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

    const localRelay = await makeAndOpen([
      { id: 'pair-1', type: 'candidate-pair', selected: true, localCandidateId: 'loc-1', remoteCandidateId: 'rem-1' },
      { id: 'loc-1', type: 'local-candidate', candidateType: 'relay' },
      { id: 'rem-1', type: 'remote-candidate', candidateType: 'srflx' },
    ]);
    expect(localRelay.getRouteKind()).toBe('relay');
    localRelay.close();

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
