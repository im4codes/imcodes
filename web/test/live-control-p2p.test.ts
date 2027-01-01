import { describe, expect, it, vi } from 'vitest';
import {
  LIVE_CONTROL_P2P_CHANNEL,
  LIVE_CONTROL_P2P_ERROR,
  LIVE_CONTROL_P2P_FRAME_TYPE,
  LIVE_CONTROL_P2P_MSG,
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

  constructor(public readonly config: RTCConfiguration, private readonly candType: 'host' | 'relay' = 'host') {}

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
    const reports = [
      { id: 'pair-1', type: 'candidate-pair', selected: true, localCandidateId: 'loc-1' },
      { id: 'loc-1', type: 'local-candidate', candidateType: this.candType },
    ];
    return {
      forEach: (cb: (val: unknown) => void) => reports.forEach(cb),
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

describe('web/src/lib/live-control/p2p-realtime-socket', () => {
  it('establishes P2P DC, closes signaling WS post-open, chunks 200KB frames, detects direct/relay, and resets upstream', async () => {
    let sigWs: MockSignalingWs | null = null;
    let pc: MockPeerConnection | null = null;
    const routes: P2pRouteKind[] = [];
    const upstreamStatuses: string[] = [];

    const sock = new P2pRealtimeWebSocket({
      hostServerId: 'srv-m3',
      localPort: 8066,
      wsPath: '/v1/realtime',
      subprotocol: 'map.realtime',
      fetchTicket: async () => ({
        ok: true,
        ticket: 'tok-123',
        serverId: 'srv-m3',
        wsPath: '/api/live-control/p2p/ws?serverId=srv-m3',
        expiresInMs: 30_000,
      }),
      createSignalingSocket: (url) => {
        sigWs = new MockSignalingWs(url);
        return sigWs as unknown as WebSocket;
      },
      createPeerConnection: (cfg) => {
        pc = new MockPeerConnection(cfg, 'host');
        return pc as unknown as RTCPeerConnection;
      },
      onRouteKind: (k) => routes.push(k),
      onUpstreamStatus: (s) => upstreamStatuses.push(s),
    });

    await flush();
    expect(sigWs).not.toBeNull();
    expect(sigWs!.url).toContain('ticket=tok-123');
    sigWs!.open();
    expect(sigWs!.sent[0]).toMatchObject({
      type: LIVE_CONTROL_P2P_MSG.START,
      localPort: 8066,
      wsPath: '/v1/realtime',
      subprotocol: 'map.realtime',
    });

    // Authorize + offer + early ICE buffering + answer
    sigWs!.receive({
      type: LIVE_CONTROL_P2P_MSG.AUTHORIZED,
      sessionId: 'sess-1',
      serverId: 'srv-m3',
      iceServers: [{ urls: ['stun:stun.example.com:3478'] }],
    });
    await flush();
    expect(pc!.dc?.label).toBe(LIVE_CONTROL_P2P_CHANNEL);
    expect(sigWs!.sent[1]).toMatchObject({ type: LIVE_CONTROL_P2P_MSG.OFFER, sessionId: 'sess-1' });

    sigWs!.receive({
      type: LIVE_CONTROL_P2P_MSG.ICE,
      sessionId: 'sess-1',
      candidate: { candidate: 'candidate:1', sdpMid: '0' },
    });
    await flush();
    expect(pc!.addedIce).toHaveLength(0);

    sigWs!.receive({
      type: LIVE_CONTROL_P2P_MSG.ANSWER,
      sessionId: 'sess-1',
      sdp: { type: 'answer', sdp: 'v=0\r\nanswer' },
    });
    await flush();
    expect(pc!.addedIce).toHaveLength(1);

    const openSpy = vi.fn();
    const received: string[] = [];
    sock.addEventListener('open', openSpy);
    sock.addEventListener('message', (ev) => {
      received.push(String((ev as MessageEvent).data));
    });

    // DataChannel opens -> signaling WS MUST be closed automatically!
    pc!.dc!.triggerOpen();
    await flush();
    expect(sock.readyState).toBe(1);
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(sigWs!.closed).toBe(true);
    expect(sock.getRouteKind()).toBe('direct');
    expect(routes).toEqual(['direct']);

    // Send 200KB JSON frame through DataChannel
    const big = JSON.stringify({ payload: 'M'.repeat(200_000) });
    sock.send(big);
    expect(pc!.dc!.sent.length).toBeGreaterThan(12);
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

    // Receive chunked 200KB frame back
    for (const chunk of encodeLiveControlP2pTextChunks(big, 99)) {
      pc!.dc!.triggerBinary(chunk);
    }
    expect(received).toEqual([big]);

    // resetUpstream emits RESET_UPSTREAM control frame
    const beforeLen = pc!.dc!.sent.length;
    expect(sock.resetUpstream()).toBe(true);
    const resetFrame = senderReasm.push(pc!.dc!.sent[beforeLen]!);
    expect(resetFrame.kind).toBe('complete');
    if (resetFrame.kind === 'complete') {
      expect(resetFrame.message.frameType).toBe(LIVE_CONTROL_P2P_FRAME_TYPE.RESET_UPSTREAM);
    }

    // Receive UPSTREAM_CLOSED & UPSTREAM_READY notifications
    pc!.dc!.triggerBinary(encodeLiveControlP2pControlFrame(LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_CLOSED, 10, 'eof'));
    pc!.dc!.triggerBinary(encodeLiveControlP2pControlFrame(LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_READY, 11));
    expect(upstreamStatuses).toEqual(['closed', 'ready']);

    sock.close();
    expect(sock.readyState).toBe(3);
    expect(pc!.closed).toBe(true);
  });

  it('detects relay routeKind and maps errors cleanly', async () => {
    let pc: MockPeerConnection | null = null;
    let sigWs: MockSignalingWs | null = null;
    const sockRelay = new P2pRealtimeWebSocket({
      hostServerId: 'srv-m3',
      fetchTicket: async () => ({
        ok: true,
        ticket: 't',
        serverId: 'srv-m3',
        wsPath: '/api/live-control/p2p/ws?serverId=srv-m3',
        expiresInMs: 30_000,
      }),
      createSignalingSocket: (url) => {
        sigWs = new MockSignalingWs(url);
        return sigWs as unknown as WebSocket;
      },
      createPeerConnection: (cfg) => {
        pc = new MockPeerConnection(cfg, 'relay');
        return pc as unknown as RTCPeerConnection;
      },
    });
    await flush();
    sigWs!.open();
    sigWs!.receive({ type: LIVE_CONTROL_P2P_MSG.AUTHORIZED, sessionId: 's', serverId: 'srv-m3', iceServers: [] });
    await flush();
    pc!.dc!.triggerOpen();
    await flush();
    expect(sockRelay.getRouteKind()).toBe('relay');
    sockRelay.close();

    // Error mapping on ticket failure
    const errCodes: string[] = [];
    const sockErr = new P2pRealtimeWebSocket({
      hostServerId: 'srv-old',
      fetchTicket: async () => { throw new Error(LIVE_CONTROL_P2P_ERROR.HOST_UPGRADE_REQUIRED); },
    });
    sockErr.addEventListener('error', (ev) => {
      errCodes.push(String((ev as unknown as { code: string }).code));
    });
    await flush();
    expect(errCodes).toEqual([LIVE_CONTROL_P2P_ERROR.HOST_UPGRADE_REQUIRED]);
    expect(sockErr.getLastErrorCode()).toBe(LIVE_CONTROL_P2P_ERROR.HOST_UPGRADE_REQUIRED);
    expect(sockErr.readyState).toBe(3);

    // Signaling provider_busy error
    let sigBusy: MockSignalingWs | null = null;
    const busyCodes: string[] = [];
    const sockBusy = new P2pRealtimeWebSocket({
      hostServerId: 'srv-m3',
      fetchTicket: async () => ({
        ok: true,
        ticket: 't2',
        serverId: 'srv-m3',
        wsPath: '/api/live-control/p2p/ws?serverId=srv-m3',
        expiresInMs: 30_000,
      }),
      createSignalingSocket: (url) => {
        sigBusy = new MockSignalingWs(url);
        return sigBusy as unknown as WebSocket;
      },
    });
    sockBusy.addEventListener('error', (ev) => {
      busyCodes.push(String((ev as unknown as { code: string }).code));
    });
    await flush();
    sigBusy!.open();
    sigBusy!.receive({ type: LIVE_CONTROL_P2P_MSG.ERROR, code: LIVE_CONTROL_P2P_ERROR.PROVIDER_BUSY, message: 'busy' });
    await flush();
    expect(busyCodes).toEqual([LIVE_CONTROL_P2P_ERROR.PROVIDER_BUSY]);
  });

  it('plugs directly into MiniCpmOLiveControlProvider createWebSocket contract', async () => {
    let created: P2pRealtimeWebSocket | null = null;
    let sigWs: MockSignalingWs | null = null;
    let pc: MockPeerConnection | null = null;

    const provider = new MiniCpmOLiveControlProvider({
      createWebSocket: () => {
        created = new P2pRealtimeWebSocket({
          hostServerId: 'srv-m3',
          fetchTicket: async () => ({
            ok: true,
            ticket: 'tok-p',
            serverId: 'srv-m3',
            wsPath: '/api/live-control/p2p/ws?serverId=srv-m3',
            expiresInMs: 30_000,
          }),
          createSignalingSocket: (url) => {
            sigWs = new MockSignalingWs(url);
            return sigWs as unknown as WebSocket;
          },
          createPeerConnection: (cfg) => {
            pc = new MockPeerConnection(cfg, 'host');
            return pc as unknown as RTCPeerConnection;
          },
        });
        return created;
      },
    });

    const config: LiveControlProviderConfig = {
      id: 'p1',
      name: 'Shared M3',
      provider: 'minicpm-o',
      endpointUrl: 'ws://127.0.0.1:8066/v1/realtime',
      model: 'minicpm-o-5.5',
      voice: null,
      speed: null,
      hasApiKey: false,
      maskedApiKey: null,
      extraConfig: null,
      transport: 'p2p',
      hostServerId: 'srv-m3',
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
    sigWs!.receive({ type: LIVE_CONTROL_P2P_MSG.AUTHORIZED, sessionId: 's-p', serverId: 'srv-m3', iceServers: [] });
    await flush();
    pc!.dc!.triggerOpen();
    await flush();
    // Simulate MiniCPM-o session.created response coming back over the P2P DataChannel.
    for (const chunk of encodeLiveControlP2pTextChunks(JSON.stringify({ type: 'session.created', session: { id: 'mcpm-1' } }), 1)) {
      pc!.dc!.triggerBinary(chunk);
    }
    await connectPromise;
    await provider.disconnect();
    expect(created!.readyState).toBe(3);
  });
});
