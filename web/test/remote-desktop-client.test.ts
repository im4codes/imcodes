import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REMOTE_DESKTOP_ACCESS_MODE,
  REMOTE_DESKTOP_CHANNEL,
  REMOTE_DESKTOP_CONTROL_KIND,
  REMOTE_DESKTOP_CONTROL_REJECTION,
  REMOTE_DESKTOP_DATA_MSG,
  REMOTE_DESKTOP_ERROR,
  REMOTE_DESKTOP_INPUT_BLOCKED,
  REMOTE_DESKTOP_KEYBOARD_KIND,
  REMOTE_DESKTOP_HELD_INPUT,
  REMOTE_DESKTOP_LIMITS,
  REMOTE_DESKTOP_MSG,
  REMOTE_DESKTOP_MODE_REASON,
  REMOTE_DESKTOP_POINTER_KIND,
  REMOTE_DESKTOP_PROTOCOL_VERSION,
  REMOTE_DESKTOP_STATE,
  REMOTE_DESKTOP_STOP_ORIGIN,
  REMOTE_DESKTOP_TERMINAL_REASON,
} from '@shared/remote-desktop.js';
import { DAEMON_MSG } from '@shared/daemon-events.js';
import { validateRemoteDesktopBrowserMessage } from '@shared/remote-desktop.js';
import {
  applyH264ReceiveCodecPreference,
  applyOpusStereoReceiveCodecPreference,
  isRemoteDesktopWebRtcSupported,
  mungeOpusStereoOfferSdp,
  REMOTE_DESKTOP_CLIENT_ERROR,
  RemoteDesktopClient,
  chunkRemoteDesktopText,
  isRemoteDesktopKeyAllowed,
  prioritizeH264ReceiveCodecs,
  prioritizeOpusStereoReceiveCodecs,
} from '../src/remote-desktop-client.js';
import {
  REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT,
  clearRemoteDesktopBrowserDiagnostics,
  readRemoteDesktopBrowserDiagnostics,
} from '../src/remote-desktop-browser-diagnostics.js';

function videoCodec(mimeType: string, sdpFmtpLine?: string): RTCRtpCodec {
  return { mimeType, clockRate: 90_000, sdpFmtpLine };
}

describe('remote desktop receive codec compatibility', () => {
  it('prefers H.264 without removing codecs or their repair payloads', () => {
    const codecs = [
      videoCodec('video/VP8'),
      videoCodec('video/rtx', 'apt=96'),
      videoCodec('video/H264', 'packetization-mode=0'),
      videoCodec('video/red'),
      videoCodec('video/H264', 'packetization-mode=1'),
      videoCodec('video/VP9'),
    ];

    const preferred = prioritizeH264ReceiveCodecs(codecs);

    expect(preferred).toEqual([
      codecs[2],
      codecs[4],
      codecs[0],
      codecs[1],
      codecs[3],
      codecs[5],
    ]);
    expect(new Set(preferred)).toEqual(new Set(codecs));
  });

  it('leaves browser defaults alone when H.264 is unavailable', () => {
    expect(prioritizeH264ReceiveCodecs([
      videoCodec('video/VP8'),
      videoCodec('video/rtx', 'apt=96'),
    ])).toBeNull();
  });

  it('falls back to browser codec negotiation when preference application throws', () => {
    const setCodecPreferences = vi.fn(() => {
      throw new DOMException('unsupported codec preferences', 'OperationError');
    });
    const transceiver = { setCodecPreferences } as unknown as RTCRtpTransceiver;
    const codecs = [videoCodec('video/VP8'), videoCodec('video/H264')];

    expect(() => applyH264ReceiveCodecPreference(transceiver, codecs)).not.toThrow();
    expect(setCodecPreferences).toHaveBeenCalledWith([codecs[1], codecs[0]]);
  });
});

class FakeSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  readyState = FakeSocket.CONNECTING;
  binaryType = '';
  sent: string[] = [];

  open(): void {
    this.readyState = FakeSocket.OPEN;
    this.dispatchEvent(new Event('open'));
  }

  receive(value: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) }));
  }

  send(value: string): void { this.sent.push(value); }
  close(): void {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    this.dispatchEvent(new Event('close'));
  }
}

class FakeDataChannel extends EventTarget {
  readyState: RTCDataChannelState = 'connecting';
  binaryType: BinaryType = 'blob';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  sent: string[] = [];
  failNextSend = false;

  constructor(readonly label: string, readonly options: RTCDataChannelInit) { super(); }

  open(): void {
    this.readyState = 'open';
    this.dispatchEvent(new Event('open'));
  }

  receive(value: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) }));
  }

  send(value: string): void {
    if (this.failNextSend) {
      this.failNextSend = false;
      throw new DOMException('simulated send failure', 'OperationError');
    }
    this.sent.push(value);
  }
  close(): void {
    this.readyState = 'closed';
    this.dispatchEvent(new Event('close'));
  }
}

class FakePeer extends EventTarget {
  localDescription: RTCSessionDescription | null = null;
  remoteDescription: RTCSessionDescription | null = null;
  connectionState: RTCPeerConnectionState = 'new';
  iceConnectionState: RTCIceConnectionState = 'new';
  signalingState: RTCSignalingState = 'stable';
  channels = new Map<string, FakeDataChannel>();
  candidates: RTCIceCandidateInit[] = [];
  failRemoteDescription = false;
  stats: Array<Record<string, unknown>> = [];
  offerOptions: Array<RTCOfferOptions | undefined> = [];
  configuration: RTCConfiguration = {};
  configurationUpdates: RTCConfiguration[] = [];
  private readonly enforceImmutableConfig: boolean;

  constructor(initialConfiguration?: RTCConfiguration) {
    super();
    if (initialConfiguration !== undefined) {
      this.configuration = { ...initialConfiguration };
      this.enforceImmutableConfig = true;
    } else {
      this.enforceImmutableConfig = false;
    }
  }

  lastTransceiverReceiver: { jitterBufferTarget?: number; playoutDelayHint?: number } = {};
  transceiverReceiversByKind: Record<string, { jitterBufferTarget?: number; playoutDelayHint?: number }> = {};

  addTransceiver(kind = 'video'): RTCRtpTransceiver {
    this.lastTransceiverReceiver = {};
    this.transceiverReceiversByKind[kind] = this.lastTransceiverReceiver;
    return {
      setCodecPreferences: vi.fn(),
      receiver: this.lastTransceiverReceiver,
    } as unknown as RTCRtpTransceiver;
  }

  createDataChannel(label: string, options: RTCDataChannelInit): RTCDataChannel {
    const channel = new FakeDataChannel(label, options);
    this.channels.set(label, channel);
    return channel as unknown as RTCDataChannel;
  }

  async createOffer(options?: RTCOfferOptions): Promise<RTCSessionDescriptionInit> {
    this.offerOptions.push(options);
    return { type: 'offer', sdp: 'v=0\r\n' };
  }
  async setLocalDescription(value: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = value as RTCSessionDescription;
    if (value.type === 'offer') this.signalingState = 'have-local-offer';
    else if (value.type === 'answer' || value.type === 'rollback') this.signalingState = 'stable';
  }
  async setRemoteDescription(value: RTCSessionDescriptionInit): Promise<void> {
    if (this.failRemoteDescription) throw new DOMException('invalid answer', 'OperationError');
    this.remoteDescription = value as RTCSessionDescription;
    if (value.type === 'answer') this.signalingState = 'stable';
    else if (value.type === 'offer') this.signalingState = 'have-remote-offer';
  }
  failNextIceCandidate = false;
  async addIceCandidate(value: RTCIceCandidateInit): Promise<void> {
    if (this.failNextIceCandidate) {
      this.failNextIceCandidate = false;
      throw new DOMException('stale candidate', 'OperationError');
    }
    this.candidates.push(value);
  }
  async getStats(): Promise<RTCStatsReport> {
    return {
      forEach: (callback: (value: RTCStats) => void) => {
        for (const value of this.stats) callback(value as unknown as RTCStats);
      },
    } as unknown as RTCStatsReport;
  }
  getConfiguration(): RTCConfiguration { return this.configuration; }
  setConfiguration(configuration: RTCConfiguration): void {
    if (this.enforceImmutableConfig) {
      if (configuration.bundlePolicy !== this.configuration.bundlePolicy) {
        throw new DOMException('Cannot modify bundlePolicy after construction', 'InvalidModificationError');
      }
      if (this.configuration.iceCandidatePoolSize !== undefined
        && configuration.iceCandidatePoolSize !== this.configuration.iceCandidatePoolSize) {
        throw new DOMException('Cannot modify iceCandidatePoolSize after construction', 'InvalidModificationError');
      }
    }
    this.configuration = configuration;
    this.configurationUpdates.push(configuration);
  }
  connect(): void {
    this.connectionState = 'connected';
    this.dispatchEvent(new Event('connectionstatechange'));
  }
  emitLocalCandidate(candidate: string, sdpMid = '0'): void {
    this.dispatchEvent(Object.assign(new Event('icecandidate'), {
      candidate: { candidate, sdpMid },
    }));
  }
  /** Gathering's final event, which carries no candidate object at all. */
  emitEndOfCandidates(): void {
    this.dispatchEvent(Object.assign(new Event('icecandidate'), { candidate: null }));
  }
  close(): void { this.connectionState = 'closed'; }
}

beforeEach(() => {
  vi.stubGlobal('WebSocket', FakeSocket);
});

describe('RemoteDesktopClient', () => {
  it('does not let the latency guard lower an explicit Ultra resolution preference', () => {
    const client = new RemoteDesktopClient('controlled-mac', { onSnapshot: vi.fn() });
    const ultra = {
      maxHeight: 2160,
      maxFps: 30,
      maxBitrateBps: 30_000_000,
      priority: 'resolution',
    } as const;
    const internals = client as unknown as {
      desiredQualityPreference: typeof ultra;
      latencyGuardCapBps: number | null;
      effectiveQualityPreference(): typeof ultra;
    };
    internals.desiredQualityPreference = ultra;
    internals.latencyGuardCapBps = 1_200_000;
    expect(internals.effectiveQualityPreference()).toEqual(ultra);
  });

  it('preserves server retry guidance on an authorization error', async () => {
    let socket!: FakeSocket;
    const client = new RemoteDesktopClient('controlled-win', { onSnapshot: vi.fn() }, {
      fetchTicket: async () => 'ticket-retry-guidance',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: () => new FakePeer() as unknown as RTCPeerConnection,
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.ERROR,
      requestId: start.requestId,
      error: REMOTE_DESKTOP_ERROR.CAPABILITY_UNAVAILABLE,
      retryable: true,
    });

    await vi.waitFor(() => expect(client.current()).toMatchObject({
      state: REMOTE_DESKTOP_STATE.FAILED,
      error: REMOTE_DESKTOP_ERROR.CAPABILITY_UNAVAILABLE,
      retryable: true,
    }));
  });

  it('records track, peer/ICE and decoded-frame evidence in one bounded browser ring', async () => {
    vi.useFakeTimers();
    clearRemoteDesktopBrowserDiagnostics('controlled-win');
    let socket!: FakeSocket;
    let peer!: FakePeer;
    const client = new RemoteDesktopClient('controlled-win', { onSnapshot: vi.fn() }, {
      fetchTicket: async () => 'ticket-diagnostics',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
      isDocumentVisible: () => true,
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      requestId: start.requestId,
      sessionId: 'session_diagnos1',
      capability: 'd'.repeat(43),
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 1,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 0,
      iceServers: [],
    });
    await vi.waitFor(() => expect(peer).toBeDefined());

    const track = Object.assign(new EventTarget(), {
      id: 'track-is-not-recorded', muted: false, readyState: 'live' as MediaStreamTrackState,
    });
    peer.dispatchEvent(Object.assign(new Event('track'), {
      track,
      streams: [{ id: 'stream-is-not-recorded' }],
    }));
    track.muted = true;
    track.dispatchEvent(new Event('mute'));
    track.muted = false;
    track.dispatchEvent(new Event('unmute'));
    peer.connectionState = 'connected';
    peer.iceConnectionState = 'connected';
    peer.dispatchEvent(new Event('connectionstatechange'));
    peer.dispatchEvent(new Event('iceconnectionstatechange'));
    peer.stats = [{
      type: 'inbound-rtp', kind: 'video', bytesReceived: 12_345,
      packetsReceived: 234, framesReceived: 120, framesDecoded: 119,
      keyFramesDecoded: 3, framesDropped: 1, freezeCount: 2,
      totalFreezesDuration: 1.25, jitterBufferDelay: 0.75,
      jitterBufferEmittedCount: 118, timestamp: 2_000,
    }];
    await vi.advanceTimersByTimeAsync(1_000);

    const events = readRemoteDesktopBrowserDiagnostics('controlled-win');
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining([
      REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.TRACK,
      REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.TRACK_MUTE,
      REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.TRACK_UNMUTE,
      REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.PEER_CONNECTION_STATE,
      REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.PEER_ICE_STATE,
      REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.INBOUND_STATS,
    ]));
    expect(events.find((event) => (
      event.type === REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.INBOUND_STATS
    ))).toMatchObject({
      bytesReceived: 12_345,
      packetsReceived: 234,
      framesReceived: 120,
      framesDecoded: 119,
      keyFramesDecoded: 3,
      framesDropped: 1,
      freezeCount: 2,
      totalFreezesDurationMs: 1_250,
      jitterBufferDelayMs: 750,
      jitterBufferEmittedCount: 118,
    });
    expect(JSON.stringify(events)).not.toContain('track-is-not-recorded');
    expect(JSON.stringify(events)).not.toContain('stream-is-not-recorded');
    const eventCountAtStop = events.length;
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    track.muted = true;
    track.dispatchEvent(new Event('mute'));
    peer.connectionState = 'failed';
    peer.dispatchEvent(new Event('connectionstatechange'));
    expect(readRemoteDesktopBrowserDiagnostics('controlled-win')).toHaveLength(eventCountAtStop);
    vi.useRealTimers();
  });

  it('hints the video receiver to minimize jitter-buffer playout delay', async () => {
    let socket!: FakeSocket;
    let peer!: FakePeer;
    const client = new RemoteDesktopClient('controlled-win', { onSnapshot: vi.fn() }, {
      fetchTicket: async () => 'ticket-playout',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      requestId: start.requestId,
      sessionId: 'session_playout1',
      capability: 'e'.repeat(43),
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 1,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 0,
      iceServers: [],
    });
    await vi.waitFor(() => expect(peer).toBeDefined());

    // Every frame the jitter buffer holds back is uniform added latency for a
    // desktop the operator is actively controlling live -- Chrome's default
    // favors smooth playback over that, which is backwards here.
    expect(peer.transceiverReceiversByKind.video?.jitterBufferTarget).toBe(0);
    expect(peer.transceiverReceiversByKind.video?.playoutDelayHint).toBe(0);
    // Audio receiver must NOT force jitterBufferTarget=0 (prevents NetEQ/CoreAudio underruns).
    expect(peer.transceiverReceiversByKind.audio?.jitterBufferTarget).toBeUndefined();
    expect(peer.transceiverReceiversByKind.audio?.playoutDelayHint).toBe(0);
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('retries a weak signaling path and resumes the same peer without remounting its stream', async () => {
    vi.useFakeTimers();
    try {
      const sockets: FakeSocket[] = [];
      const peers: FakePeer[] = [];
      const snapshots: Array<ReturnType<RemoteDesktopClient['current']>> = [];
      const client = new RemoteDesktopClient('controlled-win', {
        onSnapshot: (snapshot) => snapshots.push({ ...snapshot }),
      }, {
        fetchTicket: async () => `ticket-${sockets.length + 1}`,
        createSocket: () => {
          const socket = new FakeSocket();
          sockets.push(socket);
          // The first connection succeeds, two reconnect attempts die before
          // opening, and the fourth socket finally reaches the server.
          queueMicrotask(() => (sockets.length === 2 || sockets.length === 3
            ? socket.close()
            : socket.open()));
          return socket as unknown as WebSocket;
        },
        createPeer: () => {
          const peer = new FakePeer();
          peers.push(peer);
          return peer as unknown as RTCPeerConnection;
        },
      });

      await client.start();
      const startMessage = JSON.parse(sockets[0]!.sent[0]!) as { requestId: string };
      const authority = {
        requestId: startMessage.requestId,
        sessionId: 'session_12345678',
        capability: 'a'.repeat(43),
        expiresAt: Date.now() + 60_000,
        leaseExpiresAt: Date.now() + 15_000,
        daemonGeneration: 7,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        iceServers: ['stun:stun.example.test:3478'],
      } as const;
      sockets[0]!.receive({ type: REMOTE_DESKTOP_MSG.AUTHORIZED, ...authority });
      await vi.waitFor(() => expect(
        sockets[0]!.sent.some((raw) => JSON.parse(raw).type === REMOTE_DESKTOP_MSG.OFFER),
      ).toBe(true));
      await vi.waitFor(() => expect(client.current().state)
        .toBe(REMOTE_DESKTOP_STATE.CONNECTING));
      const stream = { id: 'preserved-stream' } as unknown as MediaStream;
      snapshots.push({ ...client.current(), stream });
      (client as unknown as { snapshot: ReturnType<RemoteDesktopClient['current']> }).snapshot = {
        ...client.current(),
        state: REMOTE_DESKTOP_STATE.DIRECT,
        stream,
        inputEnabled: true,
      };

      sockets[0]!.close();
      await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_BACKOFF_MS);
      await vi.waitFor(() => expect(sockets).toHaveLength(2));
      await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_BACKOFF_MS * 2);
      await vi.waitFor(() => expect(sockets).toHaveLength(3));
      await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_BACKOFF_MS * 4);
      await vi.waitFor(() => expect(sockets).toHaveLength(4));

      expect(peers).toHaveLength(1);
      expect(client.current()).toMatchObject({
        state: REMOTE_DESKTOP_STATE.DIRECT,
        stream,
        inputEnabled: false,
      });
      expect(JSON.parse(sockets[3]!.sent[0]!)).toEqual({
        type: REMOTE_DESKTOP_MSG.RESUME,
        protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
        requestId: authority.requestId,
        sessionId: authority.sessionId,
        capability: authority.capability,
      });

      sockets[3]!.receive({
        type: REMOTE_DESKTOP_MSG.RESUMED,
        ...authority,
        inputEpoch: 2,
        leaseExpiresAt: Date.now() + 15_000,
      });
      await vi.waitFor(() => expect(sockets[3]!.sent.map((raw) => JSON.parse(raw).type))
        .toContain(REMOTE_DESKTOP_MSG.OFFER));

      expect(peers).toHaveLength(1);
      expect(peers[0]!.offerOptions.at(-1)).toEqual({ iceRestart: true });
      expect(peers[0]!.configuration.iceServers).toEqual([{
        urls: 'stun:stun.example.test:3478',
      }]);
      expect(client.current().stream).toBe(stream);
      expect(client.current().inputEpoch).toBe(2);
      expect(snapshots.some((snapshot) => snapshot.state === REMOTE_DESKTOP_STATE.FAILED)).toBe(false);
      client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails closed only after the full five-minute signaling recovery budget', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_800_000_000_000);
      const sockets: FakeSocket[] = [];
      const peers: FakePeer[] = [];
      const client = new RemoteDesktopClient('controlled-win', { onSnapshot: vi.fn() }, {
        fetchTicket: async () => `ticket-${sockets.length + 1}`,
        createSocket: () => {
          const socket = new FakeSocket();
          sockets.push(socket);
          queueMicrotask(() => socket.open());
          return socket as unknown as WebSocket;
        },
        createPeer: () => {
          const peer = new FakePeer();
          peers.push(peer);
          return peer as unknown as RTCPeerConnection;
        },
      });

      await client.start();
      const startMessage = JSON.parse(sockets[0]!.sent[0]!) as { requestId: string };
      sockets[0]!.receive({
        type: REMOTE_DESKTOP_MSG.AUTHORIZED,
        requestId: startMessage.requestId,
        sessionId: 'session_12345678',
        capability: 'a'.repeat(43),
        expiresAt: Date.now() + 10 * 60_000,
        leaseExpiresAt: Date.now() + 10 * 60_000,
        daemonGeneration: 7,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        iceServers: ['stun:stun.example.test:3478'],
      });
      await vi.waitFor(() => expect(peers).toHaveLength(1));
      await vi.waitFor(() => expect(client.current().state)
        .toBe(REMOTE_DESKTOP_STATE.CONNECTING));

      sockets[0]!.close();
      await vi.advanceTimersByTimeAsync(
        REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_GRACE_MS - 1,
      );
      expect(client.current().state).toBe(REMOTE_DESKTOP_STATE.RECONNECTING);
      expect(peers).toHaveLength(1);
      expect(peers[0]!.connectionState).not.toBe('closed');

      await vi.advanceTimersByTimeAsync(1);
      expect(client.current()).toMatchObject({
        state: REMOTE_DESKTOP_STATE.FAILED,
        terminalReason: REMOTE_DESKTOP_TERMINAL_REASON.BROWSER_DISCONNECTED,
        inputEnabled: false,
      });
      expect(peers[0]!.connectionState).toBe('closed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports the exact signaling bridge daemon lifecycle without treating it as remote-desktop data', async () => {
    let socket!: FakeSocket;
    const onDaemonReconnected = vi.fn();
    const onSnapshot = vi.fn();
    const client = new RemoteDesktopClient('sticky-server', {
      onSnapshot,
      onDaemonReconnected,
    }, {
      fetchTicket: async () => 'ticket-1',
      createPeer: () => new FakePeer() as unknown as RTCPeerConnection,
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
    });
    await client.start();
    const snapshotsBefore = onSnapshot.mock.calls.length;

    socket.receive({ type: DAEMON_MSG.RECONNECTED });

    expect(onDaemonReconnected).toHaveBeenCalledOnce();
    expect(onSnapshot).toHaveBeenCalledTimes(snapshotsBefore);
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('keeps guest bootstrap proof out of the URL and waits for redemption before START', async () => {
    let socket!: FakeSocket;
    let socketUrl = '';
    const fetchTicket = vi.fn();
    const guestBootstrapProof = {
      ticket: 'guest-ticket-secret',
      browserKeyThumbprint: 'browser-thumbprint',
      signature: 'browser-signature',
    };
    const dependencies = {
      fetchTicket,
      guestBootstrapProof,
      createPeer: () => new FakePeer() as unknown as RTCPeerConnection,
      createSocket: (url: string) => {
        socketUrl = url;
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
    };
    const client = new RemoteDesktopClient('sticky-server', { onSnapshot: vi.fn() }, dependencies);

    const starting = client.start();

    expect(fetchTicket).not.toHaveBeenCalled();
    expect(socketUrl).toContain('serverId=sticky-server');
    expect(socketUrl).not.toContain('ticket');
    expect(socketUrl).not.toContain('proof');
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    expect(JSON.parse(socket.sent[0]!)).toEqual(guestBootstrapProof);
    expect(socket.sent).toHaveLength(1);
    socket.receive({ type: REMOTE_DESKTOP_MSG.BOOTSTRAP_REDEEMED });
    await starting;
    expect(JSON.parse(socket.sent[1]!).type).toBe(REMOTE_DESKTOP_MSG.START);
    expect(dependencies.guestBootstrapProof).toBeUndefined();
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('defaults to independent Control but enables input only after every channel and worker acknowledgement', async () => {
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    let socket!: FakeSocket;
    let peer!: FakePeer;
    let now = 0;
    const snapshots: Array<ReturnType<RemoteDesktopClient['current']>> = [];
    const animationFrames: FrameRequestCallback[] = [];
    const client = new RemoteDesktopClient('controlled-win', {
      onSnapshot: (snapshot) => snapshots.push({ ...snapshot }),
    }, {
      fetchTicket: async () => 'ticket-1',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
      requestAnimationFrame: (callback) => {
        animationFrames.push(callback);
        return animationFrames.length;
      },
      cancelAnimationFrame: vi.fn(),
      now: () => now,
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      requestId: start.requestId,
      sessionId: 'session_12345678',
      capability: 'a'.repeat(43),
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 7,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: ['stun:stun.example.test:3478'],
    });
    await vi.waitFor(() => expect(socket.sent.map((raw) => JSON.parse(raw).type)).toContain(REMOTE_DESKTOP_MSG.OFFER));

    expect([...peer.channels.keys()]).toEqual([
      REMOTE_DESKTOP_CHANNEL.CONTROL,
      REMOTE_DESKTOP_CHANNEL.KEYBOARD,
      REMOTE_DESKTOP_CHANNEL.POINTER,
    ]);
    expect(peer.channels.get(REMOTE_DESKTOP_CHANNEL.POINTER)?.options).toMatchObject({ ordered: false, maxRetransmits: 0 });
    const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
    const keyboard = peer.channels.get(REMOTE_DESKTOP_CHANNEL.KEYBOARD)!;
    const pointer = peer.channels.get(REMOTE_DESKTOP_CHANNEL.POINTER)!;
    control.open();
    keyboard.open();
    expect(client.key('KeyA', 'a', true, false, { control: false, alt: false })).toBe(false);
    pointer.open();
    const keepaliveCall = intervalSpy.mock.calls.find((call) => (
      call[1] === REMOTE_DESKTOP_LIMITS.DATA_KEEPALIVE_INTERVAL_MS
    ));
    expect(keepaliveCall).toBeDefined();
    (keepaliveCall![0] as () => void)();
    expect(JSON.parse(control.sent.at(-1)!)).toMatchObject({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      kind: 'keepalive',
    });
    expect(client.key('KeyA', 'a', true, false, { control: false, alt: false })).toBe(false);
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: 'session_12345678',
      sequence: 1,
      layoutRevision: 1,
      displays: [{
        id: 'display_initial1',
        label: 'DISPLAY1',
        primary: true,
        available: true,
        width: 1920,
        height: 1080,
        dpiScale: 1.5,
        rotation: 0,
      }],
      selectedDisplayId: 'display_initial1',
    });
    const initialReadyStatus = {
      type: REMOTE_DESKTOP_MSG.STATUS,
      requestId: start.requestId,
      sessionId: 'session_12345678',
      capability: 'a'.repeat(43),
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      selectedDisplayId: 'display_initial1',
      layoutRevision: 1,
      inputEnabled: true,
      viewerCount: 1,
      controllerCount: 1,
    } as const;
    socket.receive(initialReadyStatus);
    await vi.waitFor(() => expect(client.current().inputEnabled).toBe(false));
    (keepaliveCall![0] as () => void)();
    expect(JSON.parse(control.sent.at(-1)!)).toMatchObject({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      kind: REMOTE_DESKTOP_CONTROL_KIND.KEEPALIVE,
    });
    socket.receive(initialReadyStatus);
    await vi.waitFor(() => expect(client.current().inputEnabled).toBe(false));
    expect(client.acknowledgePresentedFrame(1920, 1080)).toBe(true);
    expect(JSON.parse(control.sent.at(-1)!)).toMatchObject({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      kind: REMOTE_DESKTOP_CONTROL_KIND.FRAME_PRESENTED,
      displayId: 'display_initial1',
      frameWidth: 1920,
      frameHeight: 1080,
      layoutRevision: 1,
    });
    socket.receive(initialReadyStatus);
    await vi.waitFor(() => expect(client.current().inputEnabled).toBe(true));
    intervalSpy.mockRestore();

    const clipboardPromise = client.requestRemoteClipboard();
    const clipboardRequest = JSON.parse(control.sent.at(-1)!);
    expect(clipboardRequest).toMatchObject({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      kind: REMOTE_DESKTOP_CONTROL_KIND.COPY_SELECTION,
    });
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.CLIPBOARD,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: 'session_12345678',
      sequence: 4,
      requestId: clipboardRequest.requestId,
      available: true,
      text: 'selected remotely',
    });
    await expect(clipboardPromise).resolves.toBe('selected remotely');

    expect(client.key('ControlLeft', 'Control', true, false, { control: true, alt: false })).toBe(true);
    expect(client.pointerButton('left', true, 0.4, 0.6)).toBe(true);
    expect(client.pointerClick('left', 0.4, 0.6)).toBe(true);
    expect(JSON.parse(control.sent.at(-1)!)).toMatchObject({
      type: REMOTE_DESKTOP_DATA_MSG.POINTER,
      kind: REMOTE_DESKTOP_POINTER_KIND.BUTTON_CLICK,
      button: 'left',
      x: 0.4,
      y: 0.6,
    });
    client.releasePointerButtons();
    expect(JSON.parse(control.sent.at(-1)!)).toMatchObject({
      type: REMOTE_DESKTOP_DATA_MSG.POINTER,
      kind: REMOTE_DESKTOP_POINTER_KIND.BUTTON_UP,
      button: 'left',
    });
    expect(client.key('ControlLeft', 'Control', false, false, { control: false, alt: false })).toBe(true);

    // Browser-reserved Cmd+E can swallow KeyE's keyup. The next Meta release
    // must heal the non-modifier as well, while an explicit exceptCode keeps
    // the current transition untouched.
    expect(client.key('MetaLeft', 'Meta', true, false, { control: false, alt: false })).toBe(true);
    expect(client.key('KeyE', 'e', true, false, { control: false, alt: false })).toBe(true);
    client.noteMetaChordKey('KeyE', 'e', true);
    const beforeModifierReconcile = keyboard.sent.length;
    client.reconcileModifiers({ meta: false }, 'MetaLeft');
    expect(keyboard.sent).toHaveLength(beforeModifierReconcile + 1);
    expect(JSON.parse(keyboard.sent.at(-1)!)).toMatchObject({
      kind: REMOTE_DESKTOP_KEYBOARD_KIND.KEY_UP,
      code: 'KeyE',
      key: 'e',
    });
    expect(client.key('MetaLeft', 'Meta', false, false, { control: false, alt: false })).toBe(true);

    expect(client.key('KeyA', 'a', true, false, { control: false, alt: false })).toBe(true);
    const keyDown = JSON.parse(keyboard.sent.at(-1)!) as { sequence: number };
    expect(keyDown).toMatchObject({
      type: REMOTE_DESKTOP_DATA_MSG.KEYBOARD,
      inputEpoch: 1,
      code: 'KeyA',
    });
    keyboard.failNextSend = true;
    expect(client.key('KeyA', 'a', false, false, { control: false, alt: false })).toBe(false);
    client.releaseAll();
    // RELEASE_ALL first, then the unacknowledged "I hold nothing" declaration.
    expect(JSON.parse(control.sent.at(-2)!)).toMatchObject({
      type: REMOTE_DESKTOP_DATA_MSG.RELEASE_ALL,
      inputEpoch: 1,
    });
    expect(JSON.parse(control.sent.at(-1)!)).toMatchObject({
      type: REMOTE_DESKTOP_DATA_MSG.HELD_INPUT,
      keys: '',
      buttons: '',
    });

    expect(client.pointerButton('left', true, 0.4, 0.6)).toBe(true);
    control.failNextSend = true;
    expect(client.pointerButton('left', false, 0.4, 0.6)).toBe(false);
    client.releaseAll();
    // RELEASE_ALL first, then the unacknowledged "I hold nothing" declaration.
    expect(JSON.parse(control.sent.at(-2)!)).toMatchObject({
      type: REMOTE_DESKTOP_DATA_MSG.RELEASE_ALL,
      inputEpoch: 1,
    });
    expect(JSON.parse(control.sent.at(-1)!)).toMatchObject({
      type: REMOTE_DESKTOP_DATA_MSG.HELD_INPUT,
      keys: '',
      buttons: '',
    });
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: 'session_12345678',
      sequence: 1,
      layoutRevision: 1,
      inputEpoch: 1,
      kind: 'input_ack',
      acknowledgedSequence: keyDown.sequence,
    });
    expect(client.current().lastAcknowledgedInputSequence).toBe(keyDown.sequence);
    now = 100;
    client.pointerMove(0.1, 0.2);
    expect(JSON.parse(pointer.sent.at(-1)!)).toMatchObject({ x: 0.1, y: 0.2, inputEpoch: 1 });
    expect(JSON.parse(control.sent.at(-1)!)).toMatchObject({
      kind: REMOTE_DESKTOP_POINTER_KIND.MOVE,
      x: 0.1,
      y: 0.2,
      inputEpoch: 1,
    });
    client.pointerMove(0.8, 0.9);
    expect(animationFrames).toHaveLength(1);
    animationFrames[0]!(0);
    expect(JSON.parse(pointer.sent.at(-1)!)).toMatchObject({ x: 0.8, y: 0.9, inputEpoch: 1 });

    const sentBeforeBackpressure = pointer.sent.length;
    const reliableBeforeBackpressure = control.sent.length;
    pointer.bufferedAmount = 1_000_000;
    now = 150;
    client.pointerMove(0.2, 0.3);
    expect(animationFrames).toHaveLength(2);
    animationFrames[1]!(1);
    expect(pointer.sent).toHaveLength(sentBeforeBackpressure);
    // The reliable sample now runs at the cadence following needs, so a
    // congested fast channel no longer means the cursor stops: this move
    // leaves on the reliable channel instead of being dropped with it.
    expect(control.sent).toHaveLength(reliableBeforeBackpressure + 1);
    expect(JSON.parse(control.sent.at(-1)!)).toMatchObject({
      kind: REMOTE_DESKTOP_POINTER_KIND.MOVE,
      x: 0.2,
      y: 0.3,
    });

    // Even while the best-effort channel is congested, a bounded reliable
    // position sample makes the remote Windows cursor converge to the local
    // pointer instead of getting stuck at the last delivered packet.
    now = 250;
    client.pointerMove(0.7, 0.6);
    expect(animationFrames).toHaveLength(3);
    animationFrames[2]!(2);
    expect(pointer.sent).toHaveLength(sentBeforeBackpressure);
    expect(JSON.parse(control.sent.at(-1)!)).toMatchObject({
      kind: REMOTE_DESKTOP_POINTER_KIND.MOVE,
      x: 0.7,
      y: 0.6,
    });
    pointer.bufferedAmount = 0;

    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: 'session_12345678',
      sequence: 2,
      layoutRevision: 2,
      displays: [{
        id: 'display_12345678',
        label: 'DISPLAY2',
        primary: false,
        available: true,
        width: 3840,
        height: 2160,
        dpiScale: 2.25,
        rotation: 0,
      }],
      selectedDisplayId: 'display_12345678',
    });
    await vi.waitFor(() => expect(client.current()).toMatchObject({
      layoutRevision: 2,
      inputEnabled: false,
    }));
    expect(client.acknowledgePresentedFrame(1080, 1920)).toBe(false);
    socket.receive({
      type: REMOTE_DESKTOP_MSG.STATUS,
      requestId: start.requestId,
      sessionId: 'session_12345678',
      capability: 'a'.repeat(43),
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      selectedDisplayId: 'display_initial1',
      layoutRevision: 1,
      inputEnabled: true,
      viewerCount: 1,
      controllerCount: 1,
    });
    await vi.waitFor(() => expect(client.current().inputEnabled).toBe(false));
    socket.receive({
      type: REMOTE_DESKTOP_MSG.STATUS,
      requestId: start.requestId,
      sessionId: 'session_12345678',
      capability: 'a'.repeat(43),
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      selectedDisplayId: 'display_12345678',
      layoutRevision: 2,
      inputEnabled: true,
      viewerCount: 1,
      controllerCount: 1,
    });
    await vi.waitFor(() => expect(client.current().inputEnabled).toBe(false));
    expect(client.acknowledgePresentedFrame(3840, 2160)).toBe(true);
    expect(JSON.parse(control.sent.at(-1)!)).toMatchObject({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      kind: REMOTE_DESKTOP_CONTROL_KIND.FRAME_PRESENTED,
      displayId: 'display_12345678',
      frameWidth: 3840,
      frameHeight: 2160,
      layoutRevision: 2,
    });
    socket.receive({
      type: REMOTE_DESKTOP_MSG.STATUS,
      requestId: start.requestId,
      sessionId: 'session_12345678',
      capability: 'a'.repeat(43),
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      selectedDisplayId: 'display_12345678',
      layoutRevision: 2,
      inputEnabled: true,
      viewerCount: 1,
      controllerCount: 1,
    });
    await vi.waitFor(() => expect(client.current().inputEnabled).toBe(true));

    const messagesBeforeNoop = control.sent.length;
    expect(client.setDisplayMode('display_12345678', 3840, 2160)).toBe(true);
    expect(control.sent).toHaveLength(messagesBeforeNoop);
    expect(client.setDisplayScale('display_12345678', 225)).toBe(true);
    expect(control.sent).toHaveLength(messagesBeforeNoop);
    expect(client.setDisplayScale('display_12345678', 110)).toBe(false);
    expect(client.setDisplayMode('display_12345678', 1024, 768)).toBe(false);
    expect(client.setDisplayMode('missing-display', 1280, 720)).toBe(false);
    expect(client.setDisplayMode('display_12345678', 1280, 720)).toBe(true);
    expect(JSON.parse(control.sent.at(-1)!)).toMatchObject({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      kind: 'set_display_mode',
      displayId: 'display_12345678',
      width: 1280,
      height: 720,
      layoutRevision: 2,
      inputEpoch: 1,
    });
    expect(client.current()).toMatchObject({
      state: REMOTE_DESKTOP_STATE.SWITCHING_DISPLAY,
      inputEnabled: false,
    });
    // A layout change gets a budget sized for rebuilding the capture stack,
    // not the few seconds that used to turn a resolution switch into a peer
    // failure.
    expect(timeoutSpy.mock.calls.some((call) => call[1] === 20_000)).toBe(true);
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: 'session_12345678',
      sequence: 3,
      layoutRevision: 3,
      displays: [{
        id: 'display_12345678',
        label: 'DISPLAY2',
        primary: false,
        available: true,
        width: 1280,
        height: 720,
        dpiScale: 2.25,
        rotation: 0,
      }],
      selectedDisplayId: 'display_12345678',
    });
    expect(client.acknowledgePresentedFrame(1280, 720)).toBe(true);
    expect(JSON.parse(control.sent.at(-1)!)).toMatchObject({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      kind: REMOTE_DESKTOP_CONTROL_KIND.FRAME_PRESENTED,
      displayId: 'display_12345678',
      frameWidth: 1280,
      frameHeight: 720,
      layoutRevision: 3,
    });
    socket.receive({
      type: REMOTE_DESKTOP_MSG.STATUS,
      requestId: start.requestId,
      sessionId: 'session_12345678',
      capability: 'a'.repeat(43),
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      selectedDisplayId: 'display_12345678',
      layoutRevision: 3,
      inputEnabled: true,
      viewerCount: 1,
      controllerCount: 1,
    });
    await vi.waitFor(() => expect(client.current().inputEnabled).toBe(true));
    timeoutSpy.mockRestore();

    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: 'session_12345678',
      sequence: 4,
      layoutRevision: 4,
      displays: [{
        id: 'display_replacement',
        label: 'DISPLAY3',
        primary: true,
        available: true,
        width: 1920,
        height: 1080,
        dpiScale: 1.5,
        rotation: 0,
      }],
    });
    await vi.waitFor(() => expect(client.current()).toMatchObject({
      selectedDisplayId: undefined,
      layoutRevision: 4,
      inputEnabled: false,
    }));
    socket.receive({
      type: REMOTE_DESKTOP_MSG.STATUS,
      requestId: start.requestId,
      sessionId: 'session_12345678',
      capability: 'a'.repeat(43),
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.SWITCHING_DISPLAY,
      route: 'direct',
      inputEnabled: false,
      viewerCount: 1,
      controllerCount: 1,
    });
    expect(client.selectDisplay('display_replacement')).toBe(true);
    expect(JSON.parse(control.sent.at(-1)!)).toMatchObject({
      kind: 'select_display',
      displayId: 'display_replacement',
      layoutRevision: 4,
    });

    client.setMode(REMOTE_DESKTOP_ACCESS_MODE.VIEW);
    expect(client.current().inputEnabled).toBe(false);
    expect(control.sent.map((raw) => JSON.parse(raw).type)).toContain(REMOTE_DESKTOP_DATA_MSG.RELEASE_ALL);
    socket.receive({
      type: REMOTE_DESKTOP_MSG.MODE_STATE,
      requestId: start.requestId,
      sessionId: 'session_12345678',
      capability: 'a'.repeat(43),
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 2,
      reason: REMOTE_DESKTOP_MODE_REASON.USER_SELECTED,
    });
    await vi.waitFor(() => expect(client.current()).toMatchObject({ mode: 'view', inputEpoch: 2, inputEnabled: false }));
    client.setMode(REMOTE_DESKTOP_ACCESS_MODE.CONTROL);
    socket.receive({
      type: REMOTE_DESKTOP_MSG.ERROR,
      requestId: start.requestId,
      error: REMOTE_DESKTOP_ERROR.ACCESS_DENIED,
      retryable: false,
    });
    await vi.waitFor(() => expect(client.current()).toMatchObject({
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      modeError: REMOTE_DESKTOP_ERROR.ACCESS_DENIED,
    }));
    expect(client.current().state).not.toBe(REMOTE_DESKTOP_STATE.FAILED);
    expect(snapshots.length).toBeGreaterThan(3);
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.QUALITY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: 'session_12345678',
      sequence: 4,
      preset: '1080p30',
      encoderClass: 'hardware',
      width: 1920,
      height: 1080,
      fps: 30,
      bitrateBps: 6_000_000,
      droppedFrames: 0,
      rttMs: 12,
    });
    peer.stats = [{
      type: 'inbound-rtp',
      kind: 'video',
      bytesReceived: 54_321,
      timestamp: 1_000,
    }];
    peer.connect();
    await vi.waitFor(() => expect(client.current().quality).toBeDefined());
    await vi.waitFor(() => expect(client.current()).toMatchObject({
      pointerMoveCalls: 4,
      pointerMoveGateRejected: 0,
      pointerMoveChannelUnavailable: 0,
      pointerMoveBackpressureDrops: 2,
      pointerMoveSendFailures: 0,
      pointerMovesSent: 2,
      pointerMovesMirrored: 3,
    }));
    peer.connectionState = 'failed';
    peer.dispatchEvent(new Event('connectionstatechange'));
    await vi.waitFor(() => expect(socket.sent.filter((raw) => (
      JSON.parse(raw).type === REMOTE_DESKTOP_MSG.OFFER
    ))).toHaveLength(2));
    expect(peer.offerOptions.at(-1)).toEqual({ iceRestart: true });
    expect(client.current()).toMatchObject({
      state: REMOTE_DESKTOP_STATE.RECONNECTING,
      inputEnabled: false,
      reconnectCount: 1,
    });
    const beforeNoInputReconcile = keyboard.sent.length;
    client.reconcileModifiers({ control: false });
    expect(keyboard.sent).toHaveLength(beforeNoInputReconcile);
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.STOP,
      stopOrigin: REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE,
      aggregateBytesReceived: 54_321,
    });
  });

  it('zeroes the viewer/controller footer and other live-only fields once the session tears down', async () => {
    let socket!: FakeSocket;
    const client = new RemoteDesktopClient('controlled-mac', { onSnapshot: vi.fn() }, {
      fetchTicket: async () => 'ticket-teardown',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: () => new FakePeer() as unknown as RTCPeerConnection,
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    const authority = {
      requestId: start.requestId,
      sessionId: 'session_12345678',
      capability: 'a'.repeat(43),
    };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 1,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: ['stun:stun.example.test:3478'],
    });
    // A live STATUS reports someone actually watching -- this is exactly the
    // state a stale-forever footer would keep showing after Stop.
    socket.receive({
      type: REMOTE_DESKTOP_MSG.STATUS,
      ...authority,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      inputEnabled: true,
      viewerCount: 1,
      controllerCount: 1,
      signInScreen: true,
      unlockAvailable: true,
    });
    await vi.waitFor(() => expect(client.current().viewerCount).toBe(1));
    expect(client.current()).toMatchObject({
      route: 'direct',
      viewerCount: 1,
      controllerCount: 1,
      signInScreen: true,
      unlockAvailable: true,
    });

    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);

    expect(client.current()).toMatchObject({
      state: REMOTE_DESKTOP_STATE.STOPPED,
      viewerCount: 0,
      controllerCount: 0,
      route: undefined,
      quality: undefined,
      signInScreen: false,
      unlockAvailable: false,
      inputBlocked: undefined,
    });
  });

  it('chunks paste text on UTF-8 and UTF-16 boundaries without splitting surrogate pairs', () => {
    const chunks = chunkRemoteDesktopText(`${'界'.repeat(1_500)}${'😀'.repeat(1_100)}`);
    expect(chunks).not.toBeNull();
    expect(chunks!.join('')).toBe(`${'界'.repeat(1_500)}${'😀'.repeat(1_100)}`);
    expect(chunks!.every((chunk) => (
      new TextEncoder().encode(chunk).byteLength <= REMOTE_DESKTOP_LIMITS.TEXT_BYTES
      && chunk.length <= REMOTE_DESKTOP_LIMITS.TEXT_CODE_UNITS
    ))).toBe(true);
    const oversized = chunkRemoteDesktopText('x'.repeat(REMOTE_DESKTOP_LIMITS.PASTE_TEXT_BYTES + 1));
    expect(oversized).not.toBeNull();
    expect(oversized!.join('')).toHaveLength(REMOTE_DESKTOP_LIMITS.PASTE_TEXT_BYTES + 1);
  });

  it('keeps the browser peer and visible state while Windows hands off to a new console session', async () => {
    let socket!: FakeSocket;
    const peers: FakePeer[] = [];
    const snapshots: Array<ReturnType<RemoteDesktopClient['current']>> = [];
    const client = new RemoteDesktopClient('controlled-win', {
      onSnapshot: (snapshot) => snapshots.push({ ...snapshot }),
    }, {
      fetchTicket: async () => 'ticket-handover',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: () => {
        const peer = new FakePeer();
        peers.push(peer);
        return peer as unknown as RTCPeerConnection;
      },
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    const authority = {
      requestId: start.requestId,
      sessionId: 'session_12345678',
      capability: 'a'.repeat(43),
    };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 7,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 0,
      iceServers: ['stun:stun.example.test:3478'],
    });
    await vi.waitFor(() => expect(peers).toHaveLength(1));
    await vi.waitFor(() => expect(socket.sent.map((raw) => JSON.parse(raw).type))
      .toContain(REMOTE_DESKTOP_MSG.OFFER));
    const peer = peers[0]!;
    socket.receive({
      type: REMOTE_DESKTOP_MSG.ANSWER,
      ...authority,
      sdp: 'v=0\r\nold-worker',
    });
    await vi.waitFor(() => expect(peer.remoteDescription?.sdp).toContain('old-worker'));
    socket.receive({
      type: REMOTE_DESKTOP_MSG.STATUS,
      ...authority,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 0,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      inputEnabled: false,
      viewerCount: 1,
      controllerCount: 0,
    });
    await vi.waitFor(() => expect(client.current().state).toBe(REMOTE_DESKTOP_STATE.DIRECT));
    const firstControl = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL);

    socket.receive({ type: REMOTE_DESKTOP_MSG.RENEGOTIATE, ...authority });

    // The same PeerConnection ICE-restarts against the replacement native
    // worker. Only SCTP channels are rebuilt; the mounted stream/last frame and
    // current visible state never enter the reconnecting UI.
    await vi.waitFor(() => expect(peers).toHaveLength(1));
    const sentOffers = () => socket.sent
      .map((raw) => JSON.parse(raw) as { type: string; sessionId?: string; capability?: string })
      .filter((message) => message.type === REMOTE_DESKTOP_MSG.OFFER);
    await vi.waitFor(() => expect(sentOffers()).toHaveLength(2));
    const offers = sentOffers();
    expect(offers[1]).toMatchObject({
      sessionId: authority.sessionId,
      capability: authority.capability,
    });
    expect(peer.offerOptions.at(-1)).toEqual({ iceRestart: true });
    expect(peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)).not.toBe(firstControl);
    peer.connectionState = 'connecting';
    peer.dispatchEvent(new Event('connectionstatechange'));
    expect(client.current().state).toBe(REMOTE_DESKTOP_STATE.DIRECT);
    socket.receive({
      type: REMOTE_DESKTOP_MSG.ICE,
      ...authority,
      candidate: 'candidate:new-worker',
      mid: '0',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The old remoteDescription remains installed until the replacement
    // ANSWER, but its new-generation candidate must still wait for that answer.
    expect(peer.candidates).toHaveLength(0);
    socket.receive({
      type: REMOTE_DESKTOP_MSG.ANSWER,
      ...authority,
      sdp: 'v=0\r\nnew-worker',
    });
    await vi.waitFor(() => expect(peer.candidates).toEqual([{
      candidate: 'candidate:new-worker',
      sdpMid: '0',
    }]));
    expect(snapshots.some((snapshot) => snapshot.state === REMOTE_DESKTOP_STATE.FAILED)).toBe(false);
    expect(snapshots.some((snapshot) => snapshot.state === REMOTE_DESKTOP_STATE.RECONNECTING)).toBe(false);
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('surfaces a refused layout command instead of letting the click vanish', async () => {
    let socket!: FakeSocket;
    let peer!: FakePeer;
    const client = new RemoteDesktopClient('controlled-win', { onSnapshot: vi.fn() }, {
      fetchTicket: async () => 'ticket-reject',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      requestId: start.requestId,
      sessionId: 'session_12345678',
      capability: 'a'.repeat(43),
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 7,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: ['stun:stun.example.test:3478'],
    });
    await vi.waitFor(() => expect(peer).toBeDefined());
    const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
    control.open();

    // Refused locally: input is not ready, so nothing is sent — but the
    // operator still learns why the resolution did not change.
    const sentBefore = control.sent.length;
    expect(client.setDisplayMode('display_initial1', 1920, 1080)).toBe(false);
    expect(control.sent).toHaveLength(sentBefore);
    expect(client.current().controlRejection).toMatchObject({
      id: 1,
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_DISPLAY_MODE,
      reason: REMOTE_DESKTOP_CONTROL_REJECTION.DISPLAY_UNAVAILABLE,
      displayId: 'display_initial1',
    });

    // Refused by the node: a driver with no monitor attached offers no such
    // mode. The id advances so the same reason can be shown again.
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL_REJECTED,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: 'session_12345678',
      sequence: 4,
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_DISPLAY_MODE,
      reason: REMOTE_DESKTOP_CONTROL_REJECTION.MODE_UNSUPPORTED,
      displayId: 'display_initial1',
    });
    expect(client.current().controlRejection).toMatchObject({
      id: 2,
      reason: REMOTE_DESKTOP_CONTROL_REJECTION.MODE_UNSUPPORTED,
    });

    // A rejection naming another session is not this session's answer.
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL_REJECTED,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: 'session_87654321',
      sequence: 5,
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_DISPLAY_MODE,
      reason: REMOTE_DESKTOP_CONTROL_REJECTION.MODE_CHANGE_FAILED,
    });
    expect(client.current().controlRejection?.id).toBe(2);
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('offers unlock only when the node says it can answer its own sign-in screen', async () => {
    let socket!: FakeSocket;
    let peer!: FakePeer;
    const client = new RemoteDesktopClient('controlled-win', { onSnapshot: vi.fn() }, {
      fetchTicket: async () => 'ticket-unlock',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    const authority = {
      requestId: start.requestId,
      sessionId: 'session_12345678',
      capability: 'a'.repeat(43),
    };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 7,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: ['stun:stun.example.test:3478'],
    });
    await vi.waitFor(() => expect(peer).toBeDefined());
    const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
    control.open();

    socket.receive({
      type: REMOTE_DESKTOP_MSG.STATUS,
      ...authority,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      inputEnabled: false,
      signInScreen: true,
      unlockAvailable: true,
    });
    await vi.waitFor(() => expect(client.current().signInScreen).toBe(true));
    expect(client.current().unlockAvailable).toBe(true);

    // Without input authority the request is refused here and explained,
    // rather than sent and silently dropped by the node.
    const sentBefore = control.sent.length;
    expect(client.requestUnlock()).toBe(false);
    expect(control.sent).toHaveLength(sentBefore);
    expect(client.current().controlRejection).toMatchObject({
      kind: REMOTE_DESKTOP_CONTROL_KIND.UNLOCK,
      reason: REMOTE_DESKTOP_CONTROL_REJECTION.NOT_PERMITTED,
    });
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('allows unlock before FRAME_PRESENTED once control channels are open and enforces control/availability gates', async () => {
    let socket!: FakeSocket;
    let peer!: FakePeer;
    const client = new RemoteDesktopClient('controlled-win', { onSnapshot: vi.fn() }, {
      fetchTicket: async () => 'ticket-unlock-fast',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    const authority = {
      requestId: start.requestId,
      sessionId: 'session_12345678',
      capability: 'a'.repeat(43),
    };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 7,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: ['stun:stun.example.test:3478'],
    });
    await vi.waitFor(() => expect(peer).toBeDefined());
    const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
    const keyboard = peer.channels.get(REMOTE_DESKTOP_CHANNEL.KEYBOARD)!;
    const pointer = peer.channels.get(REMOTE_DESKTOP_CHANNEL.POINTER)!;
    control.open();
    keyboard.open();
    pointer.open();

    socket.receive({
      type: REMOTE_DESKTOP_MSG.STATUS,
      ...authority,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      inputEnabled: false,
      inputBlocked: 'awaiting_frame',
      signInScreen: true,
      unlockAvailable: true,
    });
    await vi.waitFor(() => expect(client.current().unlockEnabled).toBe(true));
    expect(client.current().inputEnabled).toBe(false);

    // Unlock must work immediately before FRAME_PRESENTED arrives.
    expect(client.requestUnlock()).toBe(true);
    expect(JSON.parse(control.sent[control.sent.length - 1]!)).toMatchObject({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      kind: REMOTE_DESKTOP_CONTROL_KIND.UNLOCK,
      sessionId: authority.sessionId,
      inputEpoch: 1,
    });

    // If unlockAvailable is false while unlockEnabled is true, reject with UNLOCK_UNAVAILABLE.
    socket.receive({
      type: REMOTE_DESKTOP_MSG.STATUS,
      ...authority,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      inputEnabled: false,
      inputBlocked: 'awaiting_frame',
      signInScreen: true,
      unlockAvailable: false,
    });
    await vi.waitFor(() => expect(client.current().unlockAvailable).toBe(false));
    expect(client.requestUnlock()).toBe(false);
    expect(client.current().controlRejection).toMatchObject({
      kind: REMOTE_DESKTOP_CONTROL_KIND.UNLOCK,
      reason: REMOTE_DESKTOP_CONTROL_REJECTION.UNLOCK_UNAVAILABLE,
    });

    // Switching to VIEW mode must drop unlockEnabled and reject with NOT_PERMITTED.
    socket.receive({
      type: REMOTE_DESKTOP_MSG.MODE_STATE,
      ...authority,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 2,
      reason: REMOTE_DESKTOP_MODE_REASON.USER_SELECTED,
    });
    await vi.waitFor(() => expect(client.current().mode).toBe(REMOTE_DESKTOP_ACCESS_MODE.VIEW));
    expect(client.current().unlockEnabled).toBe(false);
    expect(client.requestUnlock()).toBe(false);
    expect(client.current().controlRejection).toMatchObject({
      kind: REMOTE_DESKTOP_CONTROL_KIND.UNLOCK,
      reason: REMOTE_DESKTOP_CONTROL_REJECTION.NOT_PERMITTED,
    });
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('marks retry starts with a bounded reconnect attempt', async () => {
    let socket!: FakeSocket;
    const client = new RemoteDesktopClient('controlled-win', { onSnapshot: vi.fn() }, {
      fetchTicket: async () => 'ticket-retry',
      createPeer: () => new FakePeer() as unknown as RTCPeerConnection,
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
    });
    await client.start(2);
    expect(JSON.parse(socket.sent[0]!)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.START,
      reconnectAttempt: 2,
    });
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('keeps an explicit preset floor through still, steady, and lagging samples', async () => {
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    let socket!: FakeSocket;
    let peer!: FakePeer;
    let now = 0;
    const client = new RemoteDesktopClient('controlled-linux', { onSnapshot: vi.fn() }, {
      fetchTicket: async () => 'ticket-quality',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
      now: () => now,
      isDocumentVisible: () => true,
    });
    const smooth = { maxHeight: 1080, maxFps: 30, maxBitrateBps: 6_000_000, priority: 'framerate' } as const;
    expect(client.setQualityPreference(smooth)).toBe(true);
    expect(client.setQualityPreference({ ...smooth, maxFps: 45 } as never)).toBe(false);

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    const authority = { requestId: start.requestId, sessionId: 'session_quality1', capability: 'q'.repeat(43) };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      expiresAt: 60_000,
      leaseExpiresAt: 15_000,
      daemonGeneration: 1,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: [],
      relayBitrateCapBps: 500_000,
    });
    await vi.waitFor(() => expect(peer).toBeDefined());
    expect(client.current().relayBitrateCapBps).toBe(500_000);
    const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
    control.open();
    const qualityControls = () => control.sent
      .map((raw) => JSON.parse(raw) as Record<string, unknown>)
      .filter((message) => message.kind === REMOTE_DESKTOP_CONTROL_KIND.SET_QUALITY_PREFERENCE);

    // An older worker never advertised support: nothing may reach it.
    const status = {
      type: REMOTE_DESKTOP_MSG.STATUS,
      ...authority,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.RELAYED,
      route: 'relay',
      inputEnabled: false,
    };
    socket.receive(status);
    await vi.waitFor(() => expect(client.current().qualityPreferenceSupported).toBe(false));
    expect(qualityControls()).toHaveLength(0);

    socket.receive({ ...status, qualityPreference: true });
    await vi.waitFor(() => expect(qualityControls()).toHaveLength(1));
    expect(qualityControls()[0]).toMatchObject({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      maxHeight: 1080, maxFps: 30, maxBitrateBps: 6_000_000, priority: 'framerate',
    });
    // Repeated status frames do not resend an unchanged preference.
    socket.receive({ ...status, qualityPreference: true });
    expect(qualityControls()).toHaveLength(1);

    // A quality refusal is surfaced once, then repeated STATUS frames must not
    // replay the same request or keep the notice alive indefinitely.
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL_REJECTED,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: authority.sessionId,
      sequence: 7,
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_QUALITY_PREFERENCE,
      reason: REMOTE_DESKTOP_CONTROL_REJECTION.QUALITY_UNAVAILABLE,
    });
    expect(client.current().controlRejection).toMatchObject({
      id: 1,
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_QUALITY_PREFERENCE,
      reason: REMOTE_DESKTOP_CONTROL_REJECTION.QUALITY_UNAVAILABLE,
    });
    socket.receive({ ...status, qualityPreference: true });
    socket.receive({ ...status, qualityPreference: true });
    expect(qualityControls()).toHaveLength(1);
    expect(client.current().controlRejection?.id).toBe(1);

    // An explicit retry is a new user action and is still sent/announced.
    expect(client.setQualityPreference(smooth)).toBe(true);
    expect(qualityControls()).toHaveLength(2);

    peer.connect();
    const statsTick = intervalSpy.mock.calls.find((call) => call[1] === 1_000)?.[0] as (() => void);
    expect(statsTick).toBeTypeOf('function');
    const baseline = qualityControls().length;
    let bytes = 0;
    let frames = 0;
    let buffer = 0;
    const sample = async (i: number, rttS: number, fps: number, bufferPerFrameS: number, bytesPerS: number) => {
      now = i * 1_000;
      bytes += bytesPerS;
      frames += fps;
      buffer += fps * bufferPerFrameS;
      peer.stats = [
        {
          type: 'inbound-rtp', kind: 'video', bytesReceived: bytes, timestamp: now,
          frameWidth: 1920, frameHeight: 1080, framesPerSecond: fps,
          jitterBufferDelay: buffer, jitterBufferEmittedCount: frames,
        },
        { type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: rttS },
      ];
      statsTick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    // A phone on 5G far away: 300 ms every sample, a still screen at 1 fps.
    for (let i = 1; i <= 8; i += 1) await sample(i, 0.3, 1, 0.3, 2_000);
    expect(qualityControls()).toHaveLength(baseline);
    // The same far link with a moving picture: steady, so still no ceiling.
    for (let i = 9; i <= 16; i += 1) await sample(i, 0.3, 30, 0.02, 250_000);
    expect(qualityControls()).toHaveLength(baseline);
    // Round trips climb 250 ms above that path's own floor. The native worker
    // must report an explicit cannot-satisfy result rather than the browser
    // silently lowering this named preset's floor.
    for (let i = 17; i <= 20; i += 1) await sample(i, 0.55, 30, 0.02, 250_000);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(qualityControls()).toHaveLength(baseline);
    expect(qualityControls().at(-1)!.maxBitrateBps).toBe(6_000_000);
    client.stop();
  });

  it('sends this viewer\'s quality floor only to a capable worker and never lowers it for latency', async () => {
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    let socket!: FakeSocket;
    let peer!: FakePeer;
    let now = 0;
    const client = new RemoteDesktopClient('controlled-linux', { onSnapshot: vi.fn() }, {
      fetchTicket: async () => 'ticket-quality',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
      now: () => now,
      isDocumentVisible: () => true,
    });
    const smooth = { maxHeight: 1080, maxFps: 30, maxBitrateBps: 6_000_000, priority: 'framerate' } as const;
    expect(client.setQualityPreference(smooth)).toBe(true);
    expect(client.setQualityPreference({ ...smooth, maxFps: 45 } as never)).toBe(false);

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    const authority = { requestId: start.requestId, sessionId: 'session_quality1', capability: 'q'.repeat(43) };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      expiresAt: 60_000,
      leaseExpiresAt: 15_000,
      daemonGeneration: 1,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: [],
      relayBitrateCapBps: 500_000,
    });
    await vi.waitFor(() => expect(peer).toBeDefined());
    expect(client.current().relayBitrateCapBps).toBe(500_000);
    const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
    control.open();
    const qualityControls = () => control.sent
      .map((raw) => JSON.parse(raw) as Record<string, unknown>)
      .filter((message) => message.kind === REMOTE_DESKTOP_CONTROL_KIND.SET_QUALITY_PREFERENCE);

    // An older worker never advertised support: nothing may reach it.
    const status = {
      type: REMOTE_DESKTOP_MSG.STATUS,
      ...authority,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.RELAYED,
      route: 'relay',
      inputEnabled: false,
    };
    socket.receive(status);
    await vi.waitFor(() => expect(client.current().qualityPreferenceSupported).toBe(false));
    expect(qualityControls()).toHaveLength(0);

    socket.receive({ ...status, qualityPreference: true });
    await vi.waitFor(() => expect(qualityControls()).toHaveLength(1));
    expect(qualityControls()[0]).toMatchObject({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      maxHeight: 1080, maxFps: 30, maxBitrateBps: 6_000_000, priority: 'framerate',
    });
    // Repeated status frames do not resend an unchanged preference.
    socket.receive({ ...status, qualityPreference: true });
    expect(qualityControls()).toHaveLength(1);

    peer.connect();
    const statsTick = intervalSpy.mock.calls.find((call) => call[1] === 1_000)?.[0] as (() => void);
    expect(statsTick).toBeTypeOf('function');
    // 2 Mbps arriving, but every frame waits 400 ms in the jitter buffer.
    const sample = async (i: number, bufferPerFrameS: number) => {
      now = i * 1_000;
      peer.stats = [
        {
          type: 'inbound-rtp', kind: 'video', bytesReceived: i * 250_000, timestamp: now,
          frameWidth: 1920, frameHeight: 1080, framesPerSecond: 30,
          jitterBufferDelay: i * 30 * bufferPerFrameS, jitterBufferEmittedCount: i * 30,
        },
        { type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: 0.02 },
      ];
      statsTick();
      // Stats collection is asynchronous; let each sample land in order.
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    for (let i = 1; i <= 6; i += 1) await sample(i, 0.4);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(qualityControls()).toHaveLength(1);
    expect(qualityControls()[0]).toMatchObject({
      maxHeight: 1080, maxFps: 30, maxBitrateBps: 6_000_000, priority: 'framerate',
    });

    // A hand-tuned custom preference is respected as is: no guard ceiling.
    const custom = { maxHeight: 1440, maxFps: 60, maxBitrateBps: 8_000_000, priority: 'resolution' } as const;
    expect(client.setQualityPreference(custom, { latencyGuard: false })).toBe(true);
    expect(qualityControls().at(-1)).toMatchObject(custom);
    const sentAfterCustom = qualityControls().length;
    for (let i = 7; i <= 12; i += 1) await sample(i, 0.4);
    expect(qualityControls()).toHaveLength(sentAfterCustom);

    // Ultra reaches a worker without `qualityUltra` as what it accepts...
    const ultra = { maxHeight: 2160, maxFps: 30, maxBitrateBps: 30_000_000, priority: 'resolution' } as const;
    expect(client.setQualityPreference(ultra, { latencyGuard: false })).toBe(true);
    expect(qualityControls().at(-1)).toMatchObject({ maxHeight: 0, maxBitrateBps: 0, priority: 'resolution' });
    // ...and as itself, immediately, once the worker says it takes it.
    socket.receive({ ...status, qualityPreference: true, qualityUltra: true });
    await vi.waitFor(() => expect(qualityControls().at(-1)).toMatchObject(ultra));

    // Unlimited FPS is capped at 60 until the worker advertises `qualityFpsUncapped`.
    const unlimited = { maxHeight: 0, maxFps: 0, maxBitrateBps: 0, priority: 'balanced' } as const;
    expect(client.setQualityPreference(unlimited)).toBe(true);
    expect(qualityControls().at(-1)).toMatchObject({ maxHeight: 0, maxFps: 60, maxBitrateBps: 0, priority: 'balanced' });
    socket.receive({ ...status, qualityPreference: true, qualityUltra: true, qualityFpsUncapped: true });
    await vi.waitFor(() => expect(qualityControls().at(-1)).toMatchObject(unlimited));

    // On a direct route, `unlimited` is never capped at 15 Mbps by latencyGuard,
    // while relayed routes keep protection and clear any relay guard cap on upgrade to direct.
    socket.receive({
      ...status,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      qualityPreference: true,
      qualityUltra: true,
      qualityFpsUncapped: true,
    });
    const sentBeforeDirectLatency = qualityControls().length;
    for (let i = 13; i <= 18; i += 1) await sample(i, 0.4);
    expect(qualityControls()).toHaveLength(sentBeforeDirectLatency);

    // High-bitrate direct unlimited with sustained jitter buffer backup steps down
    // from the 80 Mbps ceiling (never starving below 15 Mbps), persists across
    // repeated direct status frames, also catches freezes/drops/slow decode, and
    // recovers cleanly back to 0 (unlimited) after sustained healthy samples.
    let bytes = 18 * 250_000;
    let emitted = 18 * 30;
    let jitterDelay = 18 * 30 * 0.4;
    let freezes = 0;
    let dropped = 0;
    let decoded = 500;
    let decodeTime = 1.0;
    const directSample = async (opts: {
      tick: number;
      mbps: number;
      fps: number;
      bufferMs: number;
      addFreezes?: number;
      addDropped?: number;
      decodeMsPerFrame?: number;
    }) => {
      now = opts.tick * 1_000;
      bytes += Math.round((opts.mbps * 1_000_000) / 8);
      const frames = Math.max(0, Math.round(opts.fps));
      emitted += frames;
      jitterDelay += frames * (opts.bufferMs / 1_000);
      freezes += opts.addFreezes ?? 0;
      dropped += opts.addDropped ?? 0;
      const decodedStep = Math.max(frames, 3);
      decoded += decodedStep;
      decodeTime += (decodedStep * (opts.decodeMsPerFrame ?? 2)) / 1_000;
      peer.stats = [
        {
          type: 'inbound-rtp',
          kind: 'video',
          bytesReceived: bytes,
          timestamp: now,
          frameWidth: 1920,
          frameHeight: 1080,
          framesPerSecond: opts.fps,
          jitterBufferDelay: jitterDelay,
          jitterBufferEmittedCount: emitted,
          freezeCount: freezes,
          framesDropped: dropped,
          framesDecoded: decoded,
          totalDecodeTime: decodeTime,
        },
        { type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: 0.002 },
      ];
      statsTick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    };

    // Prime deltas cleanly on sample 19, then sustain high-bitrate jitter backup (75 Mbps, 350 ms).
    await directSample({ tick: 19, mbps: 75, fps: 120, bufferMs: 20 });
    for (let t = 20; t <= 22; t += 1) {
      await directSample({ tick: t, mbps: 75, fps: 120, bufferMs: 350 });
    }
    expect(qualityControls().at(-1)).toMatchObject({
      maxHeight: 0, maxFps: 0, maxBitrateBps: 45_000_000, priority: 'balanced',
    });

    // Repeated direct status messages on the same route must NOT wipe the guard.
    const countAfterFirstClamp = qualityControls().length;
    socket.receive({
      ...status,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      qualityPreference: true,
      qualityUltra: true,
      qualityFpsUncapped: true,
    });
    expect(qualityControls()).toHaveLength(countAfterFirstClamp);

    // Freeze stall even when FPS drops to 0 drives cap down cleanly (45M -> 27M -> 15M floor).
    for (let t = 23; t <= 25; t += 1) {
      await directSample({ tick: t, mbps: 40, fps: 0, bufferMs: 50, addFreezes: 1 });
    }
    expect(qualityControls().at(-1)).toMatchObject({ maxBitrateBps: 24_000_000 });
    for (let t = 26; t <= 28; t += 1) {
      await directSample({ tick: t, mbps: 25, fps: 120, bufferMs: 50, decodeMsPerFrame: 18 });
    }
    expect(qualityControls().at(-1)).toMatchObject({ maxBitrateBps: 15_000_000 });

    // Recovery: 15 healthy samples step up (15M -> 22.5M -> 33.75M -> 50.625M -> 75.9375M -> 0).
    let tick = 29;
    for (const expectedCap of [22_500_000, 33_750_000, 50_625_000, 75_937_500, 0]) {
      for (let step = 0; step < 15; step += 1) {
        await directSample({ tick: tick++, mbps: 12, fps: 120, bufferMs: 20, decodeMsPerFrame: 2 });
      }
      expect(qualityControls().at(-1)).toMatchObject({ maxBitrateBps: expectedCap });
    }

    // Independent dropped-frames causal test starting from UNTHROTTLED null (75 Mbps):
    // samples 1 & 2 stay null; 3rd sample triggers step-down to 45 Mbps.
    const countBeforeDropped = qualityControls().length;
    await directSample({ tick: tick++, mbps: 75, fps: 120, bufferMs: 20, addDropped: 20 });
    await directSample({ tick: tick++, mbps: 75, fps: 120, bufferMs: 20, addDropped: 20 });
    expect(qualityControls()).toHaveLength(countBeforeDropped);
    await directSample({ tick: tick++, mbps: 75, fps: 120, bufferMs: 20, addDropped: 20 });
    expect(qualityControls().at(-1)).toMatchObject({ maxBitrateBps: 45_000_000 });

    // Reset back to unthrottled direct via relay->direct route bounce and test static low FPS.
    socket.receive({ ...status, state: REMOTE_DESKTOP_STATE.RELAYED, route: 'relay', qualityPreference: true, qualityUltra: true, qualityFpsUncapped: true });
    socket.receive({ ...status, state: REMOTE_DESKTOP_STATE.DIRECT, route: 'direct', qualityPreference: true, qualityUltra: true, qualityFpsUncapped: true });
    const countBeforeStatic = qualityControls().length;
    for (let s = 0; s < 5; s += 1) {
      await directSample({ tick: tick++, mbps: 20, fps: 2, bufferMs: 300, decodeMsPerFrame: 25 });
    }
    expect(qualityControls()).toHaveLength(countBeforeStatic);

    // High-FPS decode budget (actual frame interval 1000/fps, NOT clamped at 12 ms):
    // At 120 fps (8.33 ms budget), 4 ms/frame stays unthrottled; 10 ms/frame (< 12 ms!) steps down on 3rd sample.
    for (let s = 0; s < 5; s += 1) {
      await directSample({ tick: tick++, mbps: 60, fps: 120, bufferMs: 20, decodeMsPerFrame: 4 });
    }
    expect(qualityControls()).toHaveLength(countBeforeStatic);
    await directSample({ tick: tick++, mbps: 60, fps: 120, bufferMs: 20, decodeMsPerFrame: 10 });
    await directSample({ tick: tick++, mbps: 60, fps: 120, bufferMs: 20, decodeMsPerFrame: 10 });
    expect(qualityControls()).toHaveLength(countBeforeStatic);
    await directSample({ tick: tick++, mbps: 60, fps: 120, bufferMs: 20, decodeMsPerFrame: 10 });
    expect(qualityControls().at(-1)).toMatchObject({ maxBitrateBps: 36_000_000 });

    // At 240 fps (4.17 ms budget), 2 ms/frame stays unthrottled; 10 ms/frame (< 12 ms!) steps down on 3rd sample.
    socket.receive({ ...status, state: REMOTE_DESKTOP_STATE.RELAYED, route: 'relay', qualityPreference: true, qualityUltra: true, qualityFpsUncapped: true });
    socket.receive({ ...status, state: REMOTE_DESKTOP_STATE.DIRECT, route: 'direct', qualityPreference: true, qualityUltra: true, qualityFpsUncapped: true });
    const countBefore240 = qualityControls().length;
    for (let s = 0; s < 5; s += 1) {
      await directSample({ tick: tick++, mbps: 75, fps: 240, bufferMs: 20, decodeMsPerFrame: 2 });
    }
    expect(qualityControls()).toHaveLength(countBefore240);
    await directSample({ tick: tick++, mbps: 75, fps: 240, bufferMs: 20, decodeMsPerFrame: 10 });
    await directSample({ tick: tick++, mbps: 75, fps: 240, bufferMs: 20, decodeMsPerFrame: 10 });
    expect(qualityControls()).toHaveLength(countBefore240);
    await directSample({ tick: tick++, mbps: 75, fps: 240, bufferMs: 20, decodeMsPerFrame: 10 });
    expect(qualityControls().at(-1)).toMatchObject({ maxBitrateBps: 45_000_000 });

    // Cross-route isolation counterfactual:
    // Healthy 1 ms direct (cap = null) accumulates 2 bad samples, then downgrades to a
    // fixed 300 ms RTT relay (6 Mbps, 30 fps, 20 ms buffer) for 15 samples: baseline/streak
    // MUST reset on route transition so healthy 300 ms relay is never drained.
    socket.receive({ ...status, state: REMOTE_DESKTOP_STATE.RELAYED, route: 'relay', qualityPreference: true, qualityUltra: true, qualityFpsUncapped: true });
    socket.receive({ ...status, state: REMOTE_DESKTOP_STATE.DIRECT, route: 'direct', qualityPreference: true, qualityUltra: true, qualityFpsUncapped: true });
    const sampleWithRtt = async (opts: { rttS: number; mbps: number; fps: number; bufferMs: number; addFreezes?: number }) => {
      now = tick++ * 1_000;
      bytes += Math.round((opts.mbps * 1_000_000) / 8);
      const frames = Math.max(0, Math.round(opts.fps));
      emitted += frames;
      jitterDelay += frames * (opts.bufferMs / 1_000);
      freezes += opts.addFreezes ?? 0;
      decoded += Math.max(frames, 3);
      decodeTime += (Math.max(frames, 3) * 2) / 1_000;
      peer.stats = [
        {
          type: 'inbound-rtp', kind: 'video', bytesReceived: bytes, timestamp: now,
          frameWidth: 1920, frameHeight: 1080, framesPerSecond: opts.fps,
          jitterBufferDelay: jitterDelay, jitterBufferEmittedCount: emitted,
          freezeCount: freezes, framesDropped: dropped, framesDecoded: decoded, totalDecodeTime: decodeTime,
        },
        { type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: opts.rttS },
      ];
      statsTick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    await sampleWithRtt({ rttS: 0.001, mbps: 40, fps: 120, bufferMs: 20 });
    await sampleWithRtt({ rttS: 0.001, mbps: 40, fps: 120, bufferMs: 20, addFreezes: 1 });
    await sampleWithRtt({ rttS: 0.001, mbps: 40, fps: 120, bufferMs: 20, addFreezes: 1 });
    socket.receive({
      ...status,
      state: REMOTE_DESKTOP_STATE.RELAYED,
      route: 'relay',
      qualityPreference: true,
      qualityUltra: true,
      qualityFpsUncapped: true,
    });
    const countOnRelayEntry = qualityControls().length;
    for (let r = 0; r < 15; r += 1) {
      await sampleWithRtt({ rttS: 0.300, mbps: 6, fps: 30, bufferMs: 20 });
    }
    expect(qualityControls()).toHaveLength(countOnRelayEntry);

    // Relayed routes keep 15 Mbps ceiling -> 350 kbps floor and clear on upgrade to direct.
    for (let n = 0; n < 3; n += 1) {
      await sampleWithRtt({ rttS: 0.300, mbps: 6, fps: 30, bufferMs: 350 });
    }
    expect(qualityControls().at(-1)).toMatchObject({ maxBitrateBps: 3_600_000 });
    socket.receive({
      ...status,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      qualityPreference: true,
      qualityUltra: true,
      qualityFpsUncapped: true,
    });
    expect(qualityControls().at(-1)).toMatchObject({ maxBitrateBps: 0 });
    client.stop();
  });

  it('measures resolution, FPS, bitrate and round trip in the browser when the worker reports no quality', async () => {
    // macOS and Linux workers send no QUALITY frames; the footer must still show
    // speed, frame rate and latency, measured from the browser's own stats.
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    let socket!: FakeSocket;
    let peer!: FakePeer;
    let now = 0;
    const client = new RemoteDesktopClient('controlled-mac', { onSnapshot: vi.fn() }, {
      fetchTicket: async () => 'ticket-browser-quality',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
      now: () => now,
      isDocumentVisible: () => true,
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      requestId: start.requestId,
      sessionId: 'session_browserq1',
      capability: 'b'.repeat(43),
      expiresAt: 60_000,
      leaseExpiresAt: 15_000,
      daemonGeneration: 1,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: [],
    });
    await vi.waitFor(() => expect(peer).toBeDefined());
    // Before the first frame has a size there is nothing to show.
    peer.stats = [{ type: 'inbound-rtp', kind: 'video', bytesReceived: 0, timestamp: 0 }];
    peer.connect();
    const statsTick = intervalSpy.mock.calls.find((call) => call[1] === 1_000)?.[0] as (() => void);
    expect(statsTick).toBeTypeOf('function');
    await vi.waitFor(() => expect(client.current().durationMs).toBeDefined());
    expect(client.current().quality).toBeUndefined();

    now = 1_000;
    peer.stats = [
      {
        type: 'inbound-rtp', kind: 'video', bytesReceived: 500_000, timestamp: 1_000,
        frameWidth: 2560, frameHeight: 1440, framesPerSecond: 24, framesDropped: 2,
      },
      { type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: 0.045 },
    ];
    statsTick();
    now = 2_000;
    peer.stats = [
      {
        type: 'inbound-rtp', kind: 'video', bytesReceived: 900_000, timestamp: 2_000,
        frameWidth: 2560, frameHeight: 1440, framesPerSecond: 24, framesDropped: 2,
      },
      { type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: 0.045 },
    ];
    statsTick();
    await vi.waitFor(() => expect(client.current().quality?.bitrateBps).toBeGreaterThan(0));
    expect(client.current().quality).toMatchObject({
      width: 2560, height: 1440, fps: 24, droppedFrames: 2, rttMs: 45,
    });
    expect(client.current().quality?.encoderClass).toBeUndefined();
    expect(client.current().quality?.preset).toBeUndefined();
    client.stop();
  });

  it('ICE-restarts a foreground media stall but pauses the watchdog while hidden', async () => {
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    let socket!: FakeSocket;
    let peer!: FakePeer;
    let now = 0;
    let visible = true;
    const client = new RemoteDesktopClient('controlled-win', { onSnapshot: vi.fn() }, {
      fetchTicket: async () => 'ticket-media-watchdog',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
      now: () => now,
      isDocumentVisible: () => visible,
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      requestId: start.requestId,
      sessionId: 'session_watchdog1',
      capability: 'w'.repeat(43),
      expiresAt: 60_000,
      leaseExpiresAt: 15_000,
      daemonGeneration: 1,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: [],
    });
    await vi.waitFor(() => expect(peer).toBeDefined());
    const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.QUALITY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: 'session_watchdog1',
      sequence: 1,
      preset: '720p30',
      encoderClass: 'hardware',
      width: 1280,
      height: 720,
      fps: 30,
      bitrateBps: 3_000_000,
      droppedFrames: 0,
      rttMs: 1,
    });
    peer.stats = [{
      type: 'inbound-rtp', kind: 'video', bytesReceived: 1_000, timestamp: 1_000,
    }];
    peer.connect();
    const statsTick = intervalSpy.mock.calls.find((call) => call[1] === 1_000)?.[0] as (() => void);
    expect(statsTick).toBeTypeOf('function');
    await vi.waitFor(() => expect(client.current().quality?.bitrateBps).toBe(3_000_000));

    visible = false;
    now = 30_000;
    statsTick();
    await vi.waitFor(() => expect(client.current().state).not.toBe(REMOTE_DESKTOP_STATE.FAILED));

    visible = true;
    now = 31_000;
    statsTick();
    await vi.waitFor(() => expect(client.current().state).not.toBe(REMOTE_DESKTOP_STATE.FAILED));
    now += REMOTE_DESKTOP_LIMITS.MEDIA_PROGRESS_TIMEOUT_MS;
    statsTick();
    await vi.waitFor(() => expect(client.current()).toMatchObject({
      state: REMOTE_DESKTOP_STATE.RECONNECTING,
      inputEnabled: false,
    }));
    expect(peer.offerOptions.at(-1)).toEqual({ iceRestart: true });
    expect(socket.sent.map((raw) => JSON.parse(raw))).toContainEqual(expect.objectContaining({
      type: REMOTE_DESKTOP_MSG.OFFER,
      sessionId: 'session_watchdog1',
    }));
    intervalSpy.mockRestore();
  });

  it('reads Server deadlines on the Server clock when the browser clock is minutes ahead', async () => {
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    let socket!: FakeSocket;
    let peer!: FakePeer;
    // The browser clock runs ten minutes ahead of the Server.
    const skew = 10 * 60_000;
    let now = skew + 1_000;
    const client = new RemoteDesktopClient('controlled-mac', { onSnapshot: vi.fn() }, {
      fetchTicket: async () => 'ticket-clock-skew',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
      now: () => now,
      isDocumentVisible: () => true,
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      requestId: start.requestId,
      sessionId: 'session_clockskew',
      capability: 'k'.repeat(43),
      serverTime: 1_000,
      expiresAt: 61_000,
      leaseExpiresAt: 16_000,
      daemonGeneration: 1,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: [],
    });
    await vi.waitFor(() => expect(peer).toBeDefined());
    const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.QUALITY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: 'session_clockskew',
      sequence: 1,
      preset: '720p30',
      encoderClass: 'hardware',
      width: 1280,
      height: 720,
      fps: 30,
      bitrateBps: 3_000_000,
      droppedFrames: 0,
      rttMs: 1,
    });
    peer.stats = [{
      type: 'inbound-rtp', kind: 'video', bytesReceived: 1_000, timestamp: 1_000,
    }];
    peer.connect();
    const statsTick = intervalSpy.mock.calls.find((call) => call[1] === 1_000)?.[0] as (() => void);
    expect(statsTick).toBeTypeOf('function');
    await vi.waitFor(() => expect(client.current().quality?.bitrateBps).toBe(3_000_000));

    // Read raw, the 61 s deadline would already be ten minutes gone and the
    // stall below would fail the session instead of restarting ICE.
    now += REMOTE_DESKTOP_LIMITS.MEDIA_PROGRESS_TIMEOUT_MS;
    statsTick();
    await vi.waitFor(() => expect(client.current().state).toBe(REMOTE_DESKTOP_STATE.RECONNECTING));
    expect(peer.offerOptions.at(-1)).toEqual({ iceRestart: true });
    intervalSpy.mockRestore();
  });

  it('waits out a slow first frame then recovers an established stream in place', async () => {
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    let socket!: FakeSocket;
    let peer!: FakePeer;
    let now = 0;
    const client = new RemoteDesktopClient('controlled-win', { onSnapshot: vi.fn() }, {
      fetchTicket: async () => 'ticket-first-media',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
      now: () => now,
      isDocumentVisible: () => true,
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      requestId: start.requestId,
      sessionId: 'session_firstmed',
      capability: 'f'.repeat(43),
      expiresAt: 60_000,
      leaseExpiresAt: 15_000,
      daemonGeneration: 1,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: ['stun:stun.example.test:3478'],
    });
    await vi.waitFor(() => expect(peer).toBeDefined());
    const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.QUALITY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: 'session_firstmed',
      sequence: 1,
      preset: '720p30',
      encoderClass: 'hardware',
      width: 1280,
      height: 720,
      fps: 30,
      bitrateBps: 3_000_000,
      droppedFrames: 0,
      rttMs: 1,
    });
    // An inbound-rtp report exists as soon as the transceiver does, pinned at
    // zero bytes: this is a relayed path still setting up, not a dead peer.
    peer.stats = [{
      type: 'inbound-rtp', kind: 'video', bytesReceived: 0, timestamp: 1_000,
    }];
    peer.connect();
    const statsTick = intervalSpy.mock.calls.find((call) => call[1] === 1_000)?.[0] as (() => void);
    expect(statsTick).toBeTypeOf('function');

    // Well past the stall window, which used to kill exactly this connection.
    for (const at of [1_000, 5_000, REMOTE_DESKTOP_LIMITS.MEDIA_PROGRESS_TIMEOUT_MS + 4_000]) {
      now = at;
      statsTick();
      await Promise.resolve();
      expect(client.current().state).not.toBe(REMOTE_DESKTOP_STATE.FAILED);
    }

    // Media arrives late and the session simply continues.
    peer.stats = [{
      type: 'inbound-rtp', kind: 'video', bytesReceived: 12_000, timestamp: 20_000,
    }];
    now = REMOTE_DESKTOP_LIMITS.MEDIA_PROGRESS_TIMEOUT_MS + 6_000;
    statsTick();
    await vi.waitFor(() => expect(client.current().quality?.bitrateBps).toBeGreaterThan(0));
    expect(client.current().state).not.toBe(REMOTE_DESKTOP_STATE.FAILED);

    // Once started, a stall is a weak-network recovery signal rather than a
    // reason to discard the peer and make the user start the whole flow over.
    now += REMOTE_DESKTOP_LIMITS.MEDIA_PROGRESS_TIMEOUT_MS + 1_000;
    statsTick();
    await vi.waitFor(() => expect(client.current()).toMatchObject({
      state: REMOTE_DESKTOP_STATE.RECONNECTING,
      inputEnabled: false,
    }));
    expect(peer.offerOptions.at(-1)).toEqual({ iceRestart: true });
    expect(client.current().terminalReason).toBeUndefined();
    intervalSpy.mockRestore();
  });

  it('gives up on a peer that never delivers a first frame at all', async () => {
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    let socket!: FakeSocket;
    let peer!: FakePeer;
    let now = 0;
    const client = new RemoteDesktopClient('controlled-win', { onSnapshot: vi.fn() }, {
      fetchTicket: async () => 'ticket-no-media',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
      now: () => now,
      isDocumentVisible: () => true,
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      requestId: start.requestId,
      sessionId: 'session_nomedia1',
      capability: 'n'.repeat(43),
      expiresAt: 600_000,
      leaseExpiresAt: 150_000,
      daemonGeneration: 1,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: ['stun:stun.example.test:3478'],
    });
    await vi.waitFor(() => expect(peer).toBeDefined());
    peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!.receive({
      type: REMOTE_DESKTOP_DATA_MSG.QUALITY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: 'session_nomedia1',
      sequence: 1,
      preset: '720p30',
      encoderClass: 'hardware',
      width: 1280,
      height: 720,
      fps: 30,
      bitrateBps: 3_000_000,
      droppedFrames: 0,
      rttMs: 1,
    });
    peer.stats = [{
      type: 'inbound-rtp', kind: 'video', bytesReceived: 0, timestamp: 1_000,
    }];
    peer.connect();
    const statsTick = intervalSpy.mock.calls.find((call) => call[1] === 1_000)?.[0] as (() => void);
    now = 1_000;
    statsTick();
    await Promise.resolve();
    now = 1_000 + REMOTE_DESKTOP_LIMITS.FIRST_MEDIA_TIMEOUT_MS;
    statsTick();
    await vi.waitFor(() => expect(client.current()).toMatchObject({
      state: REMOTE_DESKTOP_STATE.FAILED,
      terminalReason: REMOTE_DESKTOP_TERMINAL_REASON.PEER_FAILED,
    }));
    intervalSpy.mockRestore();
  });

  it('re-arms the frame acknowledgement when the node says it is waiting for one', async () => {
    // Input goes off across a desktop switch and only returns once a frame of
    // the new layout is acknowledged. If this client has nothing queued to
    // acknowledge with, it would stay off for the rest of the session — which
    // is a whole toolbar greyed out with no way back.
    let socket!: FakeSocket;
    let peer!: FakePeer;
    const client = new RemoteDesktopClient('controlled-win', { onSnapshot: vi.fn() }, {
      fetchTicket: async () => 'ticket-rearm',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    const authority = {
      requestId: start.requestId,
      sessionId: 'session_rearm123',
      capability: 'r'.repeat(43),
    };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 7,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: ['stun:stun.example.test:3478'],
    });
    await vi.waitFor(() => expect(peer).toBeDefined());
    const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
    control.open();
    peer.channels.get(REMOTE_DESKTOP_CHANNEL.KEYBOARD)!.open();
    peer.channels.get(REMOTE_DESKTOP_CHANNEL.POINTER)!.open();
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: authority.sessionId,
      sequence: 1,
      layoutRevision: 1,
      displays: [{
        id: 'display_rearm001',
        label: 'DISPLAY1',
        primary: true,
        available: true,
        width: 1920,
        height: 1080,
        dpiScale: 1,
        rotation: 0,
      }],
      selectedDisplayId: 'display_rearm001',
    });
    // Consume the queued acknowledgement, as a rendered frame does.
    expect(client.acknowledgePresentedFrame(1920, 1080)).toBe(true);
    const sentBefore = control.sent.length;

    socket.receive({
      type: REMOTE_DESKTOP_MSG.STATUS,
      ...authority,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      selectedDisplayId: 'display_rearm001',
      layoutRevision: 1,
      inputEnabled: false,
      inputBlocked: REMOTE_DESKTOP_INPUT_BLOCKED.AWAITING_FRAME,
    });
    await vi.waitFor(() => expect(client.current().inputBlocked)
      .toBe(REMOTE_DESKTOP_INPUT_BLOCKED.AWAITING_FRAME));
    // Re-armed: the next rendered frame can answer the node again.
    expect(client.acknowledgePresentedFrame(1920, 1080)).toBe(true);
    expect(control.sent.length).toBeGreaterThan(sentBefore);
    expect(JSON.parse(control.sent.at(-1)!)).toMatchObject({
      kind: REMOTE_DESKTOP_CONTROL_KIND.FRAME_PRESENTED,
      displayId: 'display_rearm001',
    });
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('keeps the remote cursor following when frame callbacks never fire', async () => {
    // The remote cursor only ever moved when a click carried a position with
    // it. Moves are coalesced behind a frame callback and sent on a channel
    // that may drop them, so neither can be the only path: a window whose
    // frame callbacks are throttled away must still send, and the reliable
    // mirror is what makes following visible at all on a lossy link.
    let socket!: FakeSocket;
    let peer!: FakePeer;
    let now = 0;
    const client = new RemoteDesktopClient('controlled-win', { onSnapshot: vi.fn() }, {
      fetchTicket: async () => 'ticket-follow',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
      now: () => now,
      // A frame callback that is scheduled and never runs.
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: vi.fn(),
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    const authority = {
      requestId: start.requestId,
      sessionId: 'session_follow01',
      capability: 'f'.repeat(43),
    };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      expiresAt: 600_000,
      leaseExpiresAt: 150_000,
      daemonGeneration: 7,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: ['stun:stun.example.test:3478'],
    });
    await vi.waitFor(() => expect(peer).toBeDefined());
    const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
    const pointer = peer.channels.get(REMOTE_DESKTOP_CHANNEL.POINTER)!;
    control.open();
    peer.channels.get(REMOTE_DESKTOP_CHANNEL.KEYBOARD)!.open();
    pointer.open();
    // Channels open means the peer is connected, which is also what starts the
    // once-a-second diagnostics the footer counter is published on.
    peer.connect();
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: authority.sessionId,
      sequence: 1,
      layoutRevision: 1,
      displays: [{
        id: 'display_follow001',
        label: 'DISPLAY1',
        primary: true,
        available: true,
        width: 1920,
        height: 1080,
        dpiScale: 1,
        rotation: 0,
      }],
      selectedDisplayId: 'display_follow001',
    });
    client.acknowledgePresentedFrame(1920, 1080);
    socket.receive({
      type: REMOTE_DESKTOP_MSG.STATUS,
      ...authority,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      selectedDisplayId: 'display_follow001',
      layoutRevision: 1,
      inputEnabled: true,
    });
    await vi.waitFor(() => expect(client.current().inputEnabled).toBe(true));

    const movesOn = (channel: FakeDataChannel) => channel.sent
      .map((raw) => JSON.parse(raw) as { kind?: string })
      .filter((message) => message.kind === REMOTE_DESKTOP_POINTER_KIND.MOVE).length;

    // A hover: many moves, no click, and no frame callback ever running.
    for (let step = 0; step < 10; step += 1) {
      now += 50;
      client.pointerMove(0.1 + step * 0.05, 0.5);
    }
    // Every one of them would have been swallowed while waiting for a frame.
    expect(movesOn(pointer) + movesOn(control)).toBeGreaterThan(5);
    // The reliable channel carries them, so following survives a link that
    // drops the fast path entirely.
    expect(movesOn(control)).toBeGreaterThan(5);

    // The footer counter is the only way an operator can tell "nothing is
    // being sent" from "sent and dropped", so it has to be published even
    // before there are inbound video stats to report alongside, and it has to
    // separate the two channels rather than adding them into one number.
    await vi.waitFor(() => {
      expect(client.current().pointerMovesMirrored ?? 0).toBeGreaterThan(5);
    }, { timeout: 3_000 });
    expect(client.current().pointerMovesSent).toBe(movesOn(pointer));
    expect(client.current().pointerMovesMirrored).toBe(movesOn(control));
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('denies unknown keys and secure-attention input before the DataChannel', () => {
    expect(isRemoteDesktopKeyAllowed('KeyA', { control: false, alt: false })).toBe(true);
    // Command needs to reach a macOS target as itself (remote-desktop-keyboard's
    // command bridge decides WHEN to forward it; this is just the wire allowlist,
    // which must not block it on every target the way it used to).
    expect(isRemoteDesktopKeyAllowed('MetaLeft', { control: false, alt: false })).toBe(true);
    expect(isRemoteDesktopKeyAllowed('MetaRight', { control: false, alt: false })).toBe(true);
    expect(isRemoteDesktopKeyAllowed('Delete', { control: true, alt: true })).toBe(false);
    expect(isRemoteDesktopKeyAllowed('FutureKey', { control: false, alt: false })).toBe(false);
  });

  it('fails closed when asynchronous WebRTC signaling rejects', async () => {
    let socket!: FakeSocket;
    let peer!: FakePeer;
    const client = new RemoteDesktopClient('controlled-win', {
      onSnapshot: vi.fn(),
    }, {
      fetchTicket: async () => 'ticket-1',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    const authority = {
      requestId: start.requestId,
      sessionId: 'session_abcdefgh',
      capability: 'b'.repeat(43),
    };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 8,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: [],
    });
    await vi.waitFor(() => expect(socket.sent.map((raw) => JSON.parse(raw).type))
      .toContain(REMOTE_DESKTOP_MSG.OFFER));

    peer.failRemoteDescription = true;
    socket.receive({
      type: REMOTE_DESKTOP_MSG.ANSWER,
      ...authority,
      sdp: 'v=0\r\n',
    });
    await vi.waitFor(() => expect(client.current()).toMatchObject({
      state: REMOTE_DESKTOP_STATE.FAILED,
      terminalReason: REMOTE_DESKTOP_TERMINAL_REASON.PROTOCOL_ERROR,
    }));
  });

  it('drops a duplicate queued shared-viewer ICE candidate without protocol_error', async () => {
    let socket!: FakeSocket;
    let peer!: FakePeer;
    const client = new RemoteDesktopClient('controlled-win', { onSnapshot: vi.fn() }, {
      fetchTicket: async () => 'ticket-stale-queued-ice',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    const authority = {
      requestId: start.requestId,
      sessionId: 'session_staleq01',
      capability: 'd'.repeat(43),
    };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 8,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 0,
      iceServers: [],
    });
    await vi.waitFor(() => expect(peer).toBeDefined());
    await vi.waitFor(() => expect(socket.sent.map((raw) => JSON.parse(raw).type))
      .toContain(REMOTE_DESKTOP_MSG.OFFER));

    // The first candidate is applied for this generation.
    socket.receive({
      type: REMOTE_DESKTOP_MSG.ICE,
      ...authority,
      candidate: 'candidate:stale-queued',
      mid: '0',
    });
    socket.receive({ type: REMOTE_DESKTOP_MSG.ANSWER, ...authority, sdp: 'v=0\r\n' });
    await vi.waitFor(() => expect(peer.candidates).toHaveLength(1));

    // A duplicate queued by the relay is known and is ignored, not treated as
    // evidence of a protocol violation.
    peer.connectionState = 'failed';
    peer.dispatchEvent(new Event('connectionstatechange'));
    await vi.waitFor(() => expect(peer.offerOptions).toHaveLength(2));
    socket.receive({ type: REMOTE_DESKTOP_MSG.ICE, ...authority, candidate: 'candidate:stale-queued', mid: '0' });

    expect(client.current().terminalReason).toBeUndefined();
    expect(client.current().state).not.toBe(REMOTE_DESKTOP_STATE.FAILED);
  });

  it('recovers a late shared-viewer ICE candidate without terminal protocol_error', async () => {
    let socket!: FakeSocket;
    let peer!: FakePeer;
    const client = new RemoteDesktopClient('controlled-win', { onSnapshot: vi.fn() }, {
      fetchTicket: async () => 'ticket-stale-late-ice',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    const authority = {
      requestId: start.requestId,
      sessionId: 'session_stalel01',
      capability: 'd'.repeat(43),
    };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 8,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 0,
      iceServers: [],
    });
    await vi.waitFor(() => expect(peer).toBeDefined());
    await vi.waitFor(() => expect(socket.sent.map((raw) => JSON.parse(raw).type))
      .toContain(REMOTE_DESKTOP_MSG.OFFER));
    socket.receive({ type: REMOTE_DESKTOP_MSG.ANSWER, ...authority, sdp: 'v=0\r\n' });
    await vi.waitFor(() => expect(peer.remoteDescription?.sdp).toBe('v=0\r\n'));

    // Apply the candidate once, then restart to retire this generation.
    socket.receive({
      type: REMOTE_DESKTOP_MSG.ICE,
      ...authority,
      candidate: 'candidate:stale-late',
      mid: '0',
    });
    await vi.waitFor(() => expect(peer.candidates).toHaveLength(1));
    peer.connectionState = 'failed';
    peer.dispatchEvent(new Event('connectionstatechange'));
    await vi.waitFor(() => expect(peer.offerOptions).toHaveLength(2));
    await vi.waitFor(() => expect(socket.sent.filter((raw) => JSON.parse(raw).type === REMOTE_DESKTOP_MSG.OFFER))
      .toHaveLength(2));
    socket.receive({ type: REMOTE_DESKTOP_MSG.ANSWER, ...authority, sdp: 'v=0\r\nrestart' });
    await vi.waitFor(() => expect(peer.remoteDescription?.sdp).toContain('restart'));
    peer.connect();

    // The same candidate from the superseded shared-viewer generation is
    // recognized and triggers the bounded recovery path, not protocol_error.
    socket.receive({
      type: REMOTE_DESKTOP_MSG.ICE,
      ...authority,
      candidate: 'candidate:stale-late',
      mid: '0',
    });
    await vi.waitFor(() => expect(peer.offerOptions).toHaveLength(3));
    expect(client.current().terminalReason).toBeUndefined();
    expect(client.current().state).not.toBe(REMOTE_DESKTOP_STATE.FAILED);
  });

  it('keeps unknown ICE application failures terminal', async () => {
    let socket!: FakeSocket;
    let peer!: FakePeer;
    const client = new RemoteDesktopClient('controlled-win', { onSnapshot: vi.fn() }, {
      fetchTicket: async () => 'ticket-invalid-ice',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
    });
    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    const authority = {
      requestId: start.requestId,
      sessionId: 'session_invalid01',
      capability: 'd'.repeat(43),
    };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 8,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 0,
      iceServers: [],
    });
    await vi.waitFor(() => expect(peer).toBeDefined());
    await vi.waitFor(() => expect(socket.sent.map((raw) => JSON.parse(raw).type))
      .toContain(REMOTE_DESKTOP_MSG.OFFER));
    socket.receive({ type: REMOTE_DESKTOP_MSG.ANSWER, ...authority, sdp: 'v=0\r\n' });
    await vi.waitFor(() => expect(peer.remoteDescription?.sdp).toBe('v=0\r\n'));
    peer.failNextIceCandidate = true;
    socket.receive({
      type: REMOTE_DESKTOP_MSG.ICE,
      ...authority,
      candidate: 'candidate:unknown-invalid',
      mid: '0',
    });
    await vi.waitFor(() => expect(client.current()).toMatchObject({
      state: REMOTE_DESKTOP_STATE.FAILED,
      terminalReason: REMOTE_DESKTOP_TERMINAL_REASON.PROTOCOL_ERROR,
    }));
  });

  // tsk_4d0: 527ca1bda gave weak networks in-place ICE recovery, but its
  // per-incident budgets are session-lifetime counters. A connection that
  // recovers successfully never gets its budget back, so a long, healthy
  // session is eventually torn down by its own recovery guard.
  it('restores the ICE recovery budget after each successful in-place recovery', async () => {
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    let socket!: FakeSocket;
    let peer!: FakePeer;
    let now = 0;
    const client = new RemoteDesktopClient('controlled-win', { onSnapshot: vi.fn() }, {
      fetchTicket: async () => 'ticket-budget',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
      now: () => now,
      isDocumentVisible: () => true,
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    const authority = {
      requestId: start.requestId,
      sessionId: 'session_budget01',
      capability: 'b'.repeat(43),
    };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      expiresAt: 3_600_000,
      leaseExpiresAt: 3_600_000,
      daemonGeneration: 1,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: ['stun:stun.example.test:3478'],
    });
    await vi.waitFor(() => expect(peer).toBeDefined());

    const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.QUALITY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: 'session_budget01',
      sequence: 1,
      preset: '720p30',
      encoderClass: 'hardware',
      width: 1280,
      height: 720,
      fps: 30,
      bitrateBps: 3_000_000,
      droppedFrames: 0,
      rttMs: 1,
    });
    let bytes = 10_000;
    peer.stats = [{ type: 'inbound-rtp', kind: 'video', bytesReceived: bytes, timestamp: 1_000 }];
    peer.connect();
    const statsTick = intervalSpy.mock.calls.find((call) => call[1] === 1_000)?.[0] as (() => void);
    expect(statsTick).toBeTypeOf('function');
    now = 1_000;
    statsTick();
    await Promise.resolve();

    // Every one of these stalls is a *recovered* incident: the restart is
    // answered and media resumes. One more than the budget proves the budget
    // is per-incident rather than per-session.
    for (let attempt = 1; attempt <= REMOTE_DESKTOP_LIMITS.MAX_ICE_RESTARTS + 1; attempt++) {
      now += REMOTE_DESKTOP_LIMITS.MEDIA_PROGRESS_TIMEOUT_MS + 1_000;
      statsTick();
      await vi.waitFor(() => expect(peer.offerOptions).toHaveLength(attempt + 1));
      expect(peer.offerOptions.at(-1)).toEqual({ iceRestart: true });
      expect(client.current().terminalReason).toBeUndefined();
      expect(client.current().state).not.toBe(REMOTE_DESKTOP_STATE.FAILED);

      socket.receive({ type: REMOTE_DESKTOP_MSG.ANSWER, ...authority, sdp: `v=0\r\nrecovered-${attempt}` });
      await vi.waitFor(() => expect(peer.remoteDescription?.sdp).toContain(`recovered-${attempt}`));
      peer.connect();
      bytes += 10_000;
      now += 1_000;
      peer.stats = [{ type: 'inbound-rtp', kind: 'video', bytesReceived: bytes, timestamp: now }];
      statsTick();
      await Promise.resolve();
      expect(client.current().state).not.toBe(REMOTE_DESKTOP_STATE.FAILED);
    }
    intervalSpy.mockRestore();
  });

  describe('VP9 decode-time fallback', () => {
    const receiverCodecs = [
      videoCodec('video/VP8'), videoCodec('video/H264', 'packetization-mode=1'),
      videoCodec('video/VP9', 'profile-id=0'), videoCodec('video/rtx', 'apt=96'),
    ];

    async function startClient(store: { value: string | null }, mime: string, visible = true, startAt = 0) {
      const intervalSpy = vi.spyOn(globalThis, 'setInterval');
      vi.stubGlobal('RTCRtpReceiver', { getCapabilities: () => ({ codecs: receiverCodecs }) });
      let socket!: FakeSocket;
      let peer!: FakePeer;
      let transceiver: { setCodecPreferences: ReturnType<typeof vi.fn> } | undefined;
      let now = startAt;
      const client = new RemoteDesktopClient('controlled-mac', { onSnapshot: vi.fn() }, {
        fetchTicket: async () => 'ticket-decode',
        createSocket: () => {
          socket = new FakeSocket();
          queueMicrotask(() => socket.open());
          return socket as unknown as WebSocket;
        },
        createPeer: () => {
          peer = new FakePeer();
          const original = peer.addTransceiver.bind(peer);
          peer.addTransceiver = ((kind?: string) => {
            const created = original();
            if (kind === 'video' || !transceiver) {
              transceiver = created as unknown as { setCodecPreferences: ReturnType<typeof vi.fn> };
            }
            return created;
          }) as FakePeer['addTransceiver'];
          return peer as unknown as RTCPeerConnection;
        },
        now: () => now,
        isDocumentVisible: () => visible,
        decodeFallbackStore: {
          get: () => store.value,
          set: (value: string) => { store.value = value; },
          remove: () => { store.value = null; },
        },
      });
      await client.start();
      const start = JSON.parse(socket.sent[0]!) as { requestId: string };
      socket.receive({
        type: REMOTE_DESKTOP_MSG.AUTHORIZED,
        requestId: start.requestId, sessionId: 'session_decode01', capability: 'd'.repeat(43),
        expiresAt: 3_600_000, leaseExpiresAt: 3_600_000, daemonGeneration: 1,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL, inputEpoch: 1,
        iceServers: ['stun:stun.example.test:3478'],
      });
      await vi.waitFor(() => expect(peer).toBeDefined());
      peer.connect();
      const statsTick = intervalSpy.mock.calls.find((call) => call[1] === 1_000)?.[0] as (() => void);
      expect(statsTick).toBeTypeOf('function');
      let frames = 0;
      let decodeSeconds = 0;
      let bytes = 0;
      const sample = async (msPerFrame: number) => {
        now += 1_000;
        frames += 10;
        decodeSeconds += (10 * msPerFrame) / 1_000;
        bytes += 100_000;
        peer.stats = [
          { type: 'inbound-rtp', kind: 'video', codecId: 'C1', bytesReceived: bytes, timestamp: now,
            frameWidth: 2560, frameHeight: 1350, framesPerSecond: 10, framesDecoded: frames, totalDecodeTime: decodeSeconds },
          { type: 'codec', id: 'C1', mimeType: mime },
        ];
        statsTick();
        await new Promise((resolve) => setTimeout(resolve, 0));
      };
      return { client, sample, transceiver: () => transceiver!, intervalSpy, now: () => now };
    }

    it('remembers a slow VP9 decode for the next offer, which then leaves VP8/VP9 out', async () => {
      const store: { value: string | null } = { value: null };
      const first = await startClient(store, 'video/VP9');
      // The first offer still carries VP9: nothing is known yet.
      expect(first.transceiver().setCodecPreferences).toHaveBeenCalledTimes(1);
      expect((first.transceiver().setCodecPreferences.mock.calls[0]![0] as RTCRtpCodec[]).map((c) => c.mimeType))
        .toContain('video/VP9');
      for (let i = 0; i < 6; i += 1) await first.sample(70);
      expect(store.value).toBeNull();
      for (let i = 0; i < 8; i += 1) await first.sample(70);
      expect(store.value).not.toBeNull();
      first.client.stop();
      first.intervalSpy.mockRestore();

      // The same wall clock, a moment later: the preference is a few days long.
      const second = await startClient(store, 'video/VP9', true, first.now() + 60_000);
      const offered = (second.transceiver().setCodecPreferences.mock.calls[0]![0] as RTCRtpCodec[]).map((c) => c.mimeType);
      expect(offered).toEqual(['video/H264', 'video/rtx']);
      second.client.stop();
      second.intervalSpy.mockRestore();
    });

    it('does not flag a fast VP9 decode, an H.264 stream, or a hidden tab', async () => {
      for (const scenario of [
        { mime: 'video/VP9', ms: 10, visible: true },
        { mime: 'video/H264', ms: 90, visible: true },
        { mime: 'video/VP9', ms: 90, visible: false },
      ]) {
        const store: { value: string | null } = { value: null };
        const run = await startClient(store, scenario.mime, scenario.visible);
        for (let i = 0; i < 20; i += 1) await run.sample(scenario.ms);
        expect(store.value).toBeNull();
        run.client.stop();
        run.intervalSpy.mockRestore();
      }
    });
  });

  describe('encoder message (what is really encoding)', () => {
    async function startConnected() {
      let socket!: FakeSocket;
      let peer!: FakePeer;
      const snapshots: Array<Record<string, unknown>> = [];
      const client = new RemoteDesktopClient('controlled-mac', { onSnapshot: (value) => snapshots.push(value as unknown as Record<string, unknown>) }, {
        fetchTicket: async () => 'ticket-encoder',
        createSocket: () => {
          socket = new FakeSocket();
          queueMicrotask(() => socket.open());
          return socket as unknown as WebSocket;
        },
        createPeer: () => {
          peer = new FakePeer();
          return peer as unknown as RTCPeerConnection;
        },
        now: () => 0,
        isDocumentVisible: () => true,
        decodeFallbackStore: null,
      });
      await client.start();
      const start = JSON.parse(socket.sent[0]!) as { requestId: string };
      socket.receive({
        type: REMOTE_DESKTOP_MSG.AUTHORIZED,
        requestId: start.requestId, sessionId: 'session_encoder01', capability: 'e'.repeat(43),
        expiresAt: 3_600_000, leaseExpiresAt: 3_600_000, daemonGeneration: 1,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL, inputEpoch: 1,
        iceServers: ['stun:stun.example.test:3478'],
      });
      await vi.waitFor(() => expect(peer).toBeDefined());
      const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
      return { client, control, snapshots };
    }

    const quality = {
      type: REMOTE_DESKTOP_DATA_MSG.QUALITY, protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION, sessionId: 'session_encoder01',
      sequence: 1, preset: '1440p30', encoderClass: 'software', width: 2560, height: 1350, fps: 15,
      bitrateBps: 300_000, droppedFrames: 0, rttMs: 0,
    };
    const encoder = {
      type: REMOTE_DESKTOP_DATA_MSG.ENCODER, protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION, sessionId: 'session_encoder01',
      sequence: 2, codec: 'vp9', implementation: 'software', name: 'libvpx', threads: 12, rawCodecs: 'allowed',
    };

    it('shows the encoder the node reports, next to an unchanged quality report', async () => {
      const { client, control } = await startConnected();
      control.receive(quality);
      expect(client.current().quality?.encoderClass).toBe('software');
      expect(client.current().encoder).toBeUndefined();
      control.receive(encoder);
      expect(client.current().encoder).toEqual({ codec: 'vp9', implementation: 'software', name: 'libvpx', threads: 12, rawCodecs: 'allowed' });
      // The quality report is untouched by it.
      expect(client.current().quality).toMatchObject({ width: 2560, height: 1350, fps: 15, encoderClass: 'software' });
      // A later message replaces it (the codec changed, say).
      control.receive({ ...encoder, sequence: 3, codec: 'h264', name: 'Apple H.264 (SW)', threads: 0, rawCodecs: 'disabled_by_setting' });
      expect(client.current().encoder).toMatchObject({ codec: 'h264', rawCodecs: 'disabled_by_setting' });
      client.stop();
    });

    it('ignores a malformed encoder message, one for another session, and keeps the session up', async () => {
      const { client, control } = await startConnected();
      control.receive({ ...encoder, codec: 'av1' });
      control.receive({ ...encoder, extra: 1 });
      control.receive({ ...encoder, sessionId: 'session_other001' });
      expect(client.current().encoder).toBeUndefined();
      expect(client.current().state).not.toBe(REMOTE_DESKTOP_STATE.FAILED);
      control.receive(quality);
      expect(client.current().quality).toBeDefined();
      client.stop();
    });

    it('forgets the encoder when the session ends, so a reused client never shows a stale one', async () => {
      const { client, control } = await startConnected();
      control.receive(quality);
      control.receive(encoder);
      expect(client.current().encoder).toBeDefined();
      client.stop();
      expect(client.current().encoder).toBeUndefined();
      expect(client.current().quality).toBeUndefined();
    });

    // Skew, web newer than node: an older macOS node, Windows or Linux never send the
    // message. Nothing breaks, there is simply no encoder: the status bar falls back to
    // the class-only text.
    it('works against a node that never sends it', async () => {
      const { client, control } = await startConnected();
      control.receive(quality);
      expect(client.current().quality?.encoderClass).toBe('software');
      expect(client.current().encoder).toBeUndefined();
      client.stop();
    });

    // Skew, node newer than web: an older web has never heard of this message type. It
    // drops what it cannot validate and carries on; the same path is exercised here with
    // a type no client knows, followed by a quality report that must still be applied.
    it('drops a data-message type it does not know without touching the session or the quality report', async () => {
      const { client, control } = await startConnected();
      control.receive({ type: 'remote_desktop.data.encoder_from_the_future', protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION, sessionId: 'session_encoder01', sequence: 5, codec: 'vp9' });
      expect(client.current().state).not.toBe(REMOTE_DESKTOP_STATE.FAILED);
      control.receive(quality);
      expect(client.current().quality).toMatchObject({ width: 2560, droppedFrames: 0 });
      client.stop();
    });
  });

  // The ICE-candidate flood cap is a per-negotiation guard: `renegotiate()`
  // already rezeroes it for each new generation. The client-initiated restart
  // path does not, so candidates accumulate across generations until a
  // perfectly healthy peer is failed with protocol_error.
  it('counts the ICE candidate flood cap per negotiation generation, not per session', async () => {
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    let socket!: FakeSocket;
    let peer!: FakePeer;
    let now = 0;
    const client = new RemoteDesktopClient('controlled-win', { onSnapshot: vi.fn() }, {
      fetchTicket: async () => 'ticket-flood',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
      now: () => now,
      isDocumentVisible: () => true,
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    const authority = {
      requestId: start.requestId,
      sessionId: 'session_flood001',
      capability: 'c'.repeat(43),
    };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      expiresAt: 3_600_000,
      leaseExpiresAt: 3_600_000,
      daemonGeneration: 1,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: ['stun:stun.example.test:3478'],
    });
    await vi.waitFor(() => expect(peer).toBeDefined());
    const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.QUALITY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: 'session_flood001',
      sequence: 1,
      preset: '720p30',
      encoderClass: 'hardware',
      width: 1280,
      height: 720,
      fps: 30,
      bitrateBps: 3_000_000,
      droppedFrames: 0,
      rttMs: 1,
    });
    await vi.waitFor(() => expect(socket.sent.filter((raw) => (
      JSON.parse(raw).type === REMOTE_DESKTOP_MSG.OFFER
    ))).toHaveLength(1));
    socket.receive({ type: REMOTE_DESKTOP_MSG.ANSWER, ...authority, sdp: 'v=0\r\ngen-1' });
    await vi.waitFor(() => expect(peer.remoteDescription?.sdp).toContain('gen-1'));

    peer.stats = [{ type: 'inbound-rtp', kind: 'video', bytesReceived: 10_000, timestamp: 1_000 }];
    peer.connect();
    const statsTick = intervalSpy.mock.calls.find((call) => call[1] === 1_000)?.[0] as (() => void);
    now = 1_000;
    statsTick();
    await Promise.resolve();

    // A busy but legal first generation, comfortably under the cap.
    const firstGeneration = REMOTE_DESKTOP_LIMITS.MAX_ICE_CANDIDATES - 8;
    for (let i = 0; i < firstGeneration; i++) {
      socket.receive({ type: REMOTE_DESKTOP_MSG.ICE, ...authority, candidate: `candidate:gen1-${i}`, mid: '0' });
    }
    await vi.waitFor(() => expect(peer.candidates.length).toBe(firstGeneration));
    expect(client.current().terminalReason).toBeUndefined();

    // Weak network: one in-place restart opens a brand new ICE generation.
    now += REMOTE_DESKTOP_LIMITS.MEDIA_PROGRESS_TIMEOUT_MS + 1_000;
    statsTick();
    await vi.waitFor(() => expect(peer.offerOptions).toHaveLength(2));
    socket.receive({ type: REMOTE_DESKTOP_MSG.ANSWER, ...authority, sdp: 'v=0\r\ngen-2' });
    await vi.waitFor(() => expect(peer.remoteDescription?.sdp).toContain('gen-2'));
    peer.connect();

    // The replacement generation re-gathers its own candidates. They must be
    // counted against a fresh budget, exactly as `renegotiate()` does.
    for (let i = 0; i < 16; i++) {
      socket.receive({ type: REMOTE_DESKTOP_MSG.ICE, ...authority, candidate: `candidate:gen2-${i}`, mid: '0' });
    }
    await Promise.resolve();
    await Promise.resolve();
    expect(client.current().terminalReason).toBeUndefined();
    expect(client.current().state).not.toBe(REMOTE_DESKTOP_STATE.FAILED);
    intervalSpy.mockRestore();
  });


  // The budget is earned back by recovering, not merely by ticking. A tab that
  // is hidden and shown again clears the progress clock without any media
  // arriving, and that must not hand a dead peer a fresh set of restarts.
  it('keeps failing closed when restarts never actually restore media', async () => {
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    let socket!: FakeSocket;
    let peer!: FakePeer;
    let now = 0;
    let visible = true;
    const client = new RemoteDesktopClient('controlled-win', { onSnapshot: vi.fn() }, {
      fetchTicket: async () => 'ticket-failclosed',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
      now: () => now,
      isDocumentVisible: () => visible,
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    const authority = {
      requestId: start.requestId,
      sessionId: 'session_failclos',
      capability: 'd'.repeat(43),
    };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      expiresAt: 3_600_000,
      leaseExpiresAt: 3_600_000,
      daemonGeneration: 1,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: ['stun:stun.example.test:3478'],
    });
    await vi.waitFor(() => expect(peer).toBeDefined());
    const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.QUALITY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: 'session_failclos',
      sequence: 1,
      preset: '720p30',
      encoderClass: 'hardware',
      width: 1280,
      height: 720,
      fps: 30,
      bitrateBps: 3_000_000,
      droppedFrames: 0,
      rttMs: 1,
    });

    // Media starts once and then stops for good.
    peer.stats = [{ type: 'inbound-rtp', kind: 'video', bytesReceived: 10_000, timestamp: 1_000 }];
    peer.connect();
    const statsTick = intervalSpy.mock.calls.find((call) => call[1] === 1_000)?.[0] as (() => void);
    now = 1_000;
    statsTick();
    await Promise.resolve();

    // Spend the whole budget without a single byte of recovered media.
    for (let attempt = 1; attempt <= REMOTE_DESKTOP_LIMITS.MAX_ICE_RESTARTS; attempt++) {
      now += REMOTE_DESKTOP_LIMITS.MEDIA_PROGRESS_TIMEOUT_MS + 1_000;
      statsTick();
      await vi.waitFor(() => expect(peer.offerOptions).toHaveLength(attempt + 1));
      peer.connect();
      await Promise.resolve();
    }
    expect(client.current().terminalReason).toBeUndefined();

    // Hide and reveal the tab. This clears the media progress clock, but no
    // media has arrived, so it is not evidence of recovery.
    visible = false;
    now += 1_000;
    statsTick();
    await Promise.resolve();
    visible = true;
    now += 1_000;
    statsTick();
    await Promise.resolve();

    // The peer is still dead, and the exhausted budget must stay exhausted.
    now += REMOTE_DESKTOP_LIMITS.MEDIA_PROGRESS_TIMEOUT_MS + 1_000;
    statsTick();
    await vi.waitFor(() => expect(client.current()).toMatchObject({
      state: REMOTE_DESKTOP_STATE.FAILED,
      terminalReason: REMOTE_DESKTOP_TERMINAL_REASON.PEER_FAILED,
    }));
    expect(peer.offerOptions).toHaveLength(REMOTE_DESKTOP_LIMITS.MAX_ICE_RESTARTS + 1);
    intervalSpy.mockRestore();
  });

})

  // tsk_4d0 R3. The remote flood cap has a per-generation regression test, but
  // the LOCAL counter is incremented on a different path -- the peer's own
  // `icecandidate` events -- and had none. A restart that rezeroes only the
  // remote counter still fails a healthy recovering peer with protocol_error
  // once its own re-gathered candidates push the lifetime total past the cap.
  it('counts locally gathered ICE candidates per generation, not per session', async () => {
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    let socket!: FakeSocket;
    let peer!: FakePeer;
    let now = 0;
    const client = new RemoteDesktopClient('controlled-win', { onSnapshot: vi.fn() }, {
      fetchTicket: async () => 'ticket-local-flood',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
      now: () => now,
      isDocumentVisible: () => true,
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    const authority = {
      requestId: start.requestId,
      sessionId: 'session_locflood',
      capability: 'e'.repeat(43),
    };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      expiresAt: 3_600_000,
      leaseExpiresAt: 3_600_000,
      daemonGeneration: 1,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: ['stun:stun.example.test:3478'],
    });
    await vi.waitFor(() => expect(peer).toBeDefined());
    const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.QUALITY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: 'session_locflood',
      sequence: 1,
      preset: '720p30',
      encoderClass: 'hardware',
      width: 1280,
      height: 720,
      fps: 30,
      bitrateBps: 3_000_000,
      droppedFrames: 0,
      rttMs: 1,
    });
    await vi.waitFor(() => expect(socket.sent.filter((raw) => (
      JSON.parse(raw).type === REMOTE_DESKTOP_MSG.OFFER
    ))).toHaveLength(1));
    socket.receive({ type: REMOTE_DESKTOP_MSG.ANSWER, ...authority, sdp: 'v=0\\r\\nlocal-gen-1' });
    await vi.waitFor(() => expect(peer.remoteDescription?.sdp).toContain('local-gen-1'));

    peer.stats = [{ type: 'inbound-rtp', kind: 'video', bytesReceived: 10_000, timestamp: 1_000 }];
    peer.connect();
    const statsTick = intervalSpy.mock.calls.find((call) => call[1] === 1_000)?.[0] as (() => void);
    now = 1_000;
    statsTick();
    await Promise.resolve();

    const iceSent = () => socket.sent.filter((raw) => JSON.parse(raw).type === REMOTE_DESKTOP_MSG.ICE).length;

    // Generation 1: busy but legal, comfortably under the cap.
    const firstGeneration = REMOTE_DESKTOP_LIMITS.MAX_ICE_CANDIDATES - 8;
    for (let i = 0; i < firstGeneration; i++) peer.emitLocalCandidate(`candidate:local-gen1-${i}`);
    // Every one was really relayed, so the counter was really exercised: this
    // is what keeps the assertion below from passing against a dropped event.
    expect(iceSent()).toBe(firstGeneration);
    expect(client.current().terminalReason).toBeUndefined();

    // Weak network: one in-place restart on the SAME peer opens a new ICE
    // generation. No session rebuild -- the peer object must be preserved.
    const peerBeforeRestart = peer;
    now += REMOTE_DESKTOP_LIMITS.MEDIA_PROGRESS_TIMEOUT_MS + 1_000;
    statsTick();
    await vi.waitFor(() => expect(peer.offerOptions).toHaveLength(2));
    expect(peer.offerOptions.at(-1)).toEqual({ iceRestart: true });
    socket.receive({ type: REMOTE_DESKTOP_MSG.ANSWER, ...authority, sdp: 'v=0\\r\\nlocal-gen-2' });
    await vi.waitFor(() => expect(peer.remoteDescription?.sdp).toContain('local-gen-2'));
    peer.connect();

    // Generation 2 stays well under the cap on its own, but the lifetime total
    // (120 + 16 = 136) exceeds MAX_ICE_CANDIDATES (128).
    const secondGeneration = 16;
    for (let i = 0; i < secondGeneration; i++) peer.emitLocalCandidate(`candidate:local-gen2-${i}`);
    expect(secondGeneration).toBeLessThan(REMOTE_DESKTOP_LIMITS.MAX_ICE_CANDIDATES);
    expect(firstGeneration + secondGeneration).toBeGreaterThan(REMOTE_DESKTOP_LIMITS.MAX_ICE_CANDIDATES);

    // A healthy, recovering peer must survive its own re-gathering.
    expect(client.current().terminalReason).toBeUndefined();
    expect(client.current().state).not.toBe(REMOTE_DESKTOP_STATE.FAILED);
    expect(peer).toBe(peerBeforeRestart);
    expect(iceSent()).toBe(firstGeneration + secondGeneration);
    intervalSpy.mockRestore();
  });
;

describe('RemoteDesktopClient translated shortcuts and paste', () => {
  async function inputReadyClient() {
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    let socket!: FakeSocket;
    let peer!: FakePeer;
    const client = new RemoteDesktopClient('controlled-linux', { onSnapshot: () => {} }, {
      fetchTicket: async () => 'ticket-1',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: vi.fn(),
      now: () => 0,
    });
    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      requestId: start.requestId,
      sessionId: 'session_12345678',
      capability: 'a'.repeat(43),
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 7,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: ['stun:stun.example.test:3478'],
    });
    await vi.waitFor(() => expect(socket.sent.map((raw) => JSON.parse(raw).type)).toContain(REMOTE_DESKTOP_MSG.OFFER));
    const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
    const keyboard = peer.channels.get(REMOTE_DESKTOP_CHANNEL.KEYBOARD)!;
    control.open();
    keyboard.open();
    peer.channels.get(REMOTE_DESKTOP_CHANNEL.POINTER)!.open();
    const keepalive = intervalSpy.mock.calls.find((call) => (
      call[1] === REMOTE_DESKTOP_LIMITS.DATA_KEEPALIVE_INTERVAL_MS
    ))![0] as () => void;
    intervalSpy.mockRestore();
    keepalive();
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: 'session_12345678',
      sequence: 1,
      layoutRevision: 1,
      displays: [{
        id: 'display_initial1', label: 'DISPLAY1', primary: true, available: true,
        width: 1920, height: 1080, dpiScale: 1, rotation: 0,
      }],
      selectedDisplayId: 'display_initial1',
    });
    const status = {
      type: REMOTE_DESKTOP_MSG.STATUS,
      requestId: start.requestId,
      sessionId: 'session_12345678',
      capability: 'a'.repeat(43),
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      selectedDisplayId: 'display_initial1',
      layoutRevision: 1,
      inputEnabled: true,
      viewerCount: 1,
      controllerCount: 1,
    } as const;
    socket.receive(status);
    keepalive();
    socket.receive(status);
    client.acknowledgePresentedFrame(1920, 1080);
    socket.receive(status);
    await vi.waitFor(() => expect(client.current().inputEnabled).toBe(true));
    keyboard.sent.length = 0;
    control.sent.length = 0;
    // What reached the remote keyboard, as `down Code` / `up Code` / `text ...`.
    const typed = () => keyboard.sent.splice(0).map((raw) => {
      const message = JSON.parse(raw) as { kind: string; code?: string; text?: string };
      if (message.kind === 'text') return `text ${message.text}`;
      return `${message.kind === 'key_down' ? 'down' : 'up'} ${message.code}`;
    });
    return { client, control, keyboard, typed, socket, peer };
  }

  const released = { control: false, alt: false };

  it('forwards every modifier subset through representative key classes without latching', async () => {
    const { client, typed } = await inputReadyClient();
    const modifiers = [
      { code: 'ControlLeft', key: 'Control', kind: 'control' },
      { code: 'ShiftLeft', key: 'Shift', kind: 'shift' },
      { code: 'AltLeft', key: 'Alt', kind: 'alt' },
      { code: 'MetaLeft', key: 'Meta', kind: 'meta' },
    ] as const;
    const keys = [
      'KeyA', 'Digit1', 'Semicolon', 'F1', 'ArrowLeft', 'Tab', 'Enter',
      'Escape', 'Backspace', 'Delete', 'Home', 'End', 'PageUp', 'PageDown',
    ];

    for (let mask = 1; mask < (1 << modifiers.length); mask += 1) {
      const held = modifiers.filter((_, index) => (mask & (1 << index)) !== 0);
      for (const code of keys) {
        const flags = {
          control: held.some((modifier) => modifier.kind === 'control'),
          alt: held.some((modifier) => modifier.kind === 'alt'),
        };
        // Secure-attention is intentionally not synthesized on Windows.
        if (code === 'Delete' && flags.control && flags.alt) continue;
        const expected: string[] = [];
        for (const modifier of held) {
          expect(client.key(modifier.code, modifier.key, true, false, flags)).toBe(true);
          expected.push(`down ${modifier.code}`);
        }
        expect(client.key(code, code, true, false, flags)).toBe(true);
        expect(client.key(code, code, false, false, flags)).toBe(true);
        expected.push(`down ${code}`, `up ${code}`);
        for (const modifier of [...held].reverse()) {
          expect(client.key(modifier.code, modifier.key, false, false, flags)).toBe(true);
          expected.push(`up ${modifier.code}`);
        }
        expect(typed()).toEqual(expected);
      }
    }
    expect(typed()).toEqual([]);
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('taps a translated chord with only its own modifiers, then puts the held one back for the next key', async () => {
    const { client, typed } = await inputReadyClient();
    // A Mac operator's Command, forwarded to a PC target as Control.
    expect(client.key('ControlLeft', 'Control', true, false, { control: true, alt: false })).toBe(true);
    // Command+Left means Home on a PC -- not Control+Home.
    expect(client.tapChords([[{ code: 'Home', key: 'Home' }]])).toBe(true);
    expect(typed()).toEqual(['down ControlLeft', 'up ControlLeft', 'down Home', 'up Home']);
    // Still holding Command, the operator presses A: Control goes back down first.
    expect(client.key('KeyA', 'a', true, false, { control: true, alt: false })).toBe(true);
    expect(typed()).toEqual(['down ControlLeft', 'down KeyA']);
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('never releases a held Alt on its own, and has nothing left to send when it is let go', async () => {
    const { client, typed } = await inputReadyClient();
    // A Mac operator's Option, which is Alt on a PC target.
    client.key('AltLeft', 'Alt', true, false, { control: false, alt: true });
    typed();
    // Option+Left is Control+Left there. Control goes down BEFORE Alt comes up:
    // an Alt pressed and released with nothing in between opens the menu bar.
    expect(client.tapChords([[{ code: 'ControlLeft', key: 'Control' }, { code: 'ArrowLeft', key: 'ArrowLeft' }]]))
      .toBe(true);
    expect(typed()).toEqual([
      'down ControlLeft', 'up AltLeft', 'down ArrowLeft', 'up ArrowLeft', 'up ControlLeft',
    ]);
    // Releasing Option afterwards must not send a lone Alt release.
    expect(client.key('AltLeft', 'Alt', false, false, released)).toBe(true);
    expect(typed()).toEqual([]);
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('keeps a held modifier the chord wants, and taps multi-chord sequences in order', async () => {
    const { client, typed } = await inputReadyClient();
    client.key('ControlLeft', 'Control', true, false, { control: true, alt: false });
    client.key('ShiftLeft', 'Shift', true, false, { control: true, alt: false });
    typed();
    // Command+Shift+Left: select to the line start, keeping the held Shift.
    client.tapChords([[{ code: 'ShiftLeft', key: 'Shift' }, { code: 'Home', key: 'Home' }]]);
    expect(typed()).toEqual(['up ControlLeft', 'down Home', 'up Home']);
    client.key('ShiftLeft', 'Shift', false, false, released);
    typed();
    // Command+Backspace: delete to the line start as two chords.
    client.tapChords([
      [{ code: 'ShiftLeft', key: 'Shift' }, { code: 'Home', key: 'Home' }],
      [{ code: 'Backspace', key: 'Backspace' }],
    ]);
    expect(typed()).toEqual([
      'down ShiftLeft', 'down Home', 'up Home', 'up ShiftLeft', 'down Backspace', 'up Backspace',
    ]);
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('types pasted text with the paste shortcut\'s Control or Command lifted', async () => {
    const { client, typed } = await inputReadyClient();
    // Command on a Mac target stays Command; typed underneath it, "hello"
    // would be Command+H (hide) and friends.
    client.key('MetaLeft', 'Meta', true, false, released);
    client.key('ShiftLeft', 'Shift', true, false, released);
    typed();
    expect(client.text('hello')).toBe(true);
    expect(typed()).toEqual(['up MetaLeft', 'text hello']);
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('does not let an unrelated higher input ack suppress paste fallback', async () => {
    const { client, control, typed } = await inputReadyClient();
    expect(client.pasteText('clipboard payload')).toBe(true);
    const paste = JSON.parse(control.sent.at(-1)!) as { sequence: number };

    // A keyboard/pointer ack can carry a later sequence than the paste. It is
    // not proof that the native clipboard write + shortcut completed.
    client.key('KeyA', 'a', true, false, released);
    typed(); // discard the unrelated key from the test's keyboard trace
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: 'session_12345678',
      sequence: 99,
      layoutRevision: 1,
      inputEpoch: 1,
      kind: 'input_ack',
      acknowledgedSequence: paste.sequence + 1,
    });
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL_REJECTED,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: 'session_12345678',
      sequence: 100,
      kind: REMOTE_DESKTOP_CONTROL_KIND.PASTE_TEXT,
      reason: REMOTE_DESKTOP_CONTROL_REJECTION.PASTE_UNAVAILABLE,
    });
    expect(typed()).toEqual(['text clipboard payload']);
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('accepts the exact paste ack even after a higher unrelated ack', async () => {
    const { client, control, typed } = await inputReadyClient();
    vi.useFakeTimers();
    try {
      expect(client.pasteText('ack correlation')).toBe(true);
      const paste = JSON.parse(control.sent.at(-1)!) as { sequence: number };
      client.key('KeyA', 'a', true, false, released);
      typed();
      control.receive({
        type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
        protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
        sessionId: 'session_12345678',
        sequence: 99,
        layoutRevision: 1,
        inputEpoch: 1,
        kind: 'input_ack',
        acknowledgedSequence: paste.sequence + 1,
      });
      control.receive({
        type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
        protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
        sessionId: 'session_12345678',
        sequence: 100,
        layoutRevision: 1,
        inputEpoch: 1,
        kind: 'input_ack',
        acknowledgedSequence: paste.sequence,
      });
      vi.advanceTimersByTime(10_000);
      expect(typed()).toEqual([]);
      client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back after a paste ack is lost instead of wedging later pastes', async () => {
    const { client, typed } = await inputReadyClient();
    vi.useFakeTimers();
    try {
      expect(client.pasteText('lost ack')).toBe(true);
      vi.advanceTimersByTime(10_000);
      expect(typed()).toEqual(['text lost ack']);
      client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not put a lifted modifier back down once the browser reports it released', async () => {
    const { client, typed } = await inputReadyClient();
    // Command held on a Mac target, lifted for pasted text.
    client.key('MetaLeft', 'Meta', true, false, released);
    typed();
    expect(client.text('hello')).toBe(true);
    typed();
    // Command's key-up was swallowed (e.g. by a system shortcut), so the
    // viewer never saw it; the next key event reports Meta up.
    client.reconcileModifiers({ control: false, alt: false, shift: false, meta: false }, 'KeyA');
    expect(client.key('KeyA', 'a', true, false, released)).toBe(true);
    // Plain "a", not Command+A.
    expect(typed()).toEqual(['down KeyA']);
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('puts a lifted modifier back down before a click', async () => {
    const { client, control, typed } = await inputReadyClient();
    client.key('ControlLeft', 'Control', true, false, { control: true, alt: false });
    client.tapChords([[{ code: 'End', key: 'End' }]]);
    typed();
    // Still holding Command: the click is a Control+click on the PC.
    expect(client.pointerButton('left', true, 0.5, 0.5)).toBe(true);
    expect(typed()).toEqual(['down ControlLeft']);
    expect(JSON.parse(control.sent.at(-1)!)).toMatchObject({
      type: REMOTE_DESKTOP_DATA_MSG.POINTER,
      kind: REMOTE_DESKTOP_POINTER_KIND.BUTTON_DOWN,
    });
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('releases everything when a chord cannot be delivered whole', async () => {
    const { client, control, keyboard, typed } = await inputReadyClient();
    client.key('ControlLeft', 'Control', true, false, { control: true, alt: false });
    typed();
    keyboard.failNextSend = true;
    expect(client.tapChords([[{ code: 'Home', key: 'Home' }]])).toBe(false);
    expect(control.sent.map((raw) => JSON.parse(raw).type)).toContain(REMOTE_DESKTOP_DATA_MSG.RELEASE_ALL);
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  describe('held-input declaration (what the viewer says it holds)', () => {
    type HeldMessage = { type: string; keys: string; buttons: string; sequence: number; inputEpoch: number };

    async function heldReadyClient() {
      vi.useFakeTimers();
      const ready = await inputReadyClient();
      // The worker acknowledges every key and button transition; without that the
      // viewer (rightly) fails the session after INPUT_ACK_TIMEOUT_MS.
      let ackSequence = 1_000;
      const ack = () => {
        const newest = Math.max(0, ...[...ready.keyboard.sent, ...ready.control.sent]
          .map((raw) => (JSON.parse(raw) as { sequence: number }).sequence));
        ready.control.receive({
          type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
          protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
          sessionId: 'session_12345678',
          sequence: ackSequence += 1,
          layoutRevision: 1,
          inputEpoch: 1,
          kind: 'input_ack',
          acknowledgedSequence: newest,
        });
      };
      const declarations = () => ready.control.sent
        .map((raw) => JSON.parse(raw) as HeldMessage)
        .filter((message) => message.type === REMOTE_DESKTOP_DATA_MSG.HELD_INPUT);
      // Setup itself declares once (input just became enabled): that is the baseline.
      vi.advanceTimersByTime(REMOTE_DESKTOP_HELD_INPUT.SETTLE_MS);
      const baseline = declarations();
      ready.control.sent.length = 0;
      ready.keyboard.sent.length = 0;
      return { ...ready, declarations, ack, baseline };
    }
    afterEach(() => { vi.useRealTimers(); });

    it('declares a held modifier after the settle delay and keeps declaring it for as long as it is held', async () => {
      const { client, declarations, ack } = await heldReadyClient();
      expect(client.key('ShiftLeft', 'Shift', true, false, { control: false, alt: false })).toBe(true);
      ack();
      expect(declarations()).toHaveLength(0);
      vi.advanceTimersByTime(REMOTE_DESKTOP_HELD_INPUT.SETTLE_MS);
      expect(declarations().map((message) => message.keys)).toEqual(['ShiftLeft']);

      // A legitimately long hold (Shift through a long drag) is re-declared, not abandoned.
      vi.advanceTimersByTime(REMOTE_DESKTOP_HELD_INPUT.REFRESH_MS * 10);
      const held = declarations();
      expect(held).toHaveLength(11);
      expect(held.every((message) => message.keys === 'ShiftLeft' && message.buttons === '')).toBe(true);
      // Every declaration carries a fresh, increasing sequence (the worker orders by it).
      const sequences = held.map((message) => message.sequence);
      expect([...sequences].sort((a, b) => a - b)).toEqual(sequences);
      expect(new Set(sequences).size).toBe(sequences.length);

      expect(client.key('ShiftLeft', 'Shift', false, false, { control: false, alt: false })).toBe(true);
      ack();
      vi.advanceTimersByTime(REMOTE_DESKTOP_HELD_INPUT.SETTLE_MS);
      expect(declarations().at(-1)).toMatchObject({ keys: '', buttons: '' });
      const settled = declarations().length;
      vi.advanceTimersByTime(REMOTE_DESKTOP_HELD_INPUT.REFRESH_MS * 20);
      expect(declarations()).toHaveLength(settled);
      client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    });

    it('declares held pointer buttons next to held keys, sorted, and drops them on release', async () => {
      const { client, declarations, ack } = await heldReadyClient();
      client.key('ControlLeft', 'Control', true, false, { control: true, alt: false });
      expect(client.pointerButton('right', true, 0.5, 0.5)).toBe(true);
      expect(client.pointerButton('left', true, 0.5, 0.5)).toBe(true);
      ack();
      vi.advanceTimersByTime(REMOTE_DESKTOP_HELD_INPUT.SETTLE_MS);
      expect(declarations().at(-1)).toMatchObject({ keys: 'ControlLeft', buttons: 'left,right' });
      client.releasePointerButtons();
      ack();
      vi.advanceTimersByTime(REMOTE_DESKTOP_HELD_INPUT.SETTLE_MS);
      expect(declarations().at(-1)).toMatchObject({ keys: 'ControlLeft', buttons: '' });
      client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    });

    it('a key-up the worker lost (and the viewer forgot) is healed by the next declaration, later keys included', async () => {
      const { client, declarations, ack } = await heldReadyClient();
      // MetaLeft down and up both left this viewer; suppose the worker never saw the up.
      client.key('MetaLeft', 'Meta', true, false, { control: false, alt: false });
      client.key('MetaLeft', 'Meta', false, false, { control: false, alt: false });
      // Later events keep arriving.
      client.key('KeyA', 'a', true, false, { control: false, alt: false });
      ack();
      vi.advanceTimersByTime(REMOTE_DESKTOP_HELD_INPUT.SETTLE_MS);
      // The declaration names only what the viewer holds: the worker may release the rest.
      expect(declarations().at(-1)).toMatchObject({ keys: 'KeyA', buttons: '' });
      expect(declarations().every((message) => !message.keys.split(',').includes('MetaLeft'))).toBe(true);
      client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    });

    it('a lifted modifier (up on the remote on purpose) is never declared as held', async () => {
      const { client, declarations, ack } = await heldReadyClient();
      client.key('ControlLeft', 'Control', true, false, { control: true, alt: false });
      expect(client.tapChords([[{ code: 'Home', key: 'Home' }]])).toBe(true);
      ack();
      vi.advanceTimersByTime(REMOTE_DESKTOP_HELD_INPUT.SETTLE_MS);
      expect(declarations().at(-1)).toMatchObject({ keys: '', buttons: '' });
      client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    });

    it('releaseAll (blur, pagehide, hidden tab) declares "nothing held" at once even when the viewer tracks nothing', async () => {
      const { client, control, declarations } = await heldReadyClient();
      // Nothing tracked: the conditional RELEASE_ALL does not fire, which is exactly how
      // a key the viewer forgot used to stay down on the worker after a blur.
      client.releaseAll();
      expect(control.sent.map((raw) => JSON.parse(raw).type)).toEqual([REMOTE_DESKTOP_DATA_MSG.HELD_INPUT]);
      expect(declarations().at(-1)).toMatchObject({ keys: '', buttons: '', inputEpoch: 1 });
      client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    });

    it('releaseAll with something held sends RELEASE_ALL and then the empty declaration, and cancels the refresh', async () => {
      const { client, control, declarations, ack } = await heldReadyClient();
      client.key('AltLeft', 'Alt', true, false, { control: false, alt: true });
      ack();
      vi.advanceTimersByTime(REMOTE_DESKTOP_HELD_INPUT.SETTLE_MS);
      control.sent.length = 0;
      client.releaseAll();
      ack();
      expect(control.sent.map((raw) => JSON.parse(raw).type)).toEqual([
        REMOTE_DESKTOP_DATA_MSG.RELEASE_ALL,
        REMOTE_DESKTOP_DATA_MSG.HELD_INPUT,
      ]);
      vi.advanceTimersByTime(REMOTE_DESKTOP_HELD_INPUT.REFRESH_MS * 10);
      expect(declarations()).toHaveLength(1);
      expect(declarations()[0]).toMatchObject({ keys: '' });
      client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    });

    it('a new connection baselines the worker with the empty set as soon as input is enabled', async () => {
      const { baseline } = await heldReadyClient();
      // A worker that kept anything from before this connection hears "nothing held".
      expect(baseline).toHaveLength(1);
      expect(baseline[0]).toMatchObject({ keys: '', buttons: '', inputEpoch: 1 });
    });

    it('fails with peer_failed when an active control channel closes so the manager replaces the peer cleanly; the held set is not replayed (RD-P1-2)', async () => {
      const { client, control, declarations, ack } = await heldReadyClient();
      client.key('ShiftLeft', 'Shift', true, false, { control: false, alt: false });
      ack();
      vi.advanceTimersByTime(REMOTE_DESKTOP_HELD_INPUT.SETTLE_MS);
      const before = declarations().length;
      control.close();
      expect(client.current().state).toBe(REMOTE_DESKTOP_STATE.FAILED);
      expect(client.current().terminalReason).toBe(REMOTE_DESKTOP_TERMINAL_REASON.PEER_FAILED);
      vi.advanceTimersByTime(REMOTE_DESKTOP_HELD_INPUT.REFRESH_MS * 10);
      expect(declarations()).toHaveLength(before);
    });

    it('stop releases, declares empty once, and leaves no timer behind that could send later', async () => {
      const { client, control, declarations, ack } = await heldReadyClient();
      client.key('ShiftLeft', 'Shift', true, false, { control: false, alt: false });
      ack();
      client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
      const sent = control.sent.length;
      expect(declarations().at(-1)).toMatchObject({ keys: '' });
      vi.advanceTimersByTime(REMOTE_DESKTOP_HELD_INPUT.REFRESH_MS * 20);
      expect(control.sent).toHaveLength(sent);
    });

    it('a new session starts with its own empty state: nothing the previous session held is declared', async () => {
      const first = await heldReadyClient();
      first.client.key('MetaLeft', 'Meta', true, false, { control: false, alt: false });
      first.client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
      const second = await heldReadyClient();
      second.client.releaseAll();
      expect(second.declarations().at(-1)).toMatchObject({ keys: '', buttons: '' });
      second.client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    });

    it('a declaration is never acknowledged and never fails the session when nothing answers it', async () => {
      const { client, declarations } = await heldReadyClient();
      client.releaseAll();
      expect(declarations()).toHaveLength(1);
      // An older worker drops the unknown message and never answers: the viewer carries on.
      vi.advanceTimersByTime(5 * 60_000);
      expect(client.current().state).not.toBe(REMOTE_DESKTOP_STATE.FAILED);
      expect(client.current().terminalReason).toBeUndefined();
      client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    });

    it('does not turn a delayed input ACK into a reconnect; it releases the native ledger instead', async () => {
      const { client, control } = await heldReadyClient();
      expect(client.key('KeyA', 'a', true, false, { control: false, alt: false })).toBe(true);
      vi.advanceTimersByTime(3_001);
      expect(client.current().state).not.toBe(REMOTE_DESKTOP_STATE.FAILED);
      expect(control.sent.map((raw) => JSON.parse(raw).type))
        .toContain(REMOTE_DESKTOP_DATA_MSG.RELEASE_ALL);
      client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    });

    it('does not declare outside Control mode or without an input epoch', async () => {
      const { client, control } = await heldReadyClient();
      client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
      control.sent.length = 0;
      client.releaseAll();
      expect(control.sent).toHaveLength(0);
    });
  });
});


// Gathering ends with an EMPTY candidate line and then a null event. Firefox
// emits both (measured on Firefox 156), Chromium only the null one, and the
// empty one is not a candidate: the server refused it as a malformed message
// and stopped the session with `invalid_request` -- every Firefox session,
// on every host, the moment gathering finished.
it('never sends the end-of-candidates marker as a candidate', async () => {
  let socket!: FakeSocket;
  let peer!: FakePeer;
  const client = new RemoteDesktopClient('controlled-win', { onSnapshot: vi.fn() }, {
    fetchTicket: async () => 'ticket-end-of-candidates',
    createSocket: () => {
      socket = new FakeSocket();
      queueMicrotask(() => socket.open());
      return socket as unknown as WebSocket;
    },
    createPeer: () => {
      peer = new FakePeer();
      return peer as unknown as RTCPeerConnection;
    },
    isDocumentVisible: () => true,
  });

  await client.start();
  const start = JSON.parse(socket.sent[0]!) as { requestId: string };
  const authority = {
    requestId: start.requestId,
    sessionId: 'session_endofcands',
    capability: 'f'.repeat(43),
  };
  socket.receive({
    type: REMOTE_DESKTOP_MSG.AUTHORIZED,
    ...authority,
    expiresAt: 3_600_000,
    leaseExpiresAt: 3_600_000,
    daemonGeneration: 1,
    mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
    inputEpoch: 1,
    iceServers: ['stun:stun.example.test:3478'],
  });
  await vi.waitFor(() => expect(peer).toBeDefined());

  const iceMessages = () => socket.sent
    .map((raw) => JSON.parse(raw) as { type: string; candidate?: string })
    .filter((message) => message.type === REMOTE_DESKTOP_MSG.ICE);

  peer.emitLocalCandidate('');
  expect(iceMessages()).toHaveLength(0);

  peer.emitLocalCandidate('candidate:real 1 UDP 1 10.0.0.1 1 typ host');
  expect(iceMessages().map((message) => message.candidate))
    .toEqual(['candidate:real 1 UDP 1 10.0.0.1 1 typ host']);

  // The null event that follows the marker is not a candidate either.
  peer.emitEndOfCandidates();
  expect(iceMessages()).toHaveLength(1);

  // Cross-tier lock: every message this client actually put on the wire has
  // to pass the SAME contract the server validates with, or the server ends
  // the session as malformed. Tightening either side alone fails here.
  for (const message of socket.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>)) {
    expect(validateRemoteDesktopBrowserMessage(message).ok, JSON.stringify(message)).toBe(true);
  }
});

// The other half of the same lock, and the half that protects a browser still
// running an older bundle: the contract must accept the marker even though
// this client no longer sends it, so an already-open page cannot terminate
// its own session by finishing ICE gathering.
it('keeps the contract open to an end-of-candidates marker from any client', () => {
  const correlation = {
    requestId: 'b'.repeat(32),
    sessionId: 'g'.repeat(43),
    capability: 'h'.repeat(43),
  };
  expect(validateRemoteDesktopBrowserMessage({
    type: REMOTE_DESKTOP_MSG.ICE, ...correlation, candidate: '', mid: '0',
  }).ok).toBe(true);
});


describe('remote desktop transport traffic', () => {
  it('uses transport bytes only, keeps duplicates/ICE stable and isolates old peer results', async () => {
    const snapshots: Array<{ traffic?: { bytesSent: number; bytesReceived: number } }> = [];
    const client = new RemoteDesktopClient('traffic-fixture', { onSnapshot: (snapshot) => snapshots.push(snapshot) });
    const internal = client as unknown as { peer: RTCPeerConnection; collectStats(peer: RTCPeerConnection): Promise<void> };
    const peer = new FakePeer();
    internal.peer = peer as unknown as RTCPeerConnection;
    peer.stats = [
      { id: 'dtls', type: 'transport', bytesSent: 50, bytesReceived: 1000 },
      { id: 'rtp', type: 'inbound-rtp', kind: 'video', bytesReceived: 900, timestamp: 1 },
      { id: 'ice', type: 'candidate-pair', bytesReceived: 1000 },
      { id: 'data', type: 'data-channel', bytesReceived: 100 },
    ];
    await internal.collectStats(internal.peer);
    await internal.collectStats(internal.peer);
    expect(snapshots.at(-1)?.traffic).toEqual({ bytesSent: 50, bytesReceived: 1000 });
    peer.stats = [{ id: 'dtls', type: 'transport', bytesSent: 60, bytesReceived: 1500 }];
    await internal.collectStats(internal.peer);
    expect(snapshots.at(-1)?.traffic).toEqual({ bytesSent: 60, bytesReceived: 1500 });
    const next = new FakePeer();
    next.stats = [{ id: 'dtls', type: 'transport', bytesSent: 5, bytesReceived: 10 }];
    internal.peer = next as unknown as RTCPeerConnection;
    await internal.collectStats(internal.peer);
    await internal.collectStats(peer as unknown as RTCPeerConnection);
    expect(snapshots.at(-1)?.traffic).toEqual({ bytesSent: 65, bytesReceived: 1510 });
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('fails fast with webrtc_unavailable before signaling when RTCPeerConnection is undefined and no createPeer is injected', async () => {
    vi.stubGlobal('RTCPeerConnection', undefined);
    expect(isRemoteDesktopWebRtcSupported()).toBe(false);

    const fetchTicket = vi.fn(async () => 'should-not-fetch');
    const createSocket = vi.fn();
    const snapshots: Array<{ state: string; error?: string; terminalReason?: string; retryable?: boolean }> = [];
    const client = new RemoteDesktopClient('controlled-ios-on-mac', {
      onSnapshot: (snap) => snapshots.push({
        state: snap.state,
        error: snap.error,
        terminalReason: snap.terminalReason,
        retryable: snap.retryable,
      }),
    }, {
      fetchTicket,
      createSocket: createSocket as unknown as (url: string) => WebSocket,
    });

    await client.start();

    expect(fetchTicket).not.toHaveBeenCalled();
    expect(createSocket).not.toHaveBeenCalled();
    expect(snapshots.at(-1)).toEqual({
      state: REMOTE_DESKTOP_STATE.FAILED,
      error: REMOTE_DESKTOP_CLIENT_ERROR.WEBRTC_UNAVAILABLE,
      terminalReason: REMOTE_DESKTOP_CLIENT_ERROR.WEBRTC_UNAVAILABLE,
      retryable: false,
    });
    expect(snapshots.some((s) => s.error === REMOTE_DESKTOP_TERMINAL_REASON.PROTOCOL_ERROR)).toBe(false);
  });

  it('still allows start() when RTCPeerConnection is undefined if a custom createPeer dependency is injected', async () => {
    vi.stubGlobal('RTCPeerConnection', undefined);
    const socket = new FakeSocket();
    const fetchTicket = vi.fn(async () => 'ticket-with-custom-peer');
    const client = new RemoteDesktopClient('controlled-test', { onSnapshot: vi.fn() }, {
      fetchTicket,
      createSocket: () => {
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: () => new FakePeer() as unknown as RTCPeerConnection,
    });

    await client.start();

    expect(fetchTicket).toHaveBeenCalledTimes(1);
    expect(socket.sent.map((raw) => JSON.parse(raw).type)).toContain(REMOTE_DESKTOP_MSG.START);
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('keeps connected P2P stream and control input uninterrupted across signaling close and retryable DAEMON_OFFLINE until RESUMED', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_800_000_000_000);
      const sockets: FakeSocket[] = [];
      const peers: FakePeer[] = [];
      const snapshots: Array<ReturnType<RemoteDesktopClient['current']>> = [];
      const client = new RemoteDesktopClient('controlled-win', {
        onSnapshot: (snap) => snapshots.push(snap),
      }, {
        fetchTicket: async () => `ticket-${sockets.length + 1}`,
        createSocket: () => {
          const socket = new FakeSocket();
          sockets.push(socket);
          queueMicrotask(() => socket.open());
          return socket as unknown as WebSocket;
        },
        createPeer: () => {
          const peer = new FakePeer();
          peer.connectionState = 'connected';
          peers.push(peer);
          return peer as unknown as RTCPeerConnection;
        },
      });

      await client.start();
      const startMessage = JSON.parse(sockets[0]!.sent[0]!) as { requestId: string };
      const authority = {
        requestId: startMessage.requestId,
        sessionId: 'session_relay_restart_1',
        capability: 'p'.repeat(43),
        expiresAt: Date.now() + 180_000,
        leaseExpiresAt: Date.now() + 30_000,
        daemonGeneration: 7,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        iceServers: ['stun:stun.example.test:3478'],
      } as const;
      sockets[0]!.receive({ type: REMOTE_DESKTOP_MSG.AUTHORIZED, ...authority });
      await vi.waitFor(() => expect(
        sockets[0]!.sent.some((raw) => JSON.parse(raw).type === REMOTE_DESKTOP_MSG.OFFER),
      ).toBe(true));

      // Open all three DataChannels cleanly and deliver live video + topology + presented frame + control STATUS.
      for (const ch of peers[0]!.channels.values()) ch.open();
      const controlChannel = peers[0]!.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
      const keyboardChannel = peers[0]!.channels.get(REMOTE_DESKTOP_CHANNEL.KEYBOARD)!;
      const stream = { id: 'live-p2p-stream' } as unknown as MediaStream;
      const track = Object.assign(new EventTarget(), {
        id: 'track-live-1',
        kind: 'video',
        muted: false,
        readyState: 'live' as MediaStreamTrackState,
      });
      peers[0]!.dispatchEvent(Object.assign(new Event('track'), {
        streams: [stream],
        track,
      }));
      peers[0]!.connectionState = 'connected';
      peers[0]!.iceConnectionState = 'connected';
      peers[0]!.dispatchEvent(new Event('connectionstatechange'));
      peers[0]!.dispatchEvent(new Event('iceconnectionstatechange'));
      controlChannel.receive({
        type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
        protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
        sessionId: authority.sessionId,
        sequence: 1,
        layoutRevision: 1,
        displays: [{
          id: 'display_initial1',
          label: 'DISPLAY1',
          primary: true,
          available: true,
          width: 1920,
          height: 1080,
          dpiScale: 1,
          rotation: 0,
        }],
        selectedDisplayId: 'display_initial1',
      });
      const readyStatus = {
        type: REMOTE_DESKTOP_MSG.STATUS,
        requestId: authority.requestId,
        sessionId: authority.sessionId,
        capability: authority.capability,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        state: REMOTE_DESKTOP_STATE.DIRECT,
        route: 'direct' as const,
        selectedDisplayId: 'display_initial1',
        layoutRevision: 1,
        inputEnabled: true,
        viewerCount: 1,
        controllerCount: 1,
      } as const;
      sockets[0]!.receive(readyStatus);
      expect(client.acknowledgePresentedFrame(1920, 1080)).toBe(true);
      sockets[0]!.receive(readyStatus);
      await vi.waitFor(() => expect(client.current().inputEnabled).toBe(true));
      expect(client.current()).toMatchObject({
        state: REMOTE_DESKTOP_STATE.DIRECT,
        inputEnabled: true,
        stream,
      });

      // Relay restarts: signaling WS drops while P2P peer + DataChannels stay open.
      const sentBeforeDrop = controlChannel.sent.length + keyboardChannel.sent.length;
      sockets[0]!.close();
      expect(client.current()).toMatchObject({
        state: REMOTE_DESKTOP_STATE.DIRECT,
        inputEnabled: true,
        stream,
      });
      // Must NOT send RELEASE_ALL on live healthy direct channels.
      expect(
        controlChannel.sent.slice(sentBeforeDrop).some((raw) => raw.includes(REMOTE_DESKTOP_DATA_MSG.RELEASE_ALL)),
      ).toBe(false);

      // Reconnect signaling; node hasn't finished reconnecting yet -> Relay returns retryable DAEMON_OFFLINE.
      await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_BACKOFF_MS);
      await vi.waitFor(() => expect(sockets).toHaveLength(2));
      sockets[1]!.receive({
        type: REMOTE_DESKTOP_MSG.ERROR,
        requestId: authority.requestId,
        error: REMOTE_DESKTOP_ERROR.DAEMON_OFFLINE,
        retryable: true,
      });
      expect(client.current().state).toBe(REMOTE_DESKTOP_STATE.DIRECT);
      expect(client.current().inputEnabled).toBe(true);

      // Next retry succeeds with RESUMED matching mode & inputEpoch.
      await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_BACKOFF_MS * 2);
      await vi.waitFor(() => expect(sockets).toHaveLength(3));
      sockets[2]!.receive({
        type: REMOTE_DESKTOP_MSG.RESUMED,
        ...authority,
        daemonGeneration: 1,
        serverTime: Date.now(),
        leaseExpiresAt: Date.now() + 30_000,
      });
      expect(client.current()).toMatchObject({
        state: REMOTE_DESKTOP_STATE.DIRECT,
        inputEnabled: true,
        stream,
        inputEpoch: 1,
      });
      expect(snapshots.some((s) => s.state === REMOTE_DESKTOP_STATE.FAILED)).toBe(false);

      // A subsequent non-retryable INVALID_AUTHORITY still fails closed immediately.
      sockets[2]!.close();
      await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_BACKOFF_MS);
      await vi.waitFor(() => expect(sockets).toHaveLength(4));
      sockets[3]!.receive({
        type: REMOTE_DESKTOP_MSG.ERROR,
        requestId: authority.requestId,
        error: REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY,
        retryable: false,
      });
      expect(client.current().state).toBe(REMOTE_DESKTOP_STATE.FAILED);
      expect(client.current().inputEnabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('syncs set_clipboard_sync preference across control activation and publishes passive clipboard updates', async () => {
    let socket!: FakeSocket;
    let peer!: FakePeer;
    const snapshots: RemoteDesktopSnapshot[] = [];
    const client = new RemoteDesktopClient('controlled-mac', {
      onSnapshot: (snapshot) => snapshots.push(snapshot),
    }, {
      fetchTicket: async () => 'ticket-clip-sync',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    const authority = {
      requestId: start.requestId,
      sessionId: 'session_clipsync',
      capability: 'c'.repeat(43),
    };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 1,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: ['stun:stun.example.test:3478'],
    });

    // Preference set before channels open is queued and flushed only after inputEnabled=true.
    expect(client.setClipboardSync(false)).toBe(false);

    const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
    const keyboard = peer.channels.get(REMOTE_DESKTOP_CHANNEL.KEYBOARD)!;
    const pointer = peer.channels.get(REMOTE_DESKTOP_CHANNEL.POINTER)!;
    control.open();
    keyboard.open();
    pointer.open();

    const frameWidth = 1920;
    const frameHeight = 1080;
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: authority.sessionId,
      sequence: 1,
      layoutRevision: 1,
      selectedDisplayId: 'display_main',
      displays: [{
        id: 'display_main',
        label: 'Main',
        primary: true,
        available: true,
        width: frameWidth,
        height: frameHeight,
        dpiScale: 1,
        rotation: 0,
      }],
    });
    expect(control.sent.some((raw) => raw.includes(REMOTE_DESKTOP_CONTROL_KIND.SET_CLIPBOARD_SYNC))).toBe(false);

    client.acknowledgePresentedFrame(frameWidth, frameHeight);
    socket.receive({
      type: REMOTE_DESKTOP_MSG.STATUS,
      ...authority,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      selectedDisplayId: 'display_main',
      layoutRevision: 1,
      inputEnabled: true,
      viewerCount: 1,
      controllerCount: 1,
    });

    const syncMsgs = () => control.sent
      .map((raw) => JSON.parse(raw) as Record<string, unknown>)
      .filter((msg) => msg.kind === REMOTE_DESKTOP_CONTROL_KIND.SET_CLIPBOARD_SYNC);

    expect(syncMsgs()).toHaveLength(1);
    expect(syncMsgs()[0]).toMatchObject({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      inputEpoch: 1,
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_CLIPBOARD_SYNC,
      enabled: false,
    });

    // Setting the same preference again is a no-op; flipping to true sends once.
    expect(client.setClipboardSync(true)).toBe(true);
    expect(syncMsgs()).toHaveLength(2);
    expect(syncMsgs()[1]).toMatchObject({ enabled: true });

    // Passive remote clipboard update publishes monotonically onto snapshot when inputEpoch matches.
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.CLIPBOARD_UPDATE,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: authority.sessionId,
      sequence: 2,
      inputEpoch: 1,
      text: 'copied remotely 1',
    });
    expect(client.current().remoteClipboardUpdate).toEqual({
      id: 1,
      text: 'copied remotely 1',
      inputEpoch: 1,
    });

    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.CLIPBOARD_UPDATE,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: authority.sessionId,
      sequence: 3,
      inputEpoch: 1,
      text: 'copied remotely 2',
    });
    expect(client.current().remoteClipboardUpdate).toEqual({
      id: 2,
      text: 'copied remotely 2',
      inputEpoch: 1,
    });

    // Strict UTF-8 check: invalid UTF-8 binary frame is dropped; valid UTF-8 binary frame succeeds.
    control.dispatchEvent(new MessageEvent('message', {
      data: new Uint8Array([0xff, 0xfe, 0xfd]).buffer,
    }));
    expect(client.current().remoteClipboardUpdate).toEqual({
      id: 2,
      text: 'copied remotely 2',
      inputEpoch: 1,
    });
    const binaryJson = new TextEncoder().encode(JSON.stringify({
      type: REMOTE_DESKTOP_DATA_MSG.CLIPBOARD_UPDATE,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: authority.sessionId,
      sequence: 4,
      inputEpoch: 1,
      text: 'binary valid utf8 😀',
    }));
    control.dispatchEvent(new MessageEvent('message', { data: binaryJson.buffer }));
    expect(client.current().remoteClipboardUpdate).toEqual({
      id: 3,
      text: 'binary valid utf8 😀',
      inputEpoch: 1,
    });

    // Cross-epoch isolation regression: move to CONTROL epoch 3 via signaling, then deliver both
    // a missing-inputEpoch frame and a stale inputEpoch=1 frame -> both dropped completely.
    socket.receive({
      type: REMOTE_DESKTOP_MSG.MODE_STATE,
      ...authority,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 3,
      reason: REMOTE_DESKTOP_MODE_REASON.USER_SELECTED,
    });
    socket.receive({
      type: REMOTE_DESKTOP_MSG.STATUS,
      ...authority,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 3,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      selectedDisplayId: 'display_main',
      layoutRevision: 1,
      inputEnabled: true,
      viewerCount: 1,
      controllerCount: 1,
    });
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.CLIPBOARD_UPDATE,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: authority.sessionId,
      sequence: 5,
      text: 'missing inputEpoch update',
    });
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.CLIPBOARD_UPDATE,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: authority.sessionId,
      sequence: 6,
      inputEpoch: 1,
      text: 'stale delayed epoch 1 text',
    });
    expect(client.current().remoteClipboardUpdate).toEqual({
      id: 3,
      text: 'binary valid utf8 😀',
      inputEpoch: 1,
    });

    // Live epoch 3 push succeeds.
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.CLIPBOARD_UPDATE,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: authority.sessionId,
      sequence: 7,
      inputEpoch: 3,
      text: 'fresh epoch 3 text',
    });
    expect(client.current().remoteClipboardUpdate).toEqual({
      id: 4,
      text: 'fresh epoch 3 text',
      inputEpoch: 3,
    });

    // Switching away to VIEW and returning to CONTROL with a new inputEpoch re-flushes clipboard sync.
    socket.receive({
      type: REMOTE_DESKTOP_MSG.MODE_STATE,
      ...authority,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 4,
      reason: REMOTE_DESKTOP_MODE_REASON.USER_SELECTED,
    });
    socket.receive({
      type: REMOTE_DESKTOP_MSG.MODE_STATE,
      ...authority,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 5,
      reason: REMOTE_DESKTOP_MODE_REASON.USER_SELECTED,
    });
    socket.receive({
      type: REMOTE_DESKTOP_MSG.STATUS,
      ...authority,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 5,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      selectedDisplayId: 'display_main',
      layoutRevision: 1,
      inputEnabled: true,
      viewerCount: 1,
      controllerCount: 1,
    });
    expect(syncMsgs()).toHaveLength(4);
    expect(syncMsgs()[3]).toMatchObject({ inputEpoch: 5, enabled: true });

    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('adds recvonly audio transceiver, prioritizes stereo Opus best-effort, isolates audio track from video diagnostics, and syncs set_audio in view and control modes', async () => {
    const opusMono = { mimeType: 'audio/opus', clockRate: 48000, channels: 2, sdpFmtpLine: 'minptime=10;useinbandfec=1' };
    const opusStereo = { mimeType: 'audio/opus', clockRate: 48000, channels: 2, sdpFmtpLine: 'minptime=10;stereo=1;useinbandfec=1' };
    const pcma = { mimeType: 'audio/PCMA', clockRate: 8000, channels: 1 };
    expect(prioritizeOpusStereoReceiveCodecs([pcma, opusMono, opusStereo])?.map((c) => c.sdpFmtpLine ?? c.mimeType)).toEqual([
      'minptime=10;stereo=1;useinbandfec=1',
      'minptime=10;useinbandfec=1',
      'audio/PCMA',
    ]);
    expect(prioritizeOpusStereoReceiveCodecs([pcma])).toBeNull();

    const throwingTransceiver = {
      setCodecPreferences: () => { throw new DOMException('unsupported', 'InvalidAccessError'); },
    } as unknown as RTCRtpTransceiver;
    expect(() => applyOpusStereoReceiveCodecPreference(throwingTransceiver, [opusStereo, pcma])).not.toThrow();

    clearRemoteDesktopBrowserDiagnostics('audio-mac');
    let socket!: FakeSocket;
    let peer!: FakePeer;
    const transceivers: Array<{ kind: string; init?: RTCRtpTransceiverInit; transceiver: RTCRtpTransceiver }> = [];
    const client = new RemoteDesktopClient('audio-mac', {
      onSnapshot: () => {},
    }, {
      fetchTicket: async () => 'ticket-audio',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: () => {
        peer = new FakePeer();
        const original = peer.addTransceiver.bind(peer);
        peer.addTransceiver = ((kind: string, init?: RTCRtpTransceiverInit) => {
          const created = original();
          transceivers.push({ kind, init, transceiver: created });
          return created;
        }) as unknown as FakePeer['addTransceiver'];
        return peer as unknown as RTCPeerConnection;
      },
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    const authority = {
      requestId: start.requestId,
      sessionId: 'session_audio_01',
      capability: 'a'.repeat(43),
    };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 1,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 1,
      iceServers: ['stun:stun.example.test:3478'],
    });
    await vi.waitFor(() => expect(peer).toBeDefined());

    expect(transceivers.map((t) => [t.kind, t.init?.direction])).toEqual([
      ['video', 'recvonly'],
      ['audio', 'recvonly'],
    ]);
    expect((transceivers[1]!.transceiver.receiver as unknown as { playoutDelayHint?: number }).playoutDelayHint).toBe(0);

    // Queue set_audio=true while channel connects in VIEW mode.
    expect(client.setAudioEnabled(true)).toBe(false);
    expect(client.current().audioEnabled).toBe(true);

    const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
    const audioMsgs = () => control.sent
      .map((raw) => JSON.parse(raw) as { type: string; kind?: string; enabled?: boolean; inputEpoch?: number })
      .filter((msg) => msg.type === REMOTE_DESKTOP_DATA_MSG.CONTROL && msg.kind === REMOTE_DESKTOP_CONTROL_KIND.SET_AUDIO);

    // Opening control channel flushes set_audio=true even in VIEW mode (inputEnabled=false).
    control.open();
    expect(audioMsgs()).toHaveLength(1);
    expect(audioMsgs()[0]).toMatchObject({ enabled: true, inputEpoch: 1 });

    // Deliver separate video and audio tracks; audio track must NOT overwrite stream or record video diagnostics.
    const videoTrack = Object.assign(new EventTarget(), {
      id: 'video-1',
      kind: 'video',
      muted: false,
      readyState: 'live' as MediaStreamTrackState,
    });
    const audioTrack = Object.assign(new EventTarget(), {
      id: 'audio-1',
      kind: 'audio',
      muted: false,
      readyState: 'live' as MediaStreamTrackState,
    });
    const videoStream = { id: 'video-stream', getVideoTracks: () => [videoTrack] } as unknown as MediaStream;
    const audioStream = { id: 'audio-stream', getVideoTracks: () => [] } as unknown as MediaStream;

    peer.dispatchEvent(Object.assign(new Event('track'), { track: videoTrack, streams: [videoStream] }));
    peer.dispatchEvent(Object.assign(new Event('track'), { track: audioTrack, streams: [audioStream] }));

    expect(client.current().stream).toBe(videoStream);
    expect(client.current().audioStream).toBe(audioStream);

    // Ending the audio track clears audioStream only, leaving video stream + diagnostics untouched.
    audioTrack.readyState = 'ended';
    audioTrack.dispatchEvent(new Event('ended'));
    expect(client.current().stream).toBe(videoStream);
    expect(client.current().audioStream).toBeNull();
    const diagEvents = readRemoteDesktopBrowserDiagnostics('audio-mac').map((e) => e.type);
    expect(diagEvents).toEqual([REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.TRACK]);

    // RENEGOTIATE replaces the control channel with a new instance (same sessionId/epoch=1);
    // old channel close is ignored by design, yet opening the new channel MUST re-send set_audio.
    socket.receive({
      type: REMOTE_DESKTOP_MSG.RENEGOTIATE,
      ...authority,
    });
    const secondControl = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
    expect(secondControl).not.toBe(control);
    const secondAudioMsgs = () => secondControl.sent
      .map((raw) => JSON.parse(raw) as { type: string; kind?: string; enabled?: boolean; inputEpoch?: number })
      .filter((msg) => msg.type === REMOTE_DESKTOP_DATA_MSG.CONTROL && msg.kind === REMOTE_DESKTOP_CONTROL_KIND.SET_AUDIO);
    // Stale old control channel events must be ignored after replacement (RD-P1-2).
    control.open();
    expect(audioMsgs()).toHaveLength(1);
    control.close();
    expect(client.current().state).not.toBe(REMOTE_DESKTOP_STATE.FAILED);

    secondControl.open();
    expect(secondAudioMsgs()).toHaveLength(1);
    expect(secondAudioMsgs()[0]).toMatchObject({ enabled: true, inputEpoch: 1 });

    // Closing the active control channel fails with PEER_FAILED so the manager replaces the peer cleanly (RD-P1-2).
    secondControl.close();
    expect(client.current().state).toBe(REMOTE_DESKTOP_STATE.FAILED);
    expect(client.current().terminalReason).toBe(REMOTE_DESKTOP_TERMINAL_REASON.PEER_FAILED);
    expect(client.current().audioStream).toBeNull();
    expect(client.current().audioEnabled).toBe(false);
  });

  it.each([
    { label: 'default initial layoutRevision=1 (1 -> 2 -> 3)', initialLayoutRevision: 1 },
    { label: 'pre-topology boundary layoutRevision=0 (0 -> 1 -> 2)', initialLayoutRevision: 0 },
  ])('re-syncs set_audio when DISPLAY_TOPOLOGY advances layoutRevision without duplicating at unchanged layoutRevision ($label)', async ({ initialLayoutRevision }) => {
    let socket!: FakeSocket;
    let peer!: FakePeer;
    const client = new RemoteDesktopClient(`audio-win-topology-${initialLayoutRevision}`, {
      onSnapshot: () => {},
    }, {
      fetchTicket: async () => `ticket-audio-topo-${initialLayoutRevision}`,
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    const authority = {
      requestId: start.requestId,
      sessionId: `session_audio_topo_${initialLayoutRevision}`,
      capability: 'a'.repeat(43),
    };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 1,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 1,
      iceServers: ['stun:stun.example.test:3478'],
    });
    await vi.waitFor(() => expect(peer).toBeDefined());

    if (initialLayoutRevision === 0) {
      // Seed pre-topology layoutRevision=0 boundary before control channel opens.
      (client as unknown as { publish: (patch: { layoutRevision: number }) => void }).publish({
        layoutRevision: 0,
      });
    }

    // User requests audio before DISPLAY_TOPOLOGY arrives.
    expect(client.setAudioEnabled(true)).toBe(false);
    const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
    const audioMsgs = () => control.sent
      .map((raw) => JSON.parse(raw) as { type: string; kind?: string; enabled?: boolean; layoutRevision?: number; inputEpoch?: number })
      .filter((msg) => msg.type === REMOTE_DESKTOP_DATA_MSG.CONTROL && msg.kind === REMOTE_DESKTOP_CONTROL_KIND.SET_AUDIO);

    control.open();
    // Shared wire validation (hasInputCorrelation) requires layoutRevision >= 1, so pre-topology
    // layoutRevision=0 does not emit an invalid frame or poison sentAudioEnabledKey before DISPLAY_TOPOLOGY.
    const expectedRevs: number[] = initialLayoutRevision > 0 ? [initialLayoutRevision] : [];
    expect(audioMsgs().map((m) => m.layoutRevision)).toEqual(expectedRevs);
    for (const msg of audioMsgs()) {
      expect(msg).toMatchObject({ enabled: true, inputEpoch: 1 });
    }

    // DISPLAY_TOPOLOGY advances layoutRevision to initial + 1 -> must immediately re-send set_audio.
    const receiveTopology = (sequence: number, layoutRevision: number) => {
      control.receive({
        type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
        protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
        sessionId: authority.sessionId,
        sequence,
        layoutRevision,
        displays: [{
          id: 'display_win1',
          label: 'DISPLAY1',
          primary: true,
          available: true,
          width: 1920,
          height: 1080,
          dpiScale: 1,
          rotation: 0,
        }],
        selectedDisplayId: 'display_win1',
      });
    };

    const nextRev1 = initialLayoutRevision + 1;
    const nextRev2 = initialLayoutRevision + 2;

    receiveTopology(1, nextRev1);
    expectedRevs.push(nextRev1);
    expect(audioMsgs().map((m) => m.layoutRevision)).toEqual(expectedRevs);
    expect(audioMsgs().at(-1)).toMatchObject({ enabled: true, layoutRevision: nextRev1, inputEpoch: 1 });

    // Duplicate DISPLAY_TOPOLOGY and STATUS at unchanged layoutRevision must NOT emit duplicate set_audio.
    receiveTopology(2, nextRev1);
    socket.receive({
      type: REMOTE_DESKTOP_MSG.STATUS,
      ...authority,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      selectedDisplayId: 'display_win1',
      layoutRevision: nextRev1,
      inputEnabled: false,
      viewerCount: 1,
      controllerCount: 0,
    });
    expect(audioMsgs().map((m) => m.layoutRevision)).toEqual(expectedRevs);

    // Next layoutRevision bump (initial + 2) re-syncs set_audio once with the new revision.
    receiveTopology(3, nextRev2);
    expectedRevs.push(nextRev2);
    expect(audioMsgs().map((m) => m.layoutRevision)).toEqual(expectedRevs);
    expect(audioMsgs().at(-1)).toMatchObject({ enabled: true, layoutRevision: nextRev2, inputEpoch: 1 });

    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('does not send set_audio on DISPLAY_TOPOLOGY when audio was never requested', async () => {
    let socket!: FakeSocket;
    let peer!: FakePeer;
    const client = new RemoteDesktopClient('audio-win-untoggled', {
      onSnapshot: () => {},
    }, {
      fetchTicket: async () => 'ticket-audio-untoggled',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      requestId: start.requestId,
      sessionId: 'session_audio_untoggled',
      capability: 'a'.repeat(43),
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 1,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 0,
      iceServers: ['stun:stun.example.test:3478'],
    });
    await vi.waitFor(() => expect(peer).toBeDefined());

    const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
    control.open();
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: 'session_audio_untoggled',
      sequence: 1,
      layoutRevision: 1,
      displays: [{
        id: 'display_win1',
        label: 'DISPLAY1',
        primary: true,
        available: true,
        width: 1920,
        height: 1080,
        dpiScale: 1,
        rotation: 0,
      }],
      selectedDisplayId: 'display_win1',
    });

    const audioMsgs = control.sent
      .map((raw) => JSON.parse(raw) as { type: string; kind?: string })
      .filter((msg) => msg.type === REMOTE_DESKTOP_DATA_MSG.CONTROL && msg.kind === REMOTE_DESKTOP_CONTROL_KIND.SET_AUDIO);
    expect(audioMsgs).toHaveLength(0);

    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('munges Opus stereo=1 on audio fmtp across initial, handover, and ICE restart offers while preserving video and non-Opus lines', async () => {
    const rawChromiumSdp = [
      'v=0',
      'o=- 1 2 IN IP4 127.0.0.1',
      's=-',
      't=0 0',
      'm=video 9 UDP/TLS/RTP/SAVPF 96',
      'a=rtpmap:96 H264/90000',
      'a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1',
      'm=audio 9 UDP/TLS/RTP/SAVPF 111 109 0',
      'a=rtpmap:111 opus/48000/2',
      'a=fmtp:111 minptime=10;useinbandfec=1',
      'a=rtpmap:109 opus/48000/2',
      'a=fmtp:109 stereo=0;useinbandfec=1',
      'a=rtpmap:0 PCMU/8000',
      '',
    ].join('\r\n');
    const munged = mungeOpusStereoOfferSdp(rawChromiumSdp);
    expect(munged).toContain('a=fmtp:111 minptime=10;useinbandfec=1;stereo=1');
    expect(munged).toContain('a=fmtp:109 stereo=1;useinbandfec=1');
    expect(munged).toContain('a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1');
    expect(munged).toContain('a=rtpmap:0 PCMU/8000');

    // Opus without existing fmtp gets `a=fmtp:<pt> stereo=1` inserted after rtpmap.
    const noFmtpSdp = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n';
    expect(mungeOpusStereoOfferSdp(noFmtpSdp)).toBe(
      'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 stereo=1\r\n',
    );

    // Video-only or unrecognized SDP is returned verbatim.
    const videoOnlySdp = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 VP8/90000\r\n';
    expect(mungeOpusStereoOfferSdp(videoOnlySdp)).toBe(videoOnlySdp);
    expect(mungeOpusStereoOfferSdp('invalid')).toBe('invalid');

    // Verify all 3 offer creation paths (initial, RENEGOTIATE, ICE restart) emit stereo=1 SDP.
    let socket!: FakeSocket;
    let peer!: FakePeer;
    const sentOffers: string[] = [];
    const client = new RemoteDesktopClient('stereo-mac', {
      onSnapshot: () => {},
    }, {
      fetchTicket: async () => 'ticket-stereo',
      createSocket: () => {
        socket = new FakeSocket();
        const origSend = socket.send.bind(socket);
        socket.send = (raw: string) => {
          origSend(raw);
          const parsed = JSON.parse(raw) as { type?: string; sdp?: string };
          if (parsed.type === REMOTE_DESKTOP_MSG.OFFER && parsed.sdp) sentOffers.push(parsed.sdp);
        };
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: () => {
        peer = new FakePeer();
        peer.createOffer = async () => ({ type: 'offer', sdp: rawChromiumSdp });
        const origSetLocal = peer.setLocalDescription.bind(peer);
        peer.setLocalDescription = async (desc: RTCSessionDescriptionInit) => {
          // Counterexample: simulate Chromium WebRTC-NoSdpMangleReject rejecting local munged SDP.
          if (desc.sdp?.includes('stereo=1')) {
            throw new DOMException('SDP is modified in a non-acceptable way', 'InvalidModificationError');
          }
          await origSetLocal(desc);
        };
        return peer as unknown as RTCPeerConnection;
      },
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    const authority = {
      requestId: start.requestId,
      sessionId: 'session_stereo_01',
      capability: 's'.repeat(43),
    };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 1,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 1,
      iceServers: ['stun:stun.example.test:3478'],
    });
    await vi.waitFor(() => expect(sentOffers).toHaveLength(1));
    expect(peer.localDescription?.sdp).toBe(rawChromiumSdp);
    expect(sentOffers[0]).toContain('a=fmtp:111 minptime=10;useinbandfec=1;stereo=1');

    // Connect peer, then trigger handover RENEGOTIATE -> offer 2 commits raw SDP locally and sends stereo=1.
    peer.connect();
    socket.receive({
      type: REMOTE_DESKTOP_MSG.RENEGOTIATE,
      ...authority,
    });
    await vi.waitFor(() => expect(sentOffers).toHaveLength(2));
    expect(peer.localDescription?.sdp).toBe(rawChromiumSdp);
    expect(sentOffers[1]).toContain('a=fmtp:111 minptime=10;useinbandfec=1;stereo=1');

    // Complete handover connect, then fail connection -> ICE restart offer 3 commits raw SDP locally and sends stereo=1.
    peer.connect();
    peer.connectionState = 'failed';
    peer.dispatchEvent(new Event('connectionstatechange'));
    await vi.waitFor(() => expect(sentOffers).toHaveLength(3));
    expect(peer.localDescription?.sdp).toBe(rawChromiumSdp);
    expect(sentOffers[2]).toContain('a=fmtp:111 minptime=10;useinbandfec=1;stereo=1');

    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('sets jitterBufferTarget=0 and playoutDelayHint=0 on video receivers while setting only playoutDelayHint=0 on audio receivers without throwing on read-only receivers', async () => {
    let socket!: FakeSocket;
    let peer!: FakePeer;
    const receivers: Array<Record<string, unknown>> = [];
    const client = new RemoteDesktopClient('controlled-jitter', {
      onSnapshot: () => {},
    }, {
      fetchTicket: async () => 'ticket-jitter',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: () => {
        peer = new FakePeer();
        peer.addTransceiver = (() => {
          const receiver: Record<string, unknown> = {};
          receivers.push(receiver);
          return {
            setCodecPreferences: vi.fn(),
            receiver,
          } as unknown as RTCRtpTransceiver;
        }) as FakePeer['addTransceiver'];
        return peer as unknown as RTCPeerConnection;
      },
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      requestId: start.requestId,
      sessionId: 'session_jitter_01',
      capability: 'j'.repeat(43),
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 1,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 0,
      iceServers: [],
    });
    await vi.waitFor(() => expect(receivers).toHaveLength(2));
    // Video transceiver gets both jitterBufferTarget=0 and playoutDelayHint=0.
    expect(receivers[0]!.jitterBufferTarget).toBe(0);
    expect(receivers[0]!.playoutDelayHint).toBe(0);
    // Audio transceiver MUST NOT force jitterBufferTarget=0 (prevents NetEQ/CoreAudio underruns).
    expect(receivers[1]!.jitterBufferTarget).toBeUndefined();
    expect('jitterBufferTarget' in receivers[1]!).toBe(false);
    expect(receivers[1]!.playoutDelayHint).toBe(0);

    // Track event receiver sets jitterBufferTarget=0 on video only; read-only receivers degrade silently.
    const lateVideoReceiver: Record<string, unknown> = {};
    const videoTrack = new EventTarget() as unknown as MediaStreamTrack;
    Object.defineProperty(videoTrack, 'kind', { value: 'video' });
    Object.defineProperty(videoTrack, 'muted', { value: false });
    Object.defineProperty(videoTrack, 'readyState', { value: 'live' });
    peer.dispatchEvent(Object.assign(new Event('track'), {
      track: videoTrack,
      receiver: lateVideoReceiver,
      streams: [{}],
    }));
    expect(lateVideoReceiver.jitterBufferTarget).toBe(0);
    expect(lateVideoReceiver.playoutDelayHint).toBe(0);

    const lateAudioReceiver: Record<string, unknown> = {};
    const audioTrack = new EventTarget() as unknown as MediaStreamTrack;
    Object.defineProperty(audioTrack, 'kind', { value: 'audio' });
    Object.defineProperty(audioTrack, 'muted', { value: false });
    Object.defineProperty(audioTrack, 'readyState', { value: 'live' });
    peer.dispatchEvent(Object.assign(new Event('track'), {
      track: audioTrack,
      receiver: lateAudioReceiver,
      streams: [{}],
    }));
    expect(lateAudioReceiver.jitterBufferTarget).toBeUndefined();
    expect('jitterBufferTarget' in lateAudioReceiver).toBe(false);
    expect(lateAudioReceiver.playoutDelayHint).toBe(0);

    const frozenReceiver = Object.freeze({});
    expect(() => peer.dispatchEvent(Object.assign(new Event('track'), {
      track: audioTrack,
      receiver: frozenReceiver,
      streams: [{}],
    }))).not.toThrow();

    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('isolates video and audio into single-track MediaStreams even when shared event.streams[0] mutates after video ontrack, with fallback for mock tracks', async () => {
    const originalMediaStream = (globalThis as { MediaStream?: unknown }).MediaStream;
    class FakeMediaStream {
      private tracks: MediaStreamTrack[];
      constructor(tracks: MediaStreamTrack[] = []) {
        for (const t of tracks) {
          if (!t || typeof t !== 'object' || !('addEventListener' in t) || !('isolatedNative' in t)) {
            throw new TypeError('Invalid track');
          }
        }
        this.tracks = [...tracks];
      }
      addTrack(track: MediaStreamTrack) {
        this.tracks.push(track);
      }
      getTracks() {
        return [...this.tracks];
      }
      getVideoTracks() {
        return this.tracks.filter((t) => t.kind === 'video');
      }
      getAudioTracks() {
        return this.tracks.filter((t) => t.kind === 'audio');
      }
    }
    (globalThis as { MediaStream?: unknown }).MediaStream = FakeMediaStream;

    try {
      let socket!: FakeSocket;
      let peer!: FakePeer;
      const client = new RemoteDesktopClient('isolated-av-streams', {
        onSnapshot: () => {},
      }, {
        fetchTicket: async () => 'ticket-av-iso',
        createSocket: () => {
          socket = new FakeSocket();
          queueMicrotask(() => socket.open());
          return socket as unknown as WebSocket;
        },
        createPeer: () => {
          peer = new FakePeer();
          return peer as unknown as RTCPeerConnection;
        },
      });

      await client.start();
      const start = JSON.parse(socket.sent[0]!) as { requestId: string };
      socket.receive({
        type: REMOTE_DESKTOP_MSG.AUTHORIZED,
        requestId: start.requestId,
        sessionId: 'session_av_iso_01',
        capability: 'v'.repeat(43),
        expiresAt: Date.now() + 60_000,
        leaseExpiresAt: Date.now() + 15_000,
        daemonGeneration: 1,
        mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
        inputEpoch: 0,
        iceServers: [],
      });
      await vi.waitFor(() => expect(peer).toBeDefined());

      const videoTrack = Object.assign(new EventTarget(), {
        id: 'v-native',
        kind: 'video',
        muted: false,
        readyState: 'live' as MediaStreamTrackState,
        isolatedNative: true,
      }) as unknown as MediaStreamTrack;
      const audioTrack = Object.assign(new EventTarget(), {
        id: 'a-native',
        kind: 'audio',
        muted: true,
        readyState: 'live' as MediaStreamTrackState,
        isolatedNative: true,
      }) as unknown as MediaStreamTrack;

      // Browser delivers video first on shared event.streams[0], then mutates that same MediaStream in place when audio arrives.
      const sharedStream = new FakeMediaStream([videoTrack]);
      peer.dispatchEvent(Object.assign(new Event('track'), {
        track: videoTrack,
        streams: [sharedStream],
      }));
      sharedStream.addTrack(audioTrack);
      peer.dispatchEvent(Object.assign(new Event('track'), {
        track: audioTrack,
        streams: [sharedStream],
      }));

      const snapshotStream = client.current().stream as unknown as FakeMediaStream;
      const snapshotAudioStream = client.current().audioStream as unknown as FakeMediaStream;
      expect(snapshotStream).not.toBe(sharedStream);
      expect(snapshotStream.getVideoTracks()).toEqual([videoTrack]);
      expect(snapshotStream.getAudioTracks()).toEqual([]);
      expect(snapshotAudioStream).not.toBe(sharedStream);
      expect(snapshotAudioStream.getAudioTracks()).toEqual([audioTrack]);
      expect(snapshotAudioStream.getVideoTracks()).toEqual([]);

      // Empty streams[] (no-audio or streamless worker) also creates a valid isolated stream.
      const videoTrack2 = Object.assign(new EventTarget(), {
        id: 'v-native-2',
        kind: 'video',
        muted: false,
        readyState: 'live' as MediaStreamTrackState,
        isolatedNative: true,
      }) as unknown as MediaStreamTrack;
      peer.dispatchEvent(Object.assign(new Event('track'), {
        track: videoTrack2,
        streams: [],
      }));
      const streamlessVideo = client.current().stream as unknown as FakeMediaStream;
      expect(streamlessVideo.getVideoTracks()).toEqual([videoTrack2]);
      expect(streamlessVideo.getAudioTracks()).toEqual([]);

      // Non-native mock track rejected by MediaStream() falls back cleanly to event.streams[0].
      const plainVideoTrack = Object.assign(new EventTarget(), {
        id: 'v-mock',
        kind: 'video',
        muted: false,
        readyState: 'live' as MediaStreamTrackState,
      }) as unknown as MediaStreamTrack;
      const mockFallbackStream = { id: 'mock-fallback-stream' } as unknown as MediaStream;
      peer.dispatchEvent(Object.assign(new Event('track'), {
        track: plainVideoTrack,
        streams: [mockFallbackStream],
      }));
      expect(client.current().stream).toBe(mockFallbackStream);

      client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    } finally {
      (globalThis as { MediaStream?: unknown }).MediaStream = originalMediaStream;
    }
  });

  it('dispatches idle leading-edge pointerMove at 0ms, coalesces bursts cleanly, and flushes/orders button, click, and wheel events', async () => {
    let socket!: FakeSocket;
    let peer!: FakePeer;
    let now = 1_000;
    const animationFrames: FrameRequestCallback[] = [];
    const client = new RemoteDesktopClient('controlled-lead', {
      onSnapshot: () => {},
    }, {
      fetchTicket: async () => 'ticket-lead',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
      now: () => now,
      requestAnimationFrame: (callback) => {
        animationFrames.push(callback);
        return animationFrames.length;
      },
      cancelAnimationFrame: () => {},
    });

    await client.start();
    const start = JSON.parse(socket.sent[0]!) as { requestId: string };
    const authority = {
      requestId: start.requestId,
      sessionId: 'session_lead_001',
      capability: 'l'.repeat(43),
    };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      expiresAt: 60_000,
      leaseExpiresAt: 15_000,
      daemonGeneration: 1,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: [],
    });
    await vi.waitFor(() => expect(peer).toBeDefined());
    const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
    const keyboard = peer.channels.get(REMOTE_DESKTOP_CHANNEL.KEYBOARD)!;
    const pointer = peer.channels.get(REMOTE_DESKTOP_CHANNEL.POINTER)!;
    control.open();
    keyboard.open();
    pointer.open();
    const readyStatus = {
      type: REMOTE_DESKTOP_MSG.STATUS,
      requestId: start.requestId,
      sessionId: 'session_lead_001',
      capability: 'l'.repeat(43),
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      selectedDisplayId: 'display_initial1',
      layoutRevision: 1,
      inputEnabled: true,
      viewerCount: 1,
      controllerCount: 1,
    } as const;
    control.receive({
      type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: 'session_lead_001',
      sequence: 1,
      layoutRevision: 1,
      displays: [{ id: 'display_initial1', label: 'DISPLAY1', primary: true, available: true, width: 1920, height: 1080, dpiScale: 1, rotation: 0 }],
      selectedDisplayId: 'display_initial1',
    });
    socket.receive(readyStatus);
    peer.connect();
    await vi.waitFor(() => expect(client.acknowledgePresentedFrame(1920, 1080)).toBe(true));
    socket.receive(readyStatus);
    await vi.waitFor(() => expect(client.current().inputEnabled).toBe(true));

    // 1. Idle move fires IMMEDIATELY before any rAF callback runs (0ms leading-edge)
    client.pointerMove(0.15, 0.25);
    expect(pointer.sent).toHaveLength(1);
    expect(JSON.parse(pointer.sent[0]!)).toMatchObject({ kind: REMOTE_DESKTOP_POINTER_KIND.MOVE, x: 0.15, y: 0.25 });
    expect(animationFrames).toHaveLength(1);

    // 2. 1000Hz same-frame burst coalesces into single trailing frame preserving exact final resting point
    for (let i = 1; i <= 15; i += 1) {
      now += 1;
      client.pointerMove((20 + i) / 100, (30 + i) / 100);
    }
    expect(pointer.sent).toHaveLength(1);
    expect(animationFrames).toHaveLength(1);
    now += 16;
    animationFrames[0]!(now);
    expect(pointer.sent).toHaveLength(2);
    expect(JSON.parse(pointer.sent[1]!)).toMatchObject({ kind: REMOTE_DESKTOP_POINTER_KIND.MOVE, x: 0.35, y: 0.45 });
    // Trailing send keeps a 1-frame coalescing window open; one quiet frame returns to idle
    expect(animationFrames).toHaveLength(2);
    now += 16;
    animationFrames[1]!(now);
    expect(animationFrames).toHaveLength(2);

    // 3. Continuous multi-frame 125Hz stream (+5ms / +7ms within each 16ms frame) emits at most 1 fast MOVE per frame
    const baselineFast = pointer.sent.length;
    const perFrameFastCounts: number[] = [];
    for (let frame = 0; frame < 60; frame += 1) {
      const beforeFrame = pointer.sent.length;
      now += 5;
      client.pointerMove(0.1 + frame * 0.01, 0.2);
      now += 2;
      client.pointerMove(0.15 + frame * 0.01, 0.25);
      now += 9;
      if (animationFrames.length > 0 && frame * 16 + 16 > 0) {
        const lastIdx = animationFrames.length - 1;
        // Simulate vsync rAF tick at end of each 16ms frame
        animationFrames[lastIdx]!(now);
      }
      perFrameFastCounts.push(pointer.sent.length - beforeFrame);
    }
    // Frame 0 can emit leading + trailing (at t=5ms and t=16ms), OR trailing boundary; every subsequent frame emits <= 1
    for (let frame = 1; frame < perFrameFastCounts.length; frame += 1) {
      expect(perFrameFastCounts[frame]).toBeLessThanOrEqual(1);
    }
    expect(pointer.sent.length - baselineFast).toBeLessThanOrEqual(62);
    // Quiet frame returns to idle without spinning further rAFs
    const rAFCountAtStop = animationFrames.length;
    now += 16;
    animationFrames[rAFCountAtStop - 1]!(now);
    expect(animationFrames).toHaveLength(rAFCountAtStop);

    // 4. Pending queued move without coords on wheel flushes MOVE before WHEEL; button WITH coords drops stale queued move
    now += 16;
    client.pointerMove(0.4, 0.4); // leading
    client.pointerMove(0.5, 0.5); // queued
    expect(client.wheel(0, 120)).toBe(true);
    const tailTwo = pointer.sent.slice(-2).map((raw) => JSON.parse(raw) as { kind: string; x?: number; y?: number });
    expect(tailTwo[0]).toMatchObject({ kind: REMOTE_DESKTOP_POINTER_KIND.MOVE, x: 0.5, y: 0.5 });
    expect(tailTwo[1]).toMatchObject({ kind: REMOTE_DESKTOP_POINTER_KIND.WHEEL });

    // Queue stale move (0.6, 0.6) then click at (0.88, 0.92); trailing rAF must NOT revert to (0.6, 0.6)
    client.pointerMove(0.6, 0.6);
    expect(client.pointerButton('left', true, 0.88, 0.92)).toBe(true);
    const pointerCountBeforeRaf = pointer.sent.length;
    now += 16;
    animationFrames.at(-1)!(now);
    expect(pointer.sent).toHaveLength(pointerCountBeforeRaf);

    // 5. Swallowed rAF after two moves then stop delivers final coords via independent 40ms fallback timer
    vi.useFakeTimers();
    try {
      now += 100;
      client.pointerMove(0.22, 0.33); // idle leading at t=0
      now += 1;
      client.pointerMove(0.85, 0.92); // final resting move at t=1, then user stops & rAF never fires
      const controlBeforeFallback = control.sent.length;
      const fastBeforeFallback = pointer.sent.length;
      now += 40;
      vi.advanceTimersByTime(45);
      expect(control.sent.length).toBeGreaterThan(controlBeforeFallback);
      expect(JSON.parse(control.sent.at(-1)!)).toMatchObject({ kind: REMOTE_DESKTOP_POINTER_KIND.MOVE, x: 0.85, y: 0.92 });
      expect(pointer.sent.length).toBeGreaterThan(fastBeforeFallback);
      expect(JSON.parse(pointer.sent.at(-1)!)).toMatchObject({ kind: REMOTE_DESKTOP_POINTER_KIND.MOVE, x: 0.85, y: 0.92 });

      // 6. Short backpressure during trailing rAF (< 40ms) retains pending coords;
      // bufferedamountlow drains it AND keeps a 1-frame window so a same-frame t=25 move waits for t=32 rAF!
      now += 100;
      client.pointerMove(0.11, 0.22); // t=0 leading + reliable mirror
      now += 1;
      client.pointerMove(0.77, 0.66); // t=1 queued final position
      pointer.bufferedAmount = 1_000_000; // backpressure!
      now += 15; // t=16 < 40ms reliable interval
      animationFrames.at(-1)!(now);
      expect(JSON.parse(pointer.sent.at(-1)!)).toMatchObject({ x: 0.11, y: 0.22 });
      expect(JSON.parse(control.sent.at(-1)!)).toMatchObject({ x: 0.11, y: 0.22 });
      // Drain backpressure at t=24 -> bufferedamountlow sends retained (0.77, 0.66) and arms next frame window
      pointer.bufferedAmount = 0;
      now += 8; // t=24
      pointer.dispatchEvent(new Event('bufferedamountlow'));
      expect(JSON.parse(pointer.sent.at(-1)!)).toMatchObject({ kind: REMOTE_DESKTOP_POINTER_KIND.MOVE, x: 0.77, y: 0.66 });
      const sentAfterLow = pointer.sent.length;
      // Same-frame move at t=25 MUST coalesce into the armed frame and flush only on t=32 rAF (never [0, 24, 25])
      now += 1; // t=25
      client.pointerMove(0.88, 0.44);
      expect(pointer.sent).toHaveLength(sentAfterLow);
      now += 7; // t=32
      animationFrames.at(-1)!(now);
      expect(pointer.sent).toHaveLength(sentAfterLow + 1);
      expect(JSON.parse(pointer.sent.at(-1)!)).toMatchObject({ kind: REMOTE_DESKTOP_POINTER_KIND.MOVE, x: 0.88, y: 0.44 });
      // Quiet frame clears idle
      now += 16;
      animationFrames.at(-1)!(now);

      // 7. Persistent backpressure across 40ms without bufferedamountlow still delivers final coords via reliable 40ms fallback
      now += 100;
      client.pointerMove(0.31, 0.41); // leading + reliable mirror
      now += 1;
      client.pointerMove(0.91, 0.81); // queued final position
      pointer.bufferedAmount = 1_000_000;
      now += 15;
      animationFrames.at(-1)!(now);
      now += 30;
      vi.advanceTimersByTime(35);
      expect(JSON.parse(control.sent.at(-1)!)).toMatchObject({ kind: REMOTE_DESKTOP_POINTER_KIND.MOVE, x: 0.91, y: 0.81 });
      pointer.bufferedAmount = 0;
      // Settle quiet frame back to idle
      now += 16;
      animationFrames.at(-1)!(now);

      // 8. Dual-channel sustained congestion for 1 full second uses bounded exponential backoff (no 1ms spin!) and recovers cleanly on control bufferedamountlow
      const timerSpy = vi.spyOn(globalThis, 'setTimeout');
      now += 100;
      client.pointerMove(0.15, 0.15); // t=0 leading + reliable mirror succeeds
      timerSpy.mockClear();
      control.bufferedAmount = 1_000_000;
      pointer.bufferedAmount = 1_000_000;
      now += 1;
      client.pointerMove(0.65, 0.75); // t=1 move then user stops
      // Simulate time advancing 1024ms step by step while both channels stay blocked
      for (let elapsed = 0; elapsed < 1024; elapsed += 16) {
        now += 16;
        vi.advanceTimersByTime(16);
      }
      // Exponential backoff (40, 80, 160, 320...) keeps timer scheduling to <= 8 attempts over 1024ms (never ~985 1ms retries)
      expect(timerSpy.mock.calls.length).toBeLessThanOrEqual(8);
      timerSpy.mockRestore();
      // When control channel drains later and fires bufferedamountlow, the retained final coords deliver reliably
      control.bufferedAmount = 0;
      now += 400;
      control.dispatchEvent(new Event('bufferedamountlow'));
      expect(JSON.parse(control.sent.at(-1)!)).toMatchObject({ kind: REMOTE_DESKTOP_POINTER_KIND.MOVE, x: 0.65, y: 0.75 });
      pointer.bufferedAmount = 0;

      // 9. Losing control clears pending undelivered coords so a stale fallback timer cannot send later
      now += 100;
      client.pointerMove(0.44, 0.44);
      now += 1;
      client.pointerMove(0.99, 0.99);
      client.setMode(REMOTE_DESKTOP_ACCESS_MODE.VIEW);
      const fastAfterView = pointer.sent.length;
      const controlAfterView = control.sent.length;
      now += 50;
      vi.advanceTimersByTime(50);
      expect(pointer.sent).toHaveLength(fastAfterView);
      expect(control.sent).toHaveLength(controlAfterView);
    } finally {
      vi.useRealTimers();
    }

    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('throttles peer.getStats polling while hidden, resumes immediately on visibility return, and deduplicates unchanged snapshots', async () => {
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    let socket!: FakeSocket;
    let peer!: FakePeer;
    let now = 1_000;
    let visible = true;
    const snapshots: Array<ReturnType<RemoteDesktopClient['current']>> = [];
    const client = new RemoteDesktopClient('controlled-hidden-stats', {
      onSnapshot: (snapshot) => snapshots.push({ ...snapshot }),
    }, {
      fetchTicket: async () => 'ticket-hidden',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: () => {
        peer = new FakePeer();
        peer.stats = [{
          type: 'inbound-rtp',
          kind: 'video',
          bytesReceived: 1_000,
          timestamp: now,
          frameWidth: 1920,
          frameHeight: 1080,
          framesPerSecond: 60,
          framesDropped: 0,
        }];
        return peer as unknown as RTCPeerConnection;
      },
      now: () => now,
      isDocumentVisible: () => visible,
    });
    const getStatsSpy = vi.spyOn(FakePeer.prototype, 'getStats');

    try {
      await client.start();
      const start = JSON.parse(socket.sent[0]!) as { requestId: string };
      socket.receive({
        type: REMOTE_DESKTOP_MSG.AUTHORIZED,
        requestId: start.requestId,
        sessionId: 'session_hidden_01',
        capability: 'h'.repeat(43),
        expiresAt: 60_000,
        leaseExpiresAt: 15_000,
        daemonGeneration: 1,
        mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
        inputEpoch: 0,
        iceServers: [],
      });
      await vi.waitFor(() => expect(peer).toBeDefined());
      peer.connect();
      const statsTick = intervalSpy.mock.calls.find((call) => call[1] === 1_000)?.[0] as (() => void);
      expect(statsTick).toBeTypeOf('function');
      await vi.waitFor(() => expect(client.current().quality?.fps).toBe(60));
      getStatsSpy.mockClear();

      // Duplicate no-op publish when stats & clock are identical skips extra onSnapshot calls
      const snapCountBeforeNoop = snapshots.length;
      statsTick();
      await Promise.resolve();
      await Promise.resolve();
      expect(getStatsSpy).toHaveBeenCalledTimes(1);
      expect(snapshots.length).toBe(snapCountBeforeNoop);

      // Hide document: transition tick polls once to clear foreground watchdog, then skips < 5s ticks
      visible = false;
      now += 1_000;
      statsTick();
      await Promise.resolve();
      expect(getStatsSpy).toHaveBeenCalledTimes(2);

      now += 1_000;
      statsTick();
      now += 1_000;
      statsTick();
      now += 1_000;
      statsTick();
      expect(getStatsSpy).toHaveBeenCalledTimes(2);

      // At >= 5s hidden interval it samples once
      now += 2_000;
      statsTick();
      await Promise.resolve();
      expect(getStatsSpy).toHaveBeenCalledTimes(3);

      // Visibility returns -> polls immediately without waiting for next 5s window
      visible = true;
      now += 200;
      statsTick();
      await Promise.resolve();
      expect(getStatsSpy).toHaveBeenCalledTimes(4);

      client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    } finally {
      getStatsSpy.mockRestore();
      intervalSpy.mockRestore();
    }
  });

  it('pre-gathers ICE candidates (with fallback), caches RTCRtpReceiver capabilities safely, flushes HELLO before preferences, and records connectTimings', async () => {
    clearRemoteDesktopBrowserDiagnostics('fast-connect-mac');
    clearRemoteDesktopBrowserDiagnostics('fast-connect-mac-2');

    // 1. Verify iceCandidatePoolSize: 2 is passed and falls back cleanly if a browser/mock rejects it.
    const seenConfigs: RTCConfiguration[] = [];
    let rejectPooled = true;
    let socket!: FakeSocket;
    let peer!: FakePeer;
    let lastSnapshot: ReturnType<RemoteDesktopClient['current']> | null = null;

    const getCapabilities1 = vi.fn((kind: string) => ({
      codecs: kind === 'video'
        ? [videoCodec('video/VP8'), videoCodec('video/H264')]
        : [{ mimeType: 'audio/opus', clockRate: 48_000, channels: 2 }],
      headerExtensions: [],
    }));
    vi.stubGlobal('RTCRtpReceiver', { getCapabilities: getCapabilities1 });

    try {
      const client1 = new RemoteDesktopClient('fast-connect-mac', {
        onSnapshot: (snap) => { lastSnapshot = snap; },
      }, {
        fetchTicket: async () => 'ticket-fast-1',
        createSocket: () => {
          socket = new FakeSocket();
          queueMicrotask(() => socket.open());
          return socket as unknown as WebSocket;
        },
        createPeer: (config) => {
          seenConfigs.push(config);
          if (rejectPooled && 'iceCandidatePoolSize' in config) {
            throw new TypeError('iceCandidatePoolSize not supported');
          }
          peer = new FakePeer();
          return peer as unknown as RTCPeerConnection;
        },
      });

      await client1.start();
      // Capabilities pre-warmed once per kind during start()
      expect(getCapabilities1).toHaveBeenCalledTimes(2);
      expect(getCapabilities1).toHaveBeenCalledWith('video');
      expect(getCapabilities1).toHaveBeenCalledWith('audio');

      const startMsg1 = JSON.parse(socket.sent[0]!) as { requestId: string };
      const auth1 = {
        requestId: startMsg1.requestId,
        sessionId: 'session_fast_0001',
        capability: 'c'.repeat(43),
      };
      socket.receive({
        type: REMOTE_DESKTOP_MSG.AUTHORIZED,
        ...auth1,
        expiresAt: Date.now() + 60_000,
        leaseExpiresAt: Date.now() + 15_000,
        daemonGeneration: 1,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        iceServers: ['stun:stun.example.test:3478'],
      });
      await vi.waitFor(() => expect(peer).toBeDefined());

      // First attempt tried iceCandidatePoolSize: 2, caught TypeError, retried without it.
      expect(seenConfigs).toHaveLength(2);
      expect(seenConfigs[0]).toMatchObject({ bundlePolicy: 'max-bundle', iceCandidatePoolSize: 2 });
      expect(seenConfigs[1]).toEqual({
        iceServers: [{ urls: 'stun:stun.example.test:3478' }],
        bundlePolicy: 'max-bundle',
      });
      // preparePeer reused WeakMap cache instead of re-calling getCapabilities1
      expect(getCapabilities1).toHaveBeenCalledTimes(2);

      // Control channel open sends HELLO synchronously BEFORE preference sync messages.
      expect(client1.setQualityPreference({
        maxHeight: 1080,
        maxFps: 30,
        maxBitrateBps: 6_000_000,
        priority: 'framerate',
      })).toBe(true);
      client1.setClipboardSync(true);
      client1.setAudioEnabled(true);
      const controlChannel = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
      controlChannel.open();
      expect(controlChannel.sent.length).toBeGreaterThanOrEqual(2);
      const controlMsgs = controlChannel.sent.map((raw) => JSON.parse(raw) as { type: string; kind?: string });
      expect(controlMsgs[0]!.type).toBe(REMOTE_DESKTOP_DATA_MSG.CONTROL);
      expect(controlMsgs[0]!.kind).toBe(REMOTE_DESKTOP_CONTROL_KIND.HELLO);
      expect(controlMsgs.slice(1).map((m) => m.kind)).toContain(REMOTE_DESKTOP_CONTROL_KIND.SET_AUDIO);

      // Wait for OFFER so awaitingAnswer is armed, then Answer -> ICE connect -> open remaining channels + STATUS + DISPLAY_TOPOLOGY -> presented frame.
      await vi.waitFor(() => expect(socket.sent.map((raw) => JSON.parse(raw).type)).toContain(REMOTE_DESKTOP_MSG.OFFER));
      socket.receive({
        type: REMOTE_DESKTOP_MSG.ANSWER,
        ...auth1,
        sdp: 'v=0\r\n',
      });
      await vi.waitFor(() => expect(peer.remoteDescription?.sdp).toBe('v=0\r\n'));
      peer.connect();
      peer.channels.get(REMOTE_DESKTOP_CHANNEL.KEYBOARD)?.open();
      peer.channels.get(REMOTE_DESKTOP_CHANNEL.POINTER)?.open();
      controlChannel.receive({
        type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
        protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
        sessionId: 'session_fast_0001',
        sequence: 1,
        layoutRevision: 1,
        displays: [{
          id: 'display_fast_001',
          label: 'DISPLAY1',
          primary: true,
          available: true,
          width: 1920,
          height: 1080,
          dpiScale: 1,
          rotation: 0,
        }],
        selectedDisplayId: 'display_fast_001',
      });
      socket.receive({
        type: REMOTE_DESKTOP_MSG.STATUS,
        ...auth1,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        state: REMOTE_DESKTOP_STATE.DIRECT,
        route: 'direct',
        selectedDisplayId: 'display_fast_001',
        layoutRevision: 1,
        inputEnabled: true,
        viewerCount: 1,
        controllerCount: 1,
      });
      expect(client1.acknowledgePresentedFrame(1920, 1080)).toBe(true);

      const timings = lastSnapshot?.connectTimings;
      expect(timings).toBeDefined();
      expect(typeof timings?.wsConnectedMs).toBe('number');
      expect(typeof timings?.authorizedMs).toBe('number');
      expect(typeof timings?.offerCreatedMs).toBe('number');
      expect(typeof timings?.answerMs).toBe('number');
      expect(typeof timings?.iceConnectedMs).toBe('number');
      expect(typeof timings?.topologyMs).toBe('number');
      expect(typeof timings?.firstFrameMs).toBe('number');
      expect(timings!.topologyMs!).toBeGreaterThanOrEqual(0);
      expect(timings!.firstFrameMs!).toBeGreaterThanOrEqual(0);

      const diags = readRemoteDesktopBrowserDiagnostics('fast-connect-mac');
      const frameDiag = diags.find((d) => d.type === REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.VIDEO_FRAME);
      expect(frameDiag).toBeDefined();
      expect(frameDiag?.topologyMs).toBe(timings?.topologyMs);
      expect(frameDiag?.firstFrameMs).toBe(timings?.firstFrameMs);
      expect(JSON.stringify(diags)).not.toMatch(/candidate|capability|sdp|pixel/i);

      client1.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);

      // 2. Second client with pooled peer succeeds on first try; swapping RTCRtpReceiver invalidates cache cleanly.
      rejectPooled = false;
      seenConfigs.length = 0;
      const getCapabilities2 = vi.fn((kind: string) => ({
        codecs: kind === 'video' ? [videoCodec('video/VP8')] : [],
        headerExtensions: [],
      }));
      vi.stubGlobal('RTCRtpReceiver', { getCapabilities: getCapabilities2 });

      const client2 = new RemoteDesktopClient('fast-connect-mac-2', {
        onSnapshot: () => {},
      }, {
        fetchTicket: async () => 'ticket-fast-2',
        createSocket: () => {
          socket = new FakeSocket();
          queueMicrotask(() => socket.open());
          return socket as unknown as WebSocket;
        },
        createPeer: (config) => {
          seenConfigs.push(config);
          peer = new FakePeer();
          return peer as unknown as RTCPeerConnection;
        },
      });
      await client2.start();
      expect(getCapabilities2).toHaveBeenCalledTimes(2);
      const startMsg2 = JSON.parse(socket.sent[0]!) as { requestId: string };
      socket.receive({
        type: REMOTE_DESKTOP_MSG.AUTHORIZED,
        requestId: startMsg2.requestId,
        sessionId: 'session_fast_0002',
        capability: 'd'.repeat(43),
        expiresAt: Date.now() + 60_000,
        leaseExpiresAt: Date.now() + 15_000,
        daemonGeneration: 1,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        iceServers: [],
      });
      await vi.waitFor(() => expect(seenConfigs).toHaveLength(1));
      expect(seenConfigs[0]).toMatchObject({ bundlePolicy: 'max-bundle', iceCandidatePoolSize: 2 });
      expect(getCapabilities2).toHaveBeenCalledTimes(2);
      client2.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    } finally {
      vi.unstubAllGlobals();
      clearRemoteDesktopBrowserDiagnostics('fast-connect-mac');
      clearRemoteDesktopBrowserDiagnostics('fast-connect-mac-2');
    }
  });

  it('records firstFrameMs on first valid presented frame before channels/topology are ready and preserves it across subsequent FRAME_PRESENTED acks', async () => {
    clearRemoteDesktopBrowserDiagnostics('first-frame-mac');
    let now = 10_000;
    let socket!: FakeSocket;
    let peer!: FakePeer;
    let lastSnapshot: ReturnType<RemoteDesktopClient['current']> | null = null;

    const client = new RemoteDesktopClient('first-frame-mac', {
      onSnapshot: (snap) => { lastSnapshot = snap; },
    }, {
      now: () => now,
      fetchTicket: async () => 'ticket-first-frame',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
    });

    try {
      await client.start();
      now = 10_050;
      const startMsg = JSON.parse(socket.sent[0]!) as { requestId: string };
      const auth = {
        requestId: startMsg.requestId,
        sessionId: 'session_frame_0001',
        capability: 'f'.repeat(43),
      };
      socket.receive({
        type: REMOTE_DESKTOP_MSG.AUTHORIZED,
        ...auth,
        expiresAt: now + 60_000,
        leaseExpiresAt: now + 15_000,
        daemonGeneration: 1,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        iceServers: [],
      });
      await vi.waitFor(() => expect(peer).toBeDefined());

      // Stale streamGeneration callback (0 !== current 1) must be ignored.
      expect(client.noteFirstFramePresented(1920, 1080, 0)).toBe(false);
      expect(lastSnapshot?.connectTimings?.firstFrameMs).toBeUndefined();

      // Zero/non-positive dimensions must NEVER lock firstFrameMs.
      expect(client.noteFirstFramePresented(0, 0, 1)).toBe(false);
      expect(client.noteFirstFramePresented(1920, 0, 1)).toBe(false);
      expect(client.noteFirstFramePresented(0, 1080, 1)).toBe(false);
      expect(lastSnapshot?.connectTimings?.firstFrameMs).toBeUndefined();

      // First valid painted frame arrives at t=10_180 BEFORE any DataChannel is open or DISPLAY_TOPOLOGY arrives!
      now = 10_180;
      expect(client.noteFirstFramePresented(1920, 1080, 1)).toBe(true);
      expect(lastSnapshot?.connectTimings?.firstFrameMs).toBe(180);

      // Later at t=10_650 when channels + topology + STATUS become ready, acknowledgePresentedFrame succeeds
      // WITHOUT overwriting the earlier 180ms firstFrameMs or emitting duplicate VIDEO_FRAME events.
      now = 10_650;
      await vi.waitFor(() => expect(socket.sent.map((raw) => JSON.parse(raw).type)).toContain(REMOTE_DESKTOP_MSG.OFFER));
      socket.receive({ type: REMOTE_DESKTOP_MSG.ANSWER, ...auth, sdp: 'v=0\r\n' });
      await vi.waitFor(() => expect(peer.remoteDescription?.sdp).toBe('v=0\r\n'));
      peer.connect();
      peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)?.open();
      peer.channels.get(REMOTE_DESKTOP_CHANNEL.KEYBOARD)?.open();
      peer.channels.get(REMOTE_DESKTOP_CHANNEL.POINTER)?.open();
      peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)?.receive({
        type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
        protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
        sessionId: 'session_frame_0001',
        sequence: 1,
        layoutRevision: 1,
        displays: [{
          id: 'display_frame_01',
          label: 'DISPLAY1',
          primary: true,
          available: true,
          width: 1920,
          height: 1080,
          dpiScale: 1,
          rotation: 0,
        }],
        selectedDisplayId: 'display_frame_01',
      });
      socket.receive({
        type: REMOTE_DESKTOP_MSG.STATUS,
        ...auth,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        state: REMOTE_DESKTOP_STATE.DIRECT,
        route: 'direct',
        selectedDisplayId: 'display_frame_01',
        layoutRevision: 1,
        inputEnabled: true,
        viewerCount: 1,
        controllerCount: 1,
      });

      // Static-frame deadlock fix: DISPLAY_TOPOLOGY auto-emitted FRAME_PRESENTED using the
      // already-presented first frame from this streamGeneration, so inputEnabled is already true
      // and a redundant acknowledgePresentedFrame call returns false without overwriting firstFrameMs.
      const framePresentedMsgs = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!.sent
        .map((raw) => JSON.parse(raw))
        .filter((msg) => msg.kind === REMOTE_DESKTOP_CONTROL_KIND.FRAME_PRESENTED);
      expect(framePresentedMsgs).toHaveLength(1);
      expect(framePresentedMsgs[0]).toMatchObject({ displayId: 'display_frame_01', frameWidth: 1920, frameHeight: 1080 });
      expect(lastSnapshot?.inputEnabled).toBe(true);
      expect(client.acknowledgePresentedFrame(1920, 1080)).toBe(false);
      expect(client.noteFirstFramePresented(1920, 1080, 1)).toBe(false);
      expect(lastSnapshot?.connectTimings?.firstFrameMs).toBe(180);

      const frameDiags = readRemoteDesktopBrowserDiagnostics('first-frame-mac')
        .filter((d) => d.type === REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.VIDEO_FRAME);
      expect(frameDiags).toHaveLength(1);
      expect(frameDiags[0]?.firstFrameMs).toBe(180);

      // Stopped client ignores late frame callbacks.
      client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
      now = 10_900;
      expect(client.noteFirstFramePresented(1920, 1080, 1)).toBe(false);
    } finally {
      clearRemoteDesktopBrowserDiagnostics('first-frame-mac');
    }
  });

  it('handles ICE_SERVERS_UPDATE by calling peer.setConfiguration, tightening expiry, updating cap, and triggering restartIce only when requested', async () => {
    clearRemoteDesktopBrowserDiagnostics('ice-update-mac');
    let now = 20_000;
    let socket!: FakeSocket;
    let peer!: FakePeer;
    let lastSnapshot: ReturnType<RemoteDesktopClient['current']> | null = null;

    const client = new RemoteDesktopClient('ice-update-mac', {
      onSnapshot: (snap) => { lastSnapshot = snap; },
    }, {
      now: () => now,
      fetchTicket: async () => 'ticket-ice-update',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
    });

    try {
      await client.start();
      const startMsg = JSON.parse(socket.sent[0]!) as { requestId: string };
      const auth = {
        requestId: startMsg.requestId,
        sessionId: 'session_ice_upd_0001',
        capability: 'g'.repeat(43),
      };
      socket.receive({
        type: REMOTE_DESKTOP_MSG.AUTHORIZED,
        ...auth,
        expiresAt: 120_000,
        leaseExpiresAt: 60_000,
        daemonGeneration: 1,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        iceServers: ['stun:stun.example.test:3478'],
        serverTime: now,
      });
      await vi.waitFor(() => expect(peer).toBeDefined());
      await vi.waitFor(() => expect(socket.sent.map((raw) => JSON.parse(raw).type)).toContain(REMOTE_DESKTOP_MSG.OFFER));
      socket.receive({ type: REMOTE_DESKTOP_MSG.ANSWER, ...auth, sdp: 'v=0\r\n' });
      await vi.waitFor(() => expect(peer.remoteDescription?.sdp).toBe('v=0\r\n'));
      peer.connect();
      const offersBeforeUpdate = peer.offerOptions.length;

      // Mismatched capability or sessionId must be ignored.
      socket.receive({
        type: REMOTE_DESKTOP_MSG.ICE_SERVERS_UPDATE,
        requestId: auth.requestId,
        sessionId: auth.sessionId,
        capability: 'x'.repeat(43),
        iceServers: ['stun:ignored.example.test:3478'],
        restartIce: true,
      });
      expect(peer.configurationUpdates).toHaveLength(0);
      expect(peer.offerOptions).toHaveLength(offersBeforeUpdate);

      // Update without restartIce: updates peer configuration and bitrate cap without restarting ICE.
      socket.receive({
        type: REMOTE_DESKTOP_MSG.ICE_SERVERS_UPDATE,
        requestId: auth.requestId,
        sessionId: auth.sessionId,
        capability: auth.capability,
        iceServers: [
          'stun:stun.example.test:3478',
          { urls: ['turn:new-relay.example.test:3478?transport=udp'], username: 'u1', credential: 'p1' },
        ],
        restartIce: false,
        relayBitrateCapBps: 2_500_000,
        expiresAt: 90_000,
        serverTime: now,
      });
      expect(peer.configurationUpdates).toHaveLength(1);
      expect(peer.configurationUpdates[0]).toEqual({
        bundlePolicy: 'max-bundle',
        iceCandidatePoolSize: 2,
        iceServers: [
          { urls: 'stun:stun.example.test:3478' },
          { urls: ['turn:new-relay.example.test:3478?transport=udp'], username: 'u1', credential: 'p1' },
        ],
      });
      expect(peer.offerOptions).toHaveLength(offersBeforeUpdate);
      expect(lastSnapshot?.relayBitrateCapBps).toBe(2_500_000);

      // Update with restartIce: true calls createOffer({ iceRestart: true }) and publishes reconnecting state cleanly.
      socket.receive({
        type: REMOTE_DESKTOP_MSG.ICE_SERVERS_UPDATE,
        requestId: auth.requestId,
        sessionId: auth.sessionId,
        capability: auth.capability,
        iceServers: [
          { urls: ['turn:restarted.example.test:3478?transport=tcp'], username: 'u2', credential: 'p2' },
        ],
        restartIce: true,
        expiresAt: 150_000, // Never expands past tightened 90_000
        serverTime: now,
      });
      expect(peer.configurationUpdates).toHaveLength(2);
      await vi.waitFor(() => expect(peer.offerOptions).toHaveLength(offersBeforeUpdate + 1));
      expect(peer.offerOptions.at(-1)).toEqual({ iceRestart: true });
      expect(lastSnapshot?.reconnectCount).toBe(1);

      // If setConfiguration throws while restartIce is requested, client transitions cleanly to failed error state.
      peer.setConfiguration = () => {
        throw new DOMException('cannot apply updated iceServers', 'OperationError');
      };
      socket.receive({
        type: REMOTE_DESKTOP_MSG.ICE_SERVERS_UPDATE,
        requestId: auth.requestId,
        sessionId: auth.sessionId,
        capability: auth.capability,
        iceServers: ['stun:broken.example.test:3478'],
        restartIce: true,
      });
      expect(lastSnapshot?.state).toBe(REMOTE_DESKTOP_STATE.FAILED);
      expect(lastSnapshot?.error).toBe(REMOTE_DESKTOP_TERMINAL_REASON.PEER_FAILED);

      client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    } finally {
      clearRemoteDesktopBrowserDiagnostics('ice-update-mac');
    }
  });

  it('preserves fallback peer config without iceCandidatePoolSize across ICE_SERVERS_UPDATE and RESUMED, and avoids concurrent offers while coalescing restarts cleanly', async () => {
    clearRemoteDesktopBrowserDiagnostics('ice-coalesce-mac');
    let socket!: FakeSocket;
    let peer!: FakePeer;
    let lastSnapshot: ReturnType<RemoteDesktopClient['current']> | null = null;
    let createPeerAttempt = 0;

    const client = new RemoteDesktopClient('ice-coalesce-mac', {
      onSnapshot: (snap) => { lastSnapshot = snap; },
    }, {
      fetchTicket: async () => 'ticket-ice-coalesce',
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        createPeerAttempt += 1;
        if (createPeerAttempt === 1 && configuration.iceCandidatePoolSize !== undefined) {
          throw new DOMException('pool unsupported', 'NotSupportedError');
        }
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
    });

    try {
      await client.start();
      const startMsg = JSON.parse(socket.sent[0]!) as { requestId: string };
      const auth = {
        requestId: startMsg.requestId,
        sessionId: 'session_ice_coalesce',
        capability: 'h'.repeat(43),
      };
      socket.receive({
        type: REMOTE_DESKTOP_MSG.AUTHORIZED,
        ...auth,
        expiresAt: Date.now() + 120_000,
        leaseExpiresAt: Date.now() + 60_000,
        daemonGeneration: 1,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        iceServers: ['stun:stun.example.test:3478'],
        serverTime: Date.now(),
      });
      await vi.waitFor(() => expect(peer).toBeDefined());
      await vi.waitFor(() => expect(socket.sent.map((raw) => JSON.parse(raw).type)).toContain(REMOTE_DESKTOP_MSG.OFFER));
      expect(peer.offerOptions).toHaveLength(1);

      // Delay ANSWER #1: ICE_SERVERS_UPDATE(restartIce: true) during initial negotiation MUST NOT send a colliding Offer.
      socket.receive({
        type: REMOTE_DESKTOP_MSG.ICE_SERVERS_UPDATE,
        ...auth,
        iceServers: ['stun:init-update.example.test:3478'],
        restartIce: true,
      });
      expect(peer.configurationUpdates).toHaveLength(1);
      expect(peer.configurationUpdates[0]).toEqual({
        bundlePolicy: 'max-bundle',
        iceServers: [{ urls: 'stun:init-update.example.test:3478' }],
      });
      expect(peer.offerOptions).toHaveLength(1);

      // Deliver ANSWER #1: triggers the deferred ICE restart cleanly once signalingState becomes stable.
      socket.receive({ type: REMOTE_DESKTOP_MSG.ANSWER, ...auth, sdp: 'v=0\r\n' });
      const countOffersSent = () => socket.sent.filter((raw) => JSON.parse(raw).type === REMOTE_DESKTOP_MSG.OFFER).length;
      await vi.waitFor(() => expect(countOffersSent()).toBe(2));
      expect(peer.offerOptions).toHaveLength(2);
      expect(peer.offerOptions[1]).toEqual({ iceRestart: true });

      // Answer #2 arrives while connected, keeping connectionState === 'connected' throughout.
      peer.connect();
      socket.receive({ type: REMOTE_DESKTOP_MSG.ANSWER, ...auth, sdp: 'v=0\r\n' });
      await vi.waitFor(() => expect(peer.signalingState).toBe('stable'));

      // Fire restart A and wait until Offer #3 is actually sent over signaling (awaitingAnswer === true).
      socket.receive({
        type: REMOTE_DESKTOP_MSG.ICE_SERVERS_UPDATE,
        ...auth,
        iceServers: [{ urls: ['turn:relay-a.example.test:3478?transport=udp'], username: 'a', credential: 'a' }],
        restartIce: true,
      });
      await vi.waitFor(() => expect(countOffersSent()).toBe(3));
      expect(peer.offerOptions).toHaveLength(3);

      // While awaiting Answer A, fire consecutive B and C updates (NO RESUMED!).
      socket.receive({
        type: REMOTE_DESKTOP_MSG.ICE_SERVERS_UPDATE,
        ...auth,
        iceServers: [{ urls: ['turn:relay-b.example.test:3478?transport=udp'], username: 'b', credential: 'b' }],
        restartIce: true,
      });
      socket.receive({
        type: REMOTE_DESKTOP_MSG.ICE_SERVERS_UPDATE,
        ...auth,
        iceServers: [{ urls: ['turn:relay-c.example.test:3478?transport=udp'], username: 'c', credential: 'c' }],
        restartIce: true,
      });
      expect(countOffersSent()).toBe(3);
      expect(peer.configurationUpdates.at(-1)).toEqual({
        bundlePolicy: 'max-bundle',
        iceServers: [{ urls: ['turn:relay-c.example.test:3478?transport=udp'], username: 'c', credential: 'c' }],
      });

      // Answer A resolves while peer stays 'connected' (no connectionstatechange edge) -> must coalesce B+C into Offer #4.
      socket.receive({ type: REMOTE_DESKTOP_MSG.ANSWER, ...auth, sdp: 'v=0\r\n' });
      await vi.waitFor(() => expect(countOffersSent()).toBe(4));
      expect(peer.offerOptions).toHaveLength(4);
      expect(peer.offerOptions[3]).toEqual({ iceRestart: true });
      expect(lastSnapshot?.reconnectCount).toBe(3);

      client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    } finally {
      clearRemoteDesktopBrowserDiagnostics('ice-coalesce-mac');
    }
  });

  it('recovers interrupted ICE restarts across signaling disconnect/RESUMED when ANSWER was lost and unblocks subsequent updates', async () => {
    vi.useFakeTimers();
    clearRemoteDesktopBrowserDiagnostics('ice-disconnect-recover');
    const sockets: FakeSocket[] = [];
    let peer!: FakePeer;
    let lastSnapshot: ReturnType<RemoteDesktopClient['current']> | null = null;

    const client = new RemoteDesktopClient('ice-disconnect-recover', {
      onSnapshot: (snap) => { lastSnapshot = snap; },
    }, {
      fetchTicket: async () => `ticket-${sockets.length + 1}`,
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
    });

    try {
      await client.start();
      await vi.waitFor(() => expect(sockets).toHaveLength(1));
      const startMsg = JSON.parse(sockets[0]!.sent[0]!) as { requestId: string };
      const auth = {
        requestId: startMsg.requestId,
        sessionId: 'session_ice_disc_0001',
        capability: 'i'.repeat(43),
      };
      sockets[0]!.receive({
        type: REMOTE_DESKTOP_MSG.AUTHORIZED,
        ...auth,
        expiresAt: Date.now() + 300_000,
        leaseExpiresAt: Date.now() + 60_000,
        daemonGeneration: 1,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        iceServers: ['stun:stun.example.test:3478'],
        serverTime: Date.now(),
      });
      await vi.waitFor(() => expect(peer).toBeDefined());
      await vi.waitFor(() => expect(
        sockets[0]!.sent.some((raw) => JSON.parse(raw).type === REMOTE_DESKTOP_MSG.OFFER),
      ).toBe(true));
      sockets[0]!.receive({ type: REMOTE_DESKTOP_MSG.ANSWER, ...auth, sdp: 'v=0\r\n' });
      await vi.waitFor(() => expect(peer.signalingState).toBe('stable'));
      peer.connect();

      // Restart A sends an OFFER, then signaling drops before ANSWER A arrives.
      sockets[0]!.receive({
        type: REMOTE_DESKTOP_MSG.ICE_SERVERS_UPDATE,
        ...auth,
        iceServers: [{ urls: ['turn:lost-a.example.test:3478?transport=udp'], username: 'a', credential: 'a' }],
        restartIce: true,
      });
      await vi.waitFor(() => expect(peer.signalingState).toBe('have-local-offer'));
      expect(peer.offerOptions).toHaveLength(2);

      // Signaling closes -> server will never relay lost ANSWER A.
      sockets[0]!.close();

      // Reconnect opens sockets[1] and sends RESUME, while RESUMED is still pending!
      await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_BACKOFF_MS);
      await vi.waitFor(() => expect(sockets).toHaveLength(2));
      await vi.waitFor(() => expect(
        sockets[1]!.sent.map((raw) => JSON.parse(raw).type),
      ).toEqual([REMOTE_DESKTOP_MSG.RESUME]));

      // While RESUMED has NOT arrived yet on open sockets[1], trigger peer 'disconnected' timer and 'failed' events:
      // MUST NOT send a premature OFFER with stale relay A before RESUMED!
      peer.connectionState = 'disconnected';
      peer.dispatchEvent(new Event('connectionstatechange'));
      await vi.advanceTimersByTimeAsync(1_600);
      peer.connectionState = 'failed';
      peer.dispatchEvent(new Event('connectionstatechange'));
      expect(sockets[1]!.sent.map((raw) => JSON.parse(raw).type)).toEqual([REMOTE_DESKTOP_MSG.RESUME]);
      expect(peer.offerOptions).toHaveLength(2);

      // Now deliver RESUMED with updated relay B on sockets[1].
      sockets[1]!.receive({
        type: REMOTE_DESKTOP_MSG.RESUMED,
        ...auth,
        expiresAt: Date.now() + 300_000,
        leaseExpiresAt: Date.now() + 60_000,
        daemonGeneration: 1,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        iceServers: [{ urls: ['turn:resumed-b.example.test:3478?transport=udp'], username: 'b', credential: 'b' }],
        serverTime: Date.now(),
      });

      // RESUMED must roll back the dangling offer and issue a single fresh ICE restart OFFER on socket[1] with relay B.
      await vi.waitFor(() => expect(
        sockets[1]!.sent.filter((raw) => JSON.parse(raw).type === REMOTE_DESKTOP_MSG.OFFER),
      ).toHaveLength(1));
      expect(sockets[1]!.sent.map((raw) => JSON.parse(raw).type)).toEqual([
        REMOTE_DESKTOP_MSG.RESUME,
        REMOTE_DESKTOP_MSG.OFFER,
      ]);
      expect(peer.offerOptions).toHaveLength(3);
      expect(peer.offerOptions[2]).toEqual({ iceRestart: true });
      expect(peer.configurationUpdates.at(-1)?.iceServers).toEqual([
        { urls: ['turn:resumed-b.example.test:3478?transport=udp'], username: 'b', credential: 'b' },
      ]);

      // Completing new ANSWER B returns peer to stable and unblocks subsequent ICE_SERVERS_UPDATE C.
      sockets[1]!.receive({ type: REMOTE_DESKTOP_MSG.ANSWER, ...auth, sdp: 'v=0\r\n' });
      await vi.waitFor(() => expect(peer.signalingState).toBe('stable'));
      peer.connect();

      sockets[1]!.receive({
        type: REMOTE_DESKTOP_MSG.ICE_SERVERS_UPDATE,
        ...auth,
        iceServers: [{ urls: ['turn:next-c.example.test:3478?transport=tcp'], username: 'c', credential: 'c' }],
        restartIce: true,
      });
      await vi.waitFor(() => expect(
        sockets[1]!.sent.filter((raw) => JSON.parse(raw).type === REMOTE_DESKTOP_MSG.OFFER),
      ).toHaveLength(2));
      expect(peer.offerOptions).toHaveLength(4);
      expect(lastSnapshot?.reconnectCount).toBeGreaterThanOrEqual(2);

      // Verify bounded recovery timeout still fires if new ANSWER never arrives (timer is re-armed).
      await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.NEGOTIATION_TIMEOUT_MS + 5_100);
      expect(lastSnapshot?.state).toBe(REMOTE_DESKTOP_STATE.FAILED);
      expect(lastSnapshot?.error).toBe(REMOTE_DESKTOP_TERMINAL_REASON.NEGOTIATION_TIMEOUT);
    } finally {
      vi.useRealTimers();
      clearRemoteDesktopBrowserDiagnostics('ice-disconnect-recover');
    }
  });

  it('allows slow cold-boot negotiation up to 115s (> legacy 45s) and still fails accurately at 125s START_TIMEOUT_MS on true stall', async () => {
    vi.useFakeTimers();
    clearRemoteDesktopBrowserDiagnostics('slow-cold-start');
    clearRemoteDesktopBrowserDiagnostics('slow-cold-stall');
    const makeHarness = (hostId: string) => {
      const sockets: FakeSocket[] = [];
      let peer!: FakePeer;
      let lastSnapshot: ReturnType<RemoteDesktopClient['current']> | null = null;
      const client = new RemoteDesktopClient(hostId, {
        onSnapshot: (snap) => { lastSnapshot = snap; },
      }, {
        fetchTicket: async () => `ticket-${hostId}`,
        createSocket: () => {
          const socket = new FakeSocket();
          sockets.push(socket);
          queueMicrotask(() => socket.open());
          return socket as unknown as WebSocket;
        },
        createPeer: (configuration) => {
          peer = new FakePeer(configuration);
          return peer as unknown as RTCPeerConnection;
        },
      });
      return {
        client,
        sockets,
        peer: () => peer,
        snapshot: () => lastSnapshot,
      };
    };

    try {
      expect(REMOTE_DESKTOP_LIMITS.NEGOTIATION_TIMEOUT_MS).toBe(120_000);
      const slow = makeHarness('slow-cold-start');
      await slow.client.start();
      await vi.waitFor(() => expect(slow.sockets).toHaveLength(1));
      const slowReqId = (JSON.parse(slow.sockets[0]!.sent[0]!) as { requestId: string }).requestId;

      // Host takes 90s (> legacy 45s and > old 50s START_TIMEOUT_MS) before sending AUTHORIZED + ANSWER.
      await vi.advanceTimersByTimeAsync(90_000);
      expect(slow.snapshot()?.state).not.toBe(REMOTE_DESKTOP_STATE.FAILED);
      const auth = {
        requestId: slowReqId,
        sessionId: 'session_slow_cold_01',
        capability: 's'.repeat(43),
      };
      slow.sockets[0]!.receive({
        type: REMOTE_DESKTOP_MSG.AUTHORIZED,
        ...auth,
        expiresAt: Date.now() + 300_000,
        leaseExpiresAt: Date.now() + 60_000,
        daemonGeneration: 1,
        mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
        inputEpoch: 0,
        iceServers: ['stun:stun.example.test:3478'],
        serverTime: Date.now(),
      });
      await vi.waitFor(() => expect(
        slow.sockets[0]!.sent.some((raw) => JSON.parse(raw).type === REMOTE_DESKTOP_MSG.OFFER),
      ).toBe(true));
      await vi.advanceTimersByTimeAsync(20_000); // 110s total
      expect(slow.snapshot()?.state).not.toBe(REMOTE_DESKTOP_STATE.FAILED);

      slow.sockets[0]!.receive({ type: REMOTE_DESKTOP_MSG.ANSWER, ...auth, sdp: 'v=0\r\n' });
      await vi.waitFor(() => expect(slow.peer().signalingState).toBe('stable'));
      slow.peer().connect();
      slow.sockets[0]!.receive({
        type: REMOTE_DESKTOP_MSG.STATUS,
        ...auth,
        mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
        inputEpoch: 0,
        state: REMOTE_DESKTOP_STATE.DIRECT,
        route: 'direct',
        inputEnabled: false,
        viewerCount: 1,
        controllerCount: 0,
      });
      await vi.waitFor(() => expect(slow.snapshot()?.state).toBe(REMOTE_DESKTOP_STATE.DIRECT));
      slow.client.stop();

      // True stall: remains pending past 115s, expires accurately at START_TIMEOUT_MS (125_000ms).
      const stalled = makeHarness('slow-cold-stall');
      await stalled.client.start();
      expect(stalled.sockets).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(124_999);
      expect({ state: stalled.snapshot()?.state, error: stalled.snapshot()?.error, durationMs: stalled.snapshot()?.durationMs })
        .toEqual({ state: REMOTE_DESKTOP_STATE.AUTHORIZING, error: undefined, durationMs: 0 });
      await vi.advanceTimersByTimeAsync(1);
      expect(stalled.snapshot()?.state).toBe(REMOTE_DESKTOP_STATE.FAILED);
      expect(stalled.snapshot()?.error).toBe(REMOTE_DESKTOP_TERMINAL_REASON.NEGOTIATION_TIMEOUT);
    } finally {
      vi.useRealTimers();
      clearRemoteDesktopBrowserDiagnostics('slow-cold-start');
      clearRemoteDesktopBrowserDiagnostics('slow-cold-stall');
    }
  });

  const setupAuthorizedControlSession = async (hostId: string, sessionId: string) => {
    let socket!: FakeSocket;
    let peer!: FakePeer;
    let lastSnapshot: RemoteDesktopSnapshot | null = null;
    const now = 20_000;
    const client = new RemoteDesktopClient(hostId, {
      onSnapshot: (snap) => { lastSnapshot = snap; },
    }, {
      now: () => now,
      fetchTicket: async () => `ticket-${hostId}`,
      createSocket: () => {
        socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket as unknown as WebSocket;
      },
      createPeer: (configuration) => {
        peer = new FakePeer(configuration);
        return peer as unknown as RTCPeerConnection;
      },
    });
    await client.start();
    const startMsg = JSON.parse(socket.sent[0]!) as { requestId: string };
    const auth = {
      requestId: startMsg.requestId,
      sessionId,
      capability: 'c'.repeat(43),
    };
    socket.receive({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...auth,
      expiresAt: now + 60_000,
      leaseExpiresAt: now + 15_000,
      daemonGeneration: 1,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: [],
    });
    await vi.waitFor(() => expect(peer).toBeDefined());
    await vi.waitFor(() => expect(socket.sent.map((raw) => JSON.parse(raw).type)).toContain(REMOTE_DESKTOP_MSG.OFFER));
    socket.receive({ type: REMOTE_DESKTOP_MSG.ANSWER, ...auth, sdp: 'v=0\r\n' });
    await vi.waitFor(() => expect(peer.remoteDescription?.sdp).toBe('v=0\r\n'));
    return { socket, peer, client, auth, snapshot: () => lastSnapshot };
  };

  it('auto-acknowledges static initial frame when the 3rd DataChannel opens after DISPLAY_TOPOLOGY', async () => {
    const { socket, peer, client, auth, snapshot } = await setupAuthorizedControlSession('static-dc3', 'session_static_0001');
    const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
    const keyboard = peer.channels.get(REMOTE_DESKTOP_CHANNEL.KEYBOARD)!;
    const pointer = peer.channels.get(REMOTE_DESKTOP_CHANNEL.POINTER)!;

    // Only control + keyboard open initially; pointer is still connecting.
    peer.connect();
    control.open();
    keyboard.open();
    const topology = {
      type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: auth.sessionId,
      sequence: 1,
      layoutRevision: 1,
      displays: [{
        id: 'display_static_01',
        label: 'DISPLAY1',
        primary: true,
        available: true,
        width: 1920,
        height: 1080,
        dpiScale: 1,
        rotation: 0,
      }],
      selectedDisplayId: 'display_static_01',
    };
    control.receive(topology);
    // Static first frame renders before the 3rd channel opens -> cannot send FRAME_PRESENTED yet.
    expect(client.noteFirstFramePresented(1920, 1080, 1)).toBe(true);
    expect(client.acknowledgePresentedFrame(1920, 1080)).toBe(false);
    expect(control.sent.map((raw) => JSON.parse(raw)).filter((m) => m.kind === REMOTE_DESKTOP_CONTROL_KIND.FRAME_PRESENTED)).toHaveLength(0);

    // 3rd channel opens with no new video frame -> cached initial frame auto-emits FRAME_PRESENTED.
    pointer.open();
    const framePresented = control.sent
      .map((raw) => JSON.parse(raw))
      .filter((m) => m.kind === REMOTE_DESKTOP_CONTROL_KIND.FRAME_PRESENTED);
    expect(framePresented).toHaveLength(1);
    expect(framePresented[0]).toMatchObject({ displayId: 'display_static_01', frameWidth: 1920, frameHeight: 1080 });

    socket.receive({
      type: REMOTE_DESKTOP_MSG.STATUS,
      ...auth,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      selectedDisplayId: 'display_static_01',
      layoutRevision: 1,
      inputEnabled: true,
      viewerCount: 1,
      controllerCount: 1,
    });
    expect(snapshot()?.inputEnabled).toBe(true);
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('preserves presentedLayoutRevision and inputEnabled on duplicate DISPLAY_TOPOLOGY and still requires fresh frame on revision bump', async () => {
    const { socket, peer, client, auth, snapshot } = await setupAuthorizedControlSession('dup-topo', 'session_dup_topo_0001');
    const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
    peer.connect();
    control.open();
    peer.channels.get(REMOTE_DESKTOP_CHANNEL.KEYBOARD)!.open();
    peer.channels.get(REMOTE_DESKTOP_CHANNEL.POINTER)!.open();

    const topologyRev1 = {
      type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: auth.sessionId,
      sequence: 1,
      layoutRevision: 1,
      displays: [{
        id: 'display_dup_01',
        label: 'DISPLAY1',
        primary: true,
        available: true,
        width: 1920,
        height: 1080,
        dpiScale: 1,
        rotation: 0,
      }],
      selectedDisplayId: 'display_dup_01',
    };
    control.receive(topologyRev1);
    expect(client.acknowledgePresentedFrame(1920, 1080)).toBe(true);
    socket.receive({
      type: REMOTE_DESKTOP_MSG.STATUS,
      ...auth,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      selectedDisplayId: 'display_dup_01',
      layoutRevision: 1,
      inputEnabled: true,
      viewerCount: 1,
      controllerCount: 1,
    });
    expect(snapshot()?.inputEnabled).toBe(true);

    // Duplicate DISPLAY_TOPOLOGY with identical revision, selected display, and dimensions keeps inputEnabled true.
    control.receive({ ...topologyRev1, sequence: 2 });
    expect(snapshot()?.inputEnabled).toBe(true);
    expect(
      control.sent
        .map((raw) => JSON.parse(raw))
        .filter((m) => m.kind === REMOTE_DESKTOP_CONTROL_KIND.FRAME_PRESENTED),
    ).toHaveLength(1);

    // Layout revision bump (e.g. display switch at identical 1920x1080) MUST NOT auto-ack using old cached frame!
    control.receive({
      ...topologyRev1,
      sequence: 3,
      layoutRevision: 2,
      selectedDisplayId: 'display_dup_02',
      displays: [{
        ...topologyRev1.displays[0]!,
        id: 'display_dup_02',
        label: 'DISPLAY2',
      }],
    });
    expect(snapshot()?.inputEnabled).toBe(false);
    expect(
      control.sent
        .map((raw) => JSON.parse(raw))
        .filter((m) => m.kind === REMOTE_DESKTOP_CONTROL_KIND.FRAME_PRESENTED),
    ).toHaveLength(1);

    // Only a fresh frame callback acknowledges layoutRevision 2.
    expect(client.acknowledgePresentedFrame(1920, 1080)).toBe(true);
    expect(
      control.sent
        .map((raw) => JSON.parse(raw))
        .filter((m) => m.kind === REMOTE_DESKTOP_CONTROL_KIND.FRAME_PRESENTED),
    ).toHaveLength(2);
    client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
  });

  it('restores state and cancels layoutTransitionTimer on rejected display/mode/scale changes (RD-P1-1)', async () => {
    vi.useFakeTimers();
    try {
      const { socket, peer, client, auth, snapshot } = await setupAuthorizedControlSession('reject-layout', 'session_reject_layout_1');
      const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
      peer.connect();
      control.open();
      peer.channels.get(REMOTE_DESKTOP_CHANNEL.KEYBOARD)!.open();
      peer.channels.get(REMOTE_DESKTOP_CHANNEL.POINTER)!.open();

      control.receive({
        type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
        protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
        sessionId: auth.sessionId,
        sequence: 1,
        layoutRevision: 1,
        selectedDisplayId: 'd1',
        displays: [
          { id: 'd1', label: 'D1', primary: true, available: true, width: 1920, height: 1080, dpiScale: 1, rotation: 0 },
          { id: 'd2', label: 'D2', primary: false, available: true, width: 1280, height: 720, dpiScale: 1, rotation: 0 },
        ],
      });
      client.noteFirstFramePresented(1920, 1080, 1);
      client.acknowledgePresentedFrame(1920, 1080);
      socket.receive({
        type: REMOTE_DESKTOP_MSG.STATUS,
        ...auth,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        state: REMOTE_DESKTOP_STATE.DIRECT,
        route: 'direct',
        selectedDisplayId: 'd1',
        layoutRevision: 1,
        inputEnabled: true,
        viewerCount: 1,
        controllerCount: 1,
      });
      expect(snapshot()?.state).toBe(REMOTE_DESKTOP_STATE.DIRECT);
      expect(snapshot()?.inputEnabled).toBe(true);

      // Rejected selectDisplay restores DIRECT + inputEnabled and must not kill the session after 20s.
      expect(client.selectDisplay('d2')).toBe(true);
      expect(snapshot()?.state).toBe(REMOTE_DESKTOP_STATE.SWITCHING_DISPLAY);
      expect(snapshot()?.inputEnabled).toBe(false);
      control.receive({
        type: REMOTE_DESKTOP_DATA_MSG.CONTROL_REJECTED,
        protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
        sessionId: auth.sessionId,
        sequence: 2,
        kind: REMOTE_DESKTOP_CONTROL_KIND.SELECT_DISPLAY,
        reason: REMOTE_DESKTOP_CONTROL_REJECTION.DISPLAY_UNAVAILABLE,
        displayId: 'd2',
      });
      expect(snapshot()?.state).toBe(REMOTE_DESKTOP_STATE.DIRECT);
      expect(snapshot()?.inputEnabled).toBe(true);
      await vi.advanceTimersByTimeAsync(25_000);
      expect(snapshot()?.state).toBe(REMOTE_DESKTOP_STATE.DIRECT);

      // Rejected setDisplayScale also restores state and clears the 20s timer.
      expect(client.setDisplayScale('d1', 150)).toBe(true);
      expect(snapshot()?.state).toBe(REMOTE_DESKTOP_STATE.SWITCHING_DISPLAY);
      control.receive({
        type: REMOTE_DESKTOP_DATA_MSG.CONTROL_REJECTED,
        protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
        sessionId: auth.sessionId,
        sequence: 3,
        kind: REMOTE_DESKTOP_CONTROL_KIND.SET_DISPLAY_SCALE,
        reason: REMOTE_DESKTOP_CONTROL_REJECTION.SCALE_CHANGE_FAILED,
        displayId: 'd1',
      });
      expect(snapshot()?.state).toBe(REMOTE_DESKTOP_STATE.DIRECT);
      expect(snapshot()?.inputEnabled).toBe(true);
      await vi.advanceTimersByTimeAsync(25_000);
      expect(snapshot()?.state).toBe(REMOTE_DESKTOP_STATE.DIRECT);

      client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tracks inbound-rtp stream baseline so frozen old stream respects grace window and replacement stream starting lower stays healthy past 30s (RD-P1-3)', async () => {
    vi.useFakeTimers();
    try {
      let socket!: FakeSocket;
      let peer!: FakePeer;
      let lastSnapshot: RemoteDesktopSnapshot | null = null;
      const startNow = 20_000;
      vi.setSystemTime(startNow);
      const client = new RemoteDesktopClient('baseline-bytes', {
        onSnapshot: (snap) => { lastSnapshot = snap; },
      }, {
        now: () => Date.now(),
        isDocumentVisible: () => true,
        fetchTicket: async () => 'ticket-baseline-bytes',
        createSocket: () => {
          socket = new FakeSocket();
          queueMicrotask(() => socket.open());
          return socket as unknown as WebSocket;
        },
        createPeer: (configuration) => {
          peer = new FakePeer(configuration);
          return peer as unknown as RTCPeerConnection;
        },
      });
      await client.start();
      const startMsg = JSON.parse(socket.sent[0]!) as { requestId: string };
      const auth = {
        requestId: startMsg.requestId,
        sessionId: 'session_baseline_bytes_1',
        capability: 'c'.repeat(43),
      };
      socket.receive({
        type: REMOTE_DESKTOP_MSG.AUTHORIZED,
        ...auth,
        expiresAt: startNow + 600_000,
        leaseExpiresAt: startNow + 150_000,
        daemonGeneration: 1,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        iceServers: [],
      });
      await vi.waitFor(() => expect(peer).toBeDefined());
      await vi.waitFor(() => expect(socket.sent.map((raw) => JSON.parse(raw).type)).toContain(REMOTE_DESKTOP_MSG.OFFER));
      socket.receive({ type: REMOTE_DESKTOP_MSG.ANSWER, ...auth, sdp: 'v=0\r\n' });
      await vi.waitFor(() => expect(peer.remoteDescription?.sdp).toBe('v=0\r\n'));
      const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
      peer.connect();
      control.open();
      peer.channels.get(REMOTE_DESKTOP_CHANNEL.KEYBOARD)!.open();
      peer.channels.get(REMOTE_DESKTOP_CHANNEL.POINTER)!.open();
      control.receive({
        type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
        protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
        sessionId: auth.sessionId,
        sequence: 1,
        layoutRevision: 1,
        selectedDisplayId: 'd1',
        displays: [
          { id: 'd1', label: 'D1', primary: true, available: true, width: 1920, height: 1080, dpiScale: 1, rotation: 0 },
          { id: 'd2', label: 'D2', primary: false, available: true, width: 1280, height: 720, dpiScale: 1, rotation: 0 },
        ],
      });
      client.noteFirstFramePresented(1920, 1080, 1);
      client.acknowledgePresentedFrame(1920, 1080);
      socket.receive({
        type: REMOTE_DESKTOP_MSG.STATUS,
        ...auth,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        state: REMOTE_DESKTOP_STATE.DIRECT,
        route: 'direct',
        selectedDisplayId: 'd1',
        layoutRevision: 1,
        inputEnabled: true,
        viewerCount: 1,
        controllerCount: 1,
      });

      // Establish cumulative bytesReceived = 50_000 on rtp-1.
      peer.stats = [{ id: 'rtp-1', ssrc: 101, type: 'inbound-rtp', kind: 'video', bytesReceived: 50_000, timestamp: Date.now() }];
      await vi.advanceTimersByTimeAsync(1_100);
      expect(peer.offerOptions.filter((o) => o?.iceRestart)).toHaveLength(0);

      // Switch display: old stream rtp-1 stays frozen at 50_000 for 12s (> 10s stall timer, < 20s layout budget).
      expect(client.selectDisplay('d2')).toBe(true);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(peer.offerOptions.filter((o) => o?.iceRestart)).toHaveLength(0);
      expect(lastSnapshot?.state).toBe(REMOTE_DESKTOP_STATE.SWITCHING_DISPLAY);

      // Revision 2 arrives with replacement stream rtp-2 starting at low bytes (2_000 -> 42_000 over 40s).
      control.receive({
        type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
        protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
        sessionId: auth.sessionId,
        sequence: 2,
        layoutRevision: 2,
        selectedDisplayId: 'd2',
        displays: [
          { id: 'd1', label: 'D1', primary: true, available: true, width: 1920, height: 1080, dpiScale: 1, rotation: 0 },
          { id: 'd2', label: 'D2', primary: false, available: true, width: 1280, height: 720, dpiScale: 1, rotation: 0 },
        ],
      });
      client.acknowledgePresentedFrame(1280, 720);
      socket.receive({
        type: REMOTE_DESKTOP_MSG.STATUS,
        ...auth,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        state: REMOTE_DESKTOP_STATE.DIRECT,
        route: 'direct',
        selectedDisplayId: 'd2',
        layoutRevision: 2,
        inputEnabled: true,
        viewerCount: 1,
        controllerCount: 1,
      });

      let newBytes = 2_000;
      for (let sec = 0; sec < 40; sec += 1) {
        peer.stats = [{ id: 'rtp-2', ssrc: 202, type: 'inbound-rtp', kind: 'video', bytesReceived: newBytes, timestamp: Date.now() }];
        newBytes += 1_000;
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(lastSnapshot?.terminalReason).not.toBe(REMOTE_DESKTOP_TERMINAL_REASON.PEER_FAILED);
      expect(client.current().state).toBe(REMOTE_DESKTOP_STATE.DIRECT);

      client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resumes stats polling idempotently on RENEGOTIATE -> ANSWER while peer stays connected (RD-P1-3/4)', async () => {
    vi.useFakeTimers();
    const runScenario = async (hostId: string, freezeAfterAnswer: boolean) => {
      let socket!: FakeSocket;
      let peer!: FakePeer;
      let lastSnapshot: RemoteDesktopSnapshot | null = null;
      const startNow = 50_000;
      vi.setSystemTime(startNow);
      const client = new RemoteDesktopClient(hostId, {
        onSnapshot: (snap) => { lastSnapshot = snap; },
      }, {
        now: () => Date.now(),
        isDocumentVisible: () => true,
        fetchTicket: async () => `ticket-${hostId}`,
        createSocket: () => {
          socket = new FakeSocket();
          queueMicrotask(() => socket.open());
          return socket as unknown as WebSocket;
        },
        createPeer: (configuration) => {
          peer = new FakePeer(configuration);
          return peer as unknown as RTCPeerConnection;
        },
      });
      await client.start();
      const startMsg = JSON.parse(socket.sent[0]!) as { requestId: string };
      const auth = {
        requestId: startMsg.requestId,
        sessionId: `session_${hostId}`,
        capability: 'c'.repeat(43),
      };
      socket.receive({
        type: REMOTE_DESKTOP_MSG.AUTHORIZED,
        ...auth,
        expiresAt: startNow + 600_000,
        leaseExpiresAt: startNow + 150_000,
        daemonGeneration: 1,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        iceServers: [],
      });
      await vi.waitFor(() => expect(peer).toBeDefined());
      await vi.waitFor(() => expect(socket.sent.map((raw) => JSON.parse(raw).type)).toContain(REMOTE_DESKTOP_MSG.OFFER));
      socket.receive({ type: REMOTE_DESKTOP_MSG.ANSWER, ...auth, sdp: 'v=0\r\n' });
      await vi.waitFor(() => expect(peer.remoteDescription?.sdp).toBe('v=0\r\n'));
      const getStatsSpy = vi.spyOn(peer, 'getStats');
      peer.connect();
      peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!.open();
      peer.channels.get(REMOTE_DESKTOP_CHANNEL.KEYBOARD)!.open();
      peer.channels.get(REMOTE_DESKTOP_CHANNEL.POINTER)!.open();
      peer.stats = [{ id: 'rtp-1', ssrc: 11, type: 'inbound-rtp', kind: 'video', bytesReceived: 10_000, timestamp: Date.now() }];
      await vi.advanceTimersByTimeAsync(1_100);

      // RENEGOTIATE stops statsTimer; peer remains `connected` throughout (no new connectionstatechange edge).
      socket.receive({ type: REMOTE_DESKTOP_MSG.RENEGOTIATE, ...auth });
      await vi.waitFor(() => {
        const offers = socket.sent
          .map((raw) => JSON.parse(raw) as { type: string })
          .filter((msg) => msg.type === REMOTE_DESKTOP_MSG.OFFER);
        expect(offers).toHaveLength(2);
      });
      getStatsSpy.mockClear();
      socket.receive({ type: REMOTE_DESKTOP_MSG.ANSWER, ...auth, sdp: 'v=0\r\nanswer\r\n' });
      await vi.advanceTimersByTimeAsync(0);
      // Immediate initial tick after ANSWER, then exactly 1 tick per second (no duplicate timer).
      const afterImmediate = getStatsSpy.mock.calls.length;
      expect(afterImmediate).toBe(1);
      peer.stats = [{ id: 'rtp-1', ssrc: 11, type: 'inbound-rtp', kind: 'video', bytesReceived: 10_000, timestamp: Date.now() }];
      await vi.advanceTimersByTimeAsync(1_000);
      expect(getStatsSpy.mock.calls.length).toBe(2);

      if (freezeAfterAnswer) {
        // Frozen inbound-rtp after RENEGOTIATE -> ANSWER must hit FIRST_MEDIA_TIMEOUT_MS (30s).
        await vi.advanceTimersByTimeAsync(31_000);
        expect(client.current().state).toBe(REMOTE_DESKTOP_STATE.FAILED);
        expect(lastSnapshot?.terminalReason).toBe(REMOTE_DESKTOP_TERMINAL_REASON.PEER_FAILED);
      } else {
        // Advancing stream must stay healthy past 125s START_TIMEOUT_MS.
        let bytes = 12_000;
        for (let sec = 0; sec < 130; sec += 1) {
          peer.stats = [{ id: 'rtp-2', ssrc: 22, type: 'inbound-rtp', kind: 'video', bytesReceived: bytes, timestamp: Date.now() }];
          bytes += 1_000;
          await vi.advanceTimersByTimeAsync(1_000);
        }
        expect(client.current().state).not.toBe(REMOTE_DESKTOP_STATE.FAILED);
        expect(lastSnapshot?.terminalReason).not.toBe(REMOTE_DESKTOP_TERMINAL_REASON.NEGOTIATION_TIMEOUT);
        client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
      }
    };

    try {
      await runScenario('reneg-healthy', false);
      await runScenario('reneg-frozen', true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears the 125s startTimer when ANSWER arrives on an already-connected peer (RD-P1-4)', async () => {
    vi.useFakeTimers();
    try {
      const { socket, peer, client, auth, snapshot } = await setupAuthorizedControlSession('answer-timer', 'session_answer_timer_1');
      const control = peer.channels.get(REMOTE_DESKTOP_CHANNEL.CONTROL)!;
      peer.connect();
      control.open();
      peer.channels.get(REMOTE_DESKTOP_CHANNEL.KEYBOARD)!.open();
      peer.channels.get(REMOTE_DESKTOP_CHANNEL.POINTER)!.open();
      control.receive({
        type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
        protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
        sessionId: auth.sessionId,
        sequence: 1,
        layoutRevision: 1,
        selectedDisplayId: 'd1',
        displays: [
          { id: 'd1', label: 'D1', primary: true, available: true, width: 1920, height: 1080, dpiScale: 1, rotation: 0 },
        ],
      });
      socket.receive({
        type: REMOTE_DESKTOP_MSG.STATUS,
        ...auth,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        state: REMOTE_DESKTOP_STATE.DIRECT,
        route: 'direct',
        selectedDisplayId: 'd1',
        layoutRevision: 1,
        inputEnabled: true,
        viewerCount: 1,
        controllerCount: 1,
      });

      // Trigger silent ICE restart while peer remains `connected` (no subsequent STATUS emitted).
      socket.receive({
        type: REMOTE_DESKTOP_MSG.ICE_SERVERS_UPDATE,
        ...auth,
        iceServers: [],
        restartIce: true,
      });
      // Wait until restartIce() has actually sent the OFFER and armed startTimer.
      await vi.waitFor(() => {
        const offers = socket.sent
          .map((raw) => JSON.parse(raw) as { type: string })
          .filter((msg) => msg.type === REMOTE_DESKTOP_MSG.OFFER);
        expect(offers).toHaveLength(2);
      });
      socket.receive({
        type: REMOTE_DESKTOP_MSG.ANSWER,
        ...auth,
        sdp: 'v=0\r\nanswer\r\n',
      });
      await vi.advanceTimersByTimeAsync(130_000);
      expect(snapshot()?.terminalReason).not.toBe(REMOTE_DESKTOP_TERMINAL_REASON.NEGOTIATION_TIMEOUT);
      expect(client.current().state).not.toBe(REMOTE_DESKTOP_STATE.FAILED);

      client.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    } finally {
      vi.useRealTimers();
    }
  });
});
