import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRemoteVoiceOpusDecoder,
  createRemoteVoiceOpusEncoder,
  decodeBase64ToBytes,
  encodeBytesToBase64,
  resetOpusLoaderCacheForTesting,
} from '../src/remote-voice-opus.js';
import {
  startRemoteVoiceSession,
  type ActiveRemoteVoiceSessionHandle,
} from '../src/remote-voice-client.js';
import { RemoteVoiceProviderController } from '../src/remote-voice-provider.js';
import type { PcAppBridge, PcAppRemoteVoiceEvent } from '../src/native-platform.js';

class FakeSocket {
  static instances: FakeSocket[] = [];
  readyState = 1; // WebSocket.OPEN
  sent: string[] = [];
  url: string;
  private listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }

  addEventListener(type: string, cb: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(cb);
    this.listeners.set(type, arr);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.emit('close', {});
  }

  emit(type: string, ev: unknown): void {
    for (const cb of this.listeners.get(type) ?? []) cb(ev);
  }

  emitOpen(): void {
    this.emit('open', {});
  }

  emitMessage(frame: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify(frame) });
  }
}

class FakeAudioContext {
  sampleRate = 16_000;
  state = 'running';
  audioWorklet = undefined;
  destination = {};
  onaudioprocess: ((ev: { inputBuffer: { getChannelData: (c: number) => Float32Array } }) => void) | null = null;
  lastProcessor: {
    connect: () => void;
    disconnect: () => void;
    onaudioprocess: ((ev: { inputBuffer: { getChannelData: (c: number) => Float32Array } }) => void) | null;
  } | null = null;

  createMediaStreamSource() {
    return { connect: () => {}, disconnect: () => {} };
  }

  createScriptProcessor() {
    const proc = {
      connect: () => {},
      disconnect: () => {},
      onaudioprocess: null as ((ev: { inputBuffer: { getChannelData: (c: number) => Float32Array } }) => void) | null,
    };
    this.lastProcessor = proc;
    return proc;
  }

  createGain() {
    return { gain: { value: 0 }, connect: () => {}, disconnect: () => {} };
  }

  close() {
    this.state = 'closed';
    return Promise.resolve();
  }

  emitSamples(samples: Float32Array): void {
    this.lastProcessor?.onaudioprocess?.({
      inputBuffer: { getChannelData: () => samples },
    });
  }
}

async function flush(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('web/src/remote-voice Opus codec, client, and PC App provider', () => {
  afterEach(() => {
    FakeSocket.instances.length = 0;
    vi.restoreAllMocks();
  });

  it('encodes & decodes real 16kHz mono 24kbps VoIP Opus frames and zero-pads short tails', async () => {
    const enc = await createRemoteVoiceOpusEncoder();
    const dec = await createRemoteVoiceOpusDecoder();
    expect(enc).not.toBeNull();
    expect(dec).not.toBeNull();

    const pcm = new Int16Array(320 * 10);
    for (let i = 0; i < pcm.length; i += 1) {
      pcm[i] = Math.round(Math.sin((2 * Math.PI * 300 * i) / 16_000) * 12_000);
    }

    let opusBytes = 0;
    for (let off = 0; off < pcm.length; off += 320) {
      const pkt = enc!.encodeFrame(pcm.subarray(off, off + 320));
      opusBytes += pkt.byteLength;
      const decoded = dec!.decodePacket(pkt);
      expect(decoded.length).toBe(320);
    }
    const ratio = (pcm.length * 2) / opusBytes;
    expect(ratio).toBeGreaterThanOrEqual(8);

    // Short tail (<320 samples)
    const tailPkt = enc!.encodePaddedTail(pcm.subarray(0, 111));
    expect(tailPkt.byteLength).toBeGreaterThan(0);
    expect(dec!.decodePacket(tailPkt).length).toBe(320);

    enc!.free();
    dec!.free();
    // Double free is safe / idempotent
    enc!.free();
    dec!.free();
  });

  it('client negotiates opus, batches 5x20ms packets, pads tail, frees encoder, and falls back to pcm16 on skew', async () => {
    const origAC = globalThis.AudioContext;
    const origNav = globalThis.navigator;
    let fakeCtx: FakeAudioContext | null = null;

    Object.defineProperty(globalThis, 'AudioContext', {
      configurable: true,
      value: class extends FakeAudioContext {
        constructor() {
          super();
          fakeCtx = this;
        }
      },
    });
    const fakeStream = { getTracks: () => [{ stop: vi.fn() }] } as unknown as MediaStream;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        onLine: true,
        mediaDevices: {
          getUserMedia: vi.fn().mockResolvedValue(fakeStream),
          enumerateDevices: vi.fn().mockResolvedValue([]),
        },
      },
    });

    try {
      // 1. Negotiated opus session
      let freeCount = 0;
      let encCount = 0;
      let capturedHandle: ActiveRemoteVoiceSessionHandle | null = null;
      const sessionP = startRemoteVoiceSession({
        targetDeviceId: 'dev-opus',
        onResult: () => {},
        onSessionCreated: (h) => { capturedHandle = h; },
        fetchTicket: async () => ({ ticket: 't-opus' }),
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeSocket(url) as unknown as WebSocket,
        createOpusEncoder: async () => {
          encCount += 1;
          const real = (await createRemoteVoiceOpusEncoder())!;
          return {
            ...real,
            free() {
              freeCount += 1;
              real.free();
            },
          };
        },
      });
      await flush();
      const ws = FakeSocket.instances[0]!;
      ws.emitOpen();
      const startFrame = JSON.parse(ws.sent[0]!) as Record<string, unknown>;
      expect(startFrame.supportedCodecs).toEqual(['opus', 'pcm16']);

      ws.emitMessage({ type: 'voice.session.ready', sessionId: startFrame.sessionId, codec: 'opus' });
      const res = await sessionP;
      expect(res.ok).toBe(true);

      // Emit 1600 + 137 samples (5 full 20ms frames + 137-sample short tail)
      const samples = new Float32Array(1_737);
      for (let i = 0; i < samples.length; i += 1) samples[i] = Math.sin((2 * Math.PI * 260 * i) / 16_000) * 0.4;
      fakeCtx!.emitSamples(samples);

      const audioFrames1 = ws.sent.map((s) => JSON.parse(s)).filter((f) => f.type === 'voice.session.audio');
      expect(audioFrames1).toHaveLength(1);
      expect(audioFrames1[0].codec).toBe('opus');
      expect(audioFrames1[0].opusPacketsBase64).toHaveLength(5);
      expect(audioFrames1[0].frameDurationMs).toBe(20);

      // Stop flushes the zero-padded 137-sample tail + lookahead compensation packet(s) and frees encoder
      const stopP = capturedHandle!.stop(false);
      await flush();
      ws.emitMessage({ type: 'voice.session.end', sessionId: startFrame.sessionId });
      await stopP;

      const audioFramesAfter = ws.sent.map((s) => JSON.parse(s)).filter((f) => f.type === 'voice.session.audio');
      expect(audioFramesAfter).toHaveLength(2);
      expect(audioFramesAfter[1].opusPacketsBase64.length).toBeGreaterThanOrEqual(1);
      expect(freeCount).toBe(encCount);

      // 1b. Cold-cache DEFAULT production path (no createOpusEncoder injected) still waits and negotiates opus!
      FakeSocket.instances.length = 0;
      resetOpusLoaderCacheForTesting();
      const defaultColdP = startRemoteVoiceSession({
        targetDeviceId: 'dev-cold-default',
        onResult: () => {},
        fetchTicket: async () => ({ ticket: 't-cold' }),
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeSocket(url) as unknown as WebSocket,
      });
      await flush(12);
      const wsCold = FakeSocket.instances[0]!;
      wsCold.emitOpen();
      const startCold = JSON.parse(wsCold.sent[0]!) as Record<string, unknown>;
      expect(startCold.supportedCodecs).toEqual(['opus', 'pcm16']);
      wsCold.emitMessage({ type: 'voice.session.error', sessionId: startCold.sessionId, code: 'provider_offline' });
      await defaultColdP;

      // 1c. Encoder resolves AFTER bounded timeout -> already sent pcm16, late encoder is freed without leak
      FakeSocket.instances.length = 0;
      let lateFreeCount = 0;
      let resolveLateEnc: ((enc: Awaited<ReturnType<typeof createRemoteVoiceOpusEncoder>>) => void) | null = null;
      const timeoutP = startRemoteVoiceSession({
        targetDeviceId: 'dev-slow-wasm',
        onResult: () => {},
        opusInitTimeoutMs: 25,
        fetchTicket: async () => ({ ticket: 't-slow' }),
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeSocket(url) as unknown as WebSocket,
        createOpusEncoder: () => new Promise((resolve) => { resolveLateEnc = resolve; }),
      });
      await new Promise((r) => setTimeout(r, 60));
      const wsSlow = FakeSocket.instances[0]!;
      wsSlow.emitOpen();
      const startSlow = JSON.parse(wsSlow.sent[0]!) as Record<string, unknown>;
      expect(startSlow.supportedCodecs).toEqual(['pcm16']);
      const realEnc = (await createRemoteVoiceOpusEncoder())!;
      resolveLateEnc!({ ...realEnc, free() { lateFreeCount += 1; realEnc.free(); } });
      await flush();
      expect(lateFreeCount).toBe(1);
      wsSlow.emitMessage({ type: 'voice.session.error', sessionId: startSlow.sessionId, code: 'provider_offline' });
      await timeoutP;

      // 2. Old server skew (ready without codec) -> frees encoder and sends pcmBase64
      FakeSocket.instances.length = 0;
      let skewFreeCount = 0;
      let skewHandle: ActiveRemoteVoiceSessionHandle | null = null;
      const skewP = startRemoteVoiceSession({
        targetDeviceId: 'dev-old-srv',
        onResult: () => {},
        onSessionCreated: (h) => { skewHandle = h; },
        fetchTicket: async () => ({ ticket: 't-old' }),
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeSocket(url) as unknown as WebSocket,
        createOpusEncoder: async () => {
          const real = (await createRemoteVoiceOpusEncoder())!;
          return {
            ...real,
            free() {
              skewFreeCount += 1;
              real.free();
            },
          };
        },
      });
      await flush();
      const wsOld = FakeSocket.instances[0]!;
      wsOld.emitOpen();
      const startOld = JSON.parse(wsOld.sent[0]!) as Record<string, unknown>;
      wsOld.emitMessage({ type: 'voice.session.ready', sessionId: startOld.sessionId });
      await skewP;
      expect(skewFreeCount).toBe(1);
      fakeCtx!.emitSamples(new Float32Array(1_600).fill(0.1));
      const oldAudio = wsOld.sent.map((s) => JSON.parse(s)).filter((f) => f.type === 'voice.session.audio');
      expect(oldAudio).toHaveLength(1);
      expect(oldAudio[0].codec).toBeUndefined();
      expect(typeof oldAudio[0].pcmBase64).toBe('string');
      const abortOld = skewHandle!.stop(true);
      await abortOld;

      // 3. Encoder init returns null -> advertises only pcm16
      FakeSocket.instances.length = 0;
      const noOpusP = startRemoteVoiceSession({
        targetDeviceId: 'dev-no-opus',
        onResult: () => {},
        fetchTicket: async () => ({ ticket: 't-no-opus' }),
        getWsBaseUrl: () => 'https://relay.example',
        createSocket: (url) => new FakeSocket(url) as unknown as WebSocket,
        createOpusEncoder: async () => null,
      });
      await flush();
      const wsNoOpus = FakeSocket.instances[0]!;
      wsNoOpus.emitOpen();
      const startNoOpus = JSON.parse(wsNoOpus.sent[0]!) as Record<string, unknown>;
      expect(startNoOpus.supportedCodecs).toEqual(['pcm16']);
      wsNoOpus.emitMessage({ type: 'voice.session.error', sessionId: startNoOpus.sessionId, code: 'provider_offline' });
      await noOpusP;

      // 4. Stop BEFORE voice.session.ready emits lookahead flush EXACTLY ONCE for both short-tail and frame-aligned inputs
      for (const sampleCount of [1_737, 1_600]) {
        FakeSocket.instances.length = 0;
        let earlyHandle: ActiveRemoteVoiceSessionHandle | null = null;
        const earlyP = startRemoteVoiceSession({
          targetDeviceId: `dev-early-stop-${sampleCount}`,
          onResult: () => {},
          onSessionCreated: (h) => { earlyHandle = h; },
          fetchTicket: async () => ({ ticket: `t-early-${sampleCount}` }),
          getWsBaseUrl: () => 'https://relay.example',
          createSocket: (url) => new FakeSocket(url) as unknown as WebSocket,
        });
        await flush();
        // Capture samples BEFORE ready arrives, then release (stop(false)) BEFORE ready!
        const earlySamples = new Float32Array(sampleCount);
        for (let i = 0; i < earlySamples.length; i += 1) {
          earlySamples[i] = Math.sin((2 * Math.PI * 260 * i) / 16_000) * 0.4;
        }
        fakeCtx!.emitSamples(earlySamples);
        const earlyStopP = earlyHandle!.stop(false);

        const wsEarly = FakeSocket.instances[0]!;
        wsEarly.emitOpen();
        const startEarly = JSON.parse(wsEarly.sent[0]!) as Record<string, unknown>;
        expect(startEarly.supportedCodecs).toEqual(['opus', 'pcm16']);
        wsEarly.emitMessage({ type: 'voice.session.ready', sessionId: startEarly.sessionId, codec: 'opus' });
        await expect(earlyP).resolves.toMatchObject({ ok: true });
        await flush();
        wsEarly.emitMessage({ type: 'voice.session.end', sessionId: startEarly.sessionId });
        await earlyStopP;

        const earlyAudioFrames = wsEarly.sent
          .map((s) => JSON.parse(s) as { type: string; codec?: string; opusPacketsBase64?: string[] })
          .filter((f) => f.type === 'voice.session.audio');
        const totalPackets = earlyAudioFrames.reduce((sum, f) => sum + (f.opusPacketsBase64?.length ?? 0), 0);
        // 5 full frames + EXACTLY 1 tail+lookahead packet (137+104=241<=320, 0+104=104<=320) -> 6 packets, NEVER 7!
        expect(totalPackets).toBe(6);
      }
    } finally {
      Object.defineProperty(globalThis, 'AudioContext', { configurable: true, value: origAC });
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
    }
  });

  it('PC App provider advertises opus, decodes opus packets to Int16 PCM, and frees decoder on end/abort/disconnect', async () => {
    let ipcListener: ((ev: PcAppRemoteVoiceEvent) => void) | null = null;
    const pushedPcm: Array<{ sessionId: string; pcmBase64: string }> = [];
    const bridge: PcAppBridge = {
      voice: {
        getRemoteProviderInfo: vi.fn().mockResolvedValue({
          deviceId: 'pc-1',
          model: 'qwen3-1.7b',
          modelLabel: 'Qwen3-ASR 1.7B',
          ready: true,
          busy: false,
        }),
        startRemoteSession: vi.fn().mockResolvedValue({ ok: true }),
        pushRemotePcm: vi.fn().mockImplementation(async (opt) => {
          pushedPcm.push(opt);
          return { ok: true };
        }),
        stopRemoteSession: vi.fn().mockResolvedValue({ ok: true }),
        subscribeRemoteEvents: (cb) => {
          ipcListener = cb;
          return () => { ipcListener = null; };
        },
      },
    } as unknown as PcAppBridge;

    let decCreated = 0;
    let decFreed = 0;
    const controller = new RemoteVoiceProviderController({
      isSupported: () => true,
      getBridge: () => bridge,
      fetchTicket: async () => ({ ticket: 'prov-tkt' }),
      getWsBaseUrl: () => 'https://relay.example',
      createSocket: (url) => new FakeSocket(url) as unknown as WebSocket,
      probeOpusAvailable: async () => true,
      createOpusDecoder: async () => {
        decCreated += 1;
        const real = (await createRemoteVoiceOpusDecoder())!;
        return {
          ...real,
          free() {
            decFreed += 1;
            real.free();
          },
        };
      },
    });

    await controller.start();
    const ws = FakeSocket.instances[0]!;
    ws.emitOpen();
    await flush();

    // Probe triggers re-registration with supportedCodecs: ['opus', 'pcm16']
    const regFrames = ws.sent.map((s) => JSON.parse(s)).filter((f) => f.type === 'voice.provider.register');
    expect(regFrames[regFrames.length - 1].supportedCodecs).toEqual(['opus', 'pcm16']);

    const enc = (await createRemoteVoiceOpusEncoder())!;
    const pcm = new Int16Array(320);
    for (let i = 0; i < 320; i += 1) pcm[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / 16_000) * 10_000);
    const pktB64 = encodeBytesToBase64(enc.encodeFrame(pcm));
    enc.free();

    ws.emitMessage({ type: 'voice.session.start', sessionId: 's-p1', sampleRate: 16_000, codec: 'opus' });
    await flush();
    ipcListener?.({ type: 'voice.session.ready', sessionId: 's-p1' });
    const readySent = ws.sent.map((s) => JSON.parse(s)).find((f) => f.type === 'voice.session.ready');
    expect(readySent).toEqual({ type: 'voice.session.ready', sessionId: 's-p1', codec: 'opus' });

    ws.emitMessage({
      type: 'voice.session.audio',
      sessionId: 's-p1',
      codec: 'opus',
      opusPacketsBase64: [pktB64, pktB64],
      frameDurationMs: 20,
    });
    await flush();
    expect(pushedPcm).toHaveLength(1);
    const decodedBytes = decodeBase64ToBytes(pushedPcm[0]!.pcmBase64);
    expect(decodedBytes.byteLength).toBe(2 * 320 * 2);

    ipcListener?.({ type: 'voice.session.end', sessionId: 's-p1' });
    expect(decFreed).toBe(decCreated);

    // Abort releases decoder
    ws.emitMessage({ type: 'voice.session.start', sessionId: 's-p2', sampleRate: 16_000, codec: 'opus' });
    await flush();
    expect(decCreated).toBe(2);
    ws.emitMessage({ type: 'voice.session.abort', sessionId: 's-p2' });
    await flush();
    expect(decFreed).toBe(2);

    // Disconnect releases decoder
    ws.emitMessage({ type: 'voice.session.start', sessionId: 's-p3', sampleRate: 16_000, codec: 'opus' });
    await flush();
    expect(decCreated).toBe(3);
    ws.close();
    expect(decFreed).toBe(3);

    controller.stop();
  });
});
