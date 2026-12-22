import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import {
  REMOTE_VOICE_HTTP_ASR_MAX_AUDIO_BYTES,
  REMOTE_VOICE_OPUS_BITRATE_BPS,
  REMOTE_VOICE_OPUS_FRAME_MS,
  REMOTE_VOICE_OPUS_FRAME_SAMPLES,
  REMOTE_VOICE_SAMPLE_RATE,
} from '../../shared/remote-voice.js';
import { muxOpusPacketsToOgg } from '../../shared/ogg-opus.js';
import {
  clearHttpAsrOggUnsupportedCacheForTesting,
  encodePcm16MonoToWav,
  isHttpAsrServiceOggUnsupported,
  markHttpAsrServiceOggUnsupported,
  requestHttpAsrTranscription,
  type RuntimeServerAsrService,
} from '../src/services/remote-voice-asr.js';
import { RemoteVoiceHub } from '../src/services/remote-voice-hub.js';
import {
  decodeOpusPacketsToPcm16Mono,
  encodePcm16MonoToOggOpus,
} from '../src/services/remote-voice-opus.js';

class MockSocket extends EventEmitter {
  readyState = 1; // WebSocket.OPEN
  sent: Array<Record<string, unknown>> = [];

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    this.readyState = 3;
    this.emit('close');
  }

  ping(): void {}

  terminate(): void {
    this.readyState = 3;
    this.emit('close');
  }

  emitInbound(frame: Record<string, unknown>): void {
    this.emit('message', JSON.stringify(frame));
  }
}

function generateSpeechLikePcm(durationSec: number, sampleRate = REMOTE_VOICE_SAMPLE_RATE): Buffer {
  const totalSamples = Math.round(durationSec * sampleRate);
  const buf = Buffer.allocUnsafe(totalSamples * 2);
  for (let i = 0; i < totalSamples; i += 1) {
    const t = i / sampleRate;
    // Voiced formant-like envelope with syllable modulation for realistic Opus compression.
    const syllableEnv = Math.max(0.05, Math.sin(2 * Math.PI * 3.2 * t) * 0.5 + 0.5);
    const f0 = 180 + 40 * Math.sin(2 * Math.PI * 1.4 * t);
    const sample =
      syllableEnv * (
        0.55 * Math.sin(2 * Math.PI * f0 * t)
        + 0.25 * Math.sin(2 * Math.PI * f0 * 2.0 * t)
        + 0.12 * Math.sin(2 * Math.PI * f0 * 3.0 * t)
      );
    const int16 = Math.max(-32767, Math.min(32767, Math.round(sample * 18_000)));
    buf.writeInt16LE(int16, i * 2);
  }
  return buf;
}

async function encodePcmToOpusPackets(pcm: Buffer, sampleRate = REMOTE_VOICE_SAMPLE_RATE): Promise<{
  packets: Uint8Array[];
  avgEncodeMsPer100ms: number;
  preSkip48k: number;
}> {
  const mod = await import('libopus-wasm');
  await mod.loadLibopus();
  const encoder = await mod.createEncoder({
    sampleRate: sampleRate as 16000,
    channels: 1,
    frameSize: REMOTE_VOICE_OPUS_FRAME_SAMPLES,
    application: mod.Application.Voip,
    signal: mod.Signal.Voice,
    bitrate: REMOTE_VOICE_OPUS_BITRATE_BPS,
  });
  try {
    const preSkip48k = Math.round(encoder.getLookahead() * (48_000 / sampleRate));
    const lookaheadInput = Math.round(encoder.getLookahead());
    const totalSamples = Math.floor(pcm.length / 2);
    const totalPaddedSamples = totalSamples + lookaheadInput;
    const int16 = new Int16Array(totalSamples);
    for (let i = 0; i < totalSamples; i += 1) int16[i] = pcm.readInt16LE(i * 2);

    const packets: Uint8Array[] = [];
    const padded = new Int16Array(REMOTE_VOICE_OPUS_FRAME_SAMPLES);
    const t0 = performance.now();
    for (let off = 0; off < totalPaddedSamples; off += REMOTE_VOICE_OPUS_FRAME_SAMPLES) {
      if (off + REMOTE_VOICE_OPUS_FRAME_SAMPLES <= totalSamples) {
        packets.push(new Uint8Array(encoder.encode(int16.subarray(off, off + REMOTE_VOICE_OPUS_FRAME_SAMPLES))));
      } else {
        padded.fill(0);
        if (off < totalSamples) {
          padded.set(int16.subarray(off, totalSamples), 0);
        }
        packets.push(new Uint8Array(encoder.encode(padded)));
      }
    }
    const totalEncodeMs = performance.now() - t0;
    const chunksOf100ms = Math.max(1, packets.length / 5);
    return { packets, avgEncodeMsPer100ms: totalEncodeMs / chunksOf100ms, preSkip48k };
  } finally {
    encoder.free();
  }
}

async function flushAsync(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 5));
  }
}

const TEST_SERVICE: RuntimeServerAsrService = {
  id: 'asr-test-1',
  name: 'Test ASR',
  baseUrl: 'https://asr.example.com/v1',
  apiKey: 'secret-key',
  model: 'qwen3-asr-1.7b',
  enabled: true,
  source: 'admin',
};

describe('Remote Voice Opus end-to-end compression, negotiation & fallback', () => {
  afterEach(() => {
    clearHttpAsrOggUnsupportedCacheForTesting();
    vi.restoreAllMocks();
  });

  it('encodes 3.5s audio to OGG/Opus with >=8x compression, fast perf, and clean ffprobe/ffmpeg decode', async () => {
    // Include trailing 137 samples (<20ms) to prove tail zero-padding works end-to-end.
    const pcm = generateSpeechLikePcm(3.5 + 137 / REMOTE_VOICE_SAMPLE_RATE);
    const wav = encodePcm16MonoToWav(pcm, REMOTE_VOICE_SAMPLE_RATE);
    const { packets, avgEncodeMsPer100ms, preSkip48k } = await encodePcmToOpusPackets(pcm);

    const tMux0 = performance.now();
    const ogg = muxOpusPacketsToOgg(packets, {
      inputSampleRate: REMOTE_VOICE_SAMPLE_RATE,
      channels: 1,
      preSkip: preSkip48k,
      frameDurationMs: REMOTE_VOICE_OPUS_FRAME_MS,
      totalSamples48k: Math.round((pcm.length / 2) * 3),
    });
    const muxMs = performance.now() - tMux0;
    const ratio = wav.byteLength / ogg.byteLength;

    expect(ratio).toBeGreaterThanOrEqual(8);
    expect(avgEncodeMsPer100ms).toBeLessThan(10);
    expect(muxMs).toBeLessThan(10);

    // 13.5s segment (675 packets) mux perf check
    const longPcm = generateSpeechLikePcm(13.5);
    const longEnc = await encodePcmToOpusPackets(longPcm);
    const tLong0 = performance.now();
    const longOgg = muxOpusPacketsToOgg(longEnc.packets, {
      inputSampleRate: REMOTE_VOICE_SAMPLE_RATE,
      channels: 1,
      preSkip: longEnc.preSkip48k,
      frameDurationMs: REMOTE_VOICE_OPUS_FRAME_MS,
    });
    const longMuxMs = performance.now() - tLong0;
    expect(longOgg.byteLength).toBeGreaterThan(1000);
    expect(longMuxMs).toBeLessThan(5);

    // Round-trip through libopus decoder
    const decodedPcm = await decodeOpusPacketsToPcm16Mono(packets, REMOTE_VOICE_SAMPLE_RATE);
    expect(decodedPcm).not.toBeNull();
    expect(decodedPcm!.byteLength).toBe(packets.length * REMOTE_VOICE_OPUS_FRAME_SAMPLES * 2);

    // Round-trip through real ffprobe/ffmpeg when present on host
    if (existsSync('/usr/bin/ffprobe') && existsSync('/usr/bin/ffmpeg')) {
      const dir = mkdtempSync(join(tmpdir(), 'imcodes-opus-test-'));
      try {
        const oggPath = join(dir, 'sample.ogg');
        const pcmPath = join(dir, 'decoded.pcm');
        writeFileSync(oggPath, ogg);

        const probeRaw = execFileSync('/usr/bin/ffprobe', [
          '-v', 'error',
          '-print_format', 'json',
          '-show_streams',
          '-show_format',
          oggPath,
        ], { encoding: 'utf8' });
        const probe = JSON.parse(probeRaw) as { streams: Array<{ codec_name: string; channels: number }>; format: { duration: string } };
        expect(probe.streams[0]?.codec_name).toBe('opus');
        expect(probe.streams[0]?.channels).toBe(1);
        expect(Number(probe.format.duration)).toBeGreaterThan(3.4);
        expect(Number(probe.format.duration)).toBeLessThan(3.7);

        execFileSync('/usr/bin/ffmpeg', [
          '-v', 'error',
          '-y',
          '-i', oggPath,
          '-ar', '16000',
          '-ac', '1',
          '-f', 's16le',
          pcmPath,
        ]);
        const ffDecoded = readFileSync(pcmPath);
        expect(ffDecoded.byteLength).toBeGreaterThan(3.4 * 16_000 * 2);
        let energy = 0;
        for (let i = 0; i < ffDecoded.length; i += 2) {
          const s = ffDecoded.readInt16LE(i);
          energy += s * s;
        }
        const rms = Math.sqrt(energy / (ffDecoded.length / 2));
        expect(rms).toBeGreaterThan(1000);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('negotiates opus zero-transcode pass-through with new PC App and falls back to pcm16 across version skew', async () => {
    const hub = new RemoteVoiceHub();
    const userId = 'u-skew';

    // 1. Old PC App (register without supportedCodecs) + new client -> pcm16
    const oldProviderWs = new MockSocket();
    const client1Ws = new MockSocket();
    hub.handleConnection(oldProviderWs as unknown as WebSocket, userId);
    hub.handleConnection(client1Ws as unknown as WebSocket, userId);
    oldProviderWs.emitInbound({
      type: 'voice.provider.register',
      deviceId: 'pc-old',
      model: 'qwen3-1.7b',
      modelLabel: 'Qwen3-ASR 1.7B',
      ready: true,
    });
    client1Ws.emitInbound({
      type: 'voice.session.start',
      sessionId: 's-old-pc',
      targetDeviceId: 'pc-old',
      sampleRate: REMOTE_VOICE_SAMPLE_RATE,
      supportedCodecs: ['opus', 'pcm16'],
    });
    await flushAsync();
    const fwdStartOld = oldProviderWs.sent.find((f) => f.type === 'voice.session.start');
    expect(fwdStartOld?.codec).toBeUndefined();
    oldProviderWs.emitInbound({ type: 'voice.session.ready', sessionId: 's-old-pc' });
    const client1Ready = client1Ws.sent.find((f) => f.type === 'voice.session.ready');
    expect(client1Ready?.codec).toBeUndefined();

    // 2. New PC App + old client (start without supportedCodecs) -> pcm16
    const newProviderWs = new MockSocket();
    const oldClientWs = new MockSocket();
    hub.handleConnection(newProviderWs as unknown as WebSocket, userId);
    hub.handleConnection(oldClientWs as unknown as WebSocket, userId);
    newProviderWs.emitInbound({
      type: 'voice.provider.register',
      deviceId: 'pc-new',
      model: 'qwen3-1.7b',
      modelLabel: 'Qwen3-ASR 1.7B',
      ready: true,
      supportedCodecs: ['opus', 'pcm16'],
    });
    oldClientWs.emitInbound({
      type: 'voice.session.start',
      sessionId: 's-old-cli',
      targetDeviceId: 'pc-new',
      sampleRate: REMOTE_VOICE_SAMPLE_RATE,
    });
    await flushAsync();
    expect(newProviderWs.sent.find((f) => f.sessionId === 's-old-cli' && f.type === 'voice.session.start')?.codec).toBeUndefined();
    newProviderWs.emitInbound({ type: 'voice.session.end', sessionId: 's-old-cli' });

    // 3. New client + new PC App -> mutual opus, zero-transcode exact frame pass-through
    const newClientWs = new MockSocket();
    hub.handleConnection(newClientWs as unknown as WebSocket, userId);
    newClientWs.emitInbound({
      type: 'voice.session.start',
      sessionId: 's-opus',
      targetDeviceId: 'pc-new',
      sampleRate: REMOTE_VOICE_SAMPLE_RATE,
      supportedCodecs: ['opus', 'pcm16'],
    });
    await flushAsync();
    const fwdStartOpus = newProviderWs.sent.find((f) => f.sessionId === 's-opus' && f.type === 'voice.session.start');
    expect(fwdStartOpus?.codec).toBe('opus');
    newProviderWs.emitInbound({ type: 'voice.session.ready', sessionId: 's-opus', codec: 'opus' });
    const newClientReady = newClientWs.sent.find((f) => f.sessionId === 's-opus' && f.type === 'voice.session.ready');
    expect(newClientReady?.codec).toBe('opus');

    const rawPktB64 = Buffer.alloc(48, 0x48).toString('base64');
    newClientWs.emitInbound({
      type: 'voice.session.audio',
      sessionId: 's-opus',
      codec: 'opus',
      opusPacketsBase64: [rawPktB64, rawPktB64],
      frameDurationMs: 20,
    });
    const fwdAudio = newProviderWs.sent.find((f) => f.sessionId === 's-opus' && f.type === 'voice.session.audio');
    expect(fwdAudio).toEqual({
      type: 'voice.session.audio',
      sessionId: 's-opus',
      codec: 'opus',
      opusPacketsBase64: [rawPktB64, rawPktB64],
      frameDurationMs: 20,
    });

    // 4. Provider explicitly downgrades ready to pcm16 -> rejects opus audio frame
    const downgradeWs = new MockSocket();
    hub.handleConnection(downgradeWs as unknown as WebSocket, userId);
    newProviderWs.emitInbound({ type: 'voice.session.end', sessionId: 's-opus' });
    downgradeWs.emitInbound({
      type: 'voice.session.start',
      sessionId: 's-down',
      targetDeviceId: 'pc-new',
      sampleRate: REMOTE_VOICE_SAMPLE_RATE,
      supportedCodecs: ['opus', 'pcm16'],
    });
    await flushAsync();
    newProviderWs.emitInbound({ type: 'voice.session.ready', sessionId: 's-down', codec: 'pcm16' });
    expect(downgradeWs.sent.find((f) => f.type === 'voice.session.ready')?.codec).toBeUndefined();
    downgradeWs.emitInbound({
      type: 'voice.session.audio',
      sessionId: 's-down',
      codec: 'opus',
      opusPacketsBase64: [rawPktB64],
    });
    expect(downgradeWs.sent.some((f) => f.type === 'voice.session.error' && f.code === 'invalid_frame')).toBe(true);

    hub.stop();
  });

  it('streams zero-transcode OGG/Opus to http_asr on 800/1000/13500ms boundaries and compresses legacy pcm16 clients', async () => {
    const uploads: Array<{ name: string; type: string; bytes: Uint8Array }> = [];
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const fd = init?.body as FormData;
      const file = fd.get('file') as File;
      const bytes = new Uint8Array(await file.arrayBuffer());
      uploads.push({ name: file.name, type: file.type, bytes });
      return new Response(JSON.stringify({ text: `chunk-${uploads.length}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const hub = new RemoteVoiceHub({
      httpAsrInitialStrideMs: 800,
      httpAsrStrideMs: 1_000,
      httpAsrMaxSegmentMs: 13_500,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    hub.setServerAsrServices([TEST_SERVICE], false);

    const clientWs = new MockSocket();
    hub.handleConnection(clientWs as unknown as WebSocket, 'u-asr');
    clientWs.emitInbound({
      type: 'voice.session.start',
      sessionId: 's-http-opus',
      targetDeviceId: TEST_SERVICE.id,
      sampleRate: REMOTE_VOICE_SAMPLE_RATE,
      supportedCodecs: ['opus', 'pcm16'],
    });
    await flushAsync();
    expect(clientWs.sent.find((f) => f.type === 'voice.session.ready')).toEqual({
      type: 'voice.session.ready',
      sessionId: 's-http-opus',
      codec: 'opus',
    });

    const { packets } = await encodePcmToOpusPackets(generateSpeechLikePcm(1.2));
    // Send 5-packet (100ms) batches -> triggers initial 800ms partial upload as audio.ogg
    for (let i = 0; i < 40; i += 5) {
      clientWs.emitInbound({
        type: 'voice.session.audio',
        sessionId: 's-http-opus',
        codec: 'opus',
        opusPacketsBase64: packets.slice(i, i + 5).map((p) => Buffer.from(p).toString('base64')),
        frameDurationMs: 20,
      });
    }
    await flushAsync(10);
    expect(uploads.length).toBeGreaterThanOrEqual(1);
    expect(uploads[0]!.name).toBe('audio.ogg');
    expect(uploads[0]!.type).toBe('audio/ogg');
    expect(String.fromCharCode(...uploads[0]!.bytes.subarray(0, 4))).toBe('OggS');

    // Send remaining 400ms and stop -> final upload emits isFinal + end
    for (let i = 40; i < packets.length; i += 5) {
      clientWs.emitInbound({
        type: 'voice.session.audio',
        sessionId: 's-http-opus',
        codec: 'opus',
        opusPacketsBase64: packets.slice(i, i + 5).map((p) => Buffer.from(p).toString('base64')),
        frameDurationMs: 20,
      });
    }
    clientWs.emitInbound({ type: 'voice.session.stop', sessionId: 's-http-opus' });
    await flushAsync(12);
    expect(clientWs.sent.some((f) => f.type === 'voice.session.result' && f.isFinal === true)).toBe(true);
    expect(clientWs.sent.some((f) => f.type === 'voice.session.end')).toBe(true);

    // Legacy PCM16 client -> server compresses to OGG/Opus before uploading
    uploads.length = 0;
    const legacyWs = new MockSocket();
    hub.handleConnection(legacyWs as unknown as WebSocket, 'u-asr-legacy');
    legacyWs.emitInbound({
      type: 'voice.session.start',
      sessionId: 's-http-pcm',
      targetDeviceId: TEST_SERVICE.id,
      sampleRate: REMOTE_VOICE_SAMPLE_RATE,
    });
    await flushAsync();
    const legacyPcm = generateSpeechLikePcm(0.9);
    legacyWs.emitInbound({
      type: 'voice.session.audio',
      sessionId: 's-http-pcm',
      pcmBase64: legacyPcm.toString('base64'),
    });
    await flushAsync(12);
    legacyWs.emitInbound({ type: 'voice.session.stop', sessionId: 's-http-pcm' });
    await flushAsync(12);
    expect(uploads.length).toBeGreaterThanOrEqual(1);
    expect(uploads[0]!.name).toBe('audio.ogg');
    expect(uploads[0]!.type).toBe('audio/ogg');
    expect(String.fromCharCode(...uploads[0]!.bytes.subarray(0, 4))).toBe('OggS');

    // Rejects mismatched sequential batches and spoofed 20ms headers carrying non-20ms raw packets atomically
    const fakeWs = new MockSocket();
    hub.handleConnection(fakeWs as unknown as WebSocket, 'u-dur-mismatch');
    fakeWs.emitInbound({
      type: 'voice.session.start',
      sessionId: 's-dur',
      targetDeviceId: TEST_SERVICE.id,
      sampleRate: REMOTE_VOICE_SAMPLE_RATE,
      supportedCodecs: ['opus'],
    });
    await flushAsync();
    const pkt20ms = Buffer.alloc(40, 0x48).toString('base64');
    const pkt40ms = Buffer.alloc(40, 0x50).toString('base64');
    fakeWs.emitInbound({
      type: 'voice.session.audio',
      sessionId: 's-dur',
      codec: 'opus',
      opusPacketsBase64: [pkt20ms],
      frameDurationMs: 40,
    });
    fakeWs.emitInbound({
      type: 'voice.session.audio',
      sessionId: 's-dur',
      codec: 'opus',
      opusPacketsBase64: [pkt20ms, pkt40ms],
      frameDurationMs: 20,
    });
    expect(fakeWs.sent.filter((f) => f.type === 'voice.session.error' && f.code === 'invalid_frame')).toHaveLength(2);
    const durSession = (hub as unknown as { sessions: Map<string, { pendingOpusDurationMs: number; totalAudioBytes: number }> }).sessions.get('s-dur')!;
    expect(durSession.pendingOpusDurationMs).toBe(0);
    expect(durSession.totalAudioBytes).toBe(0);

    // Enforce max audio byte cap for Opus http_asr sessions
    const hugeWs = new MockSocket();
    hub.handleConnection(hugeWs as unknown as WebSocket, 'u-asr-cap');
    hugeWs.emitInbound({
      type: 'voice.session.start',
      sessionId: 's-huge',
      targetDeviceId: TEST_SERVICE.id,
      sampleRate: REMOTE_VOICE_SAMPLE_RATE,
      supportedCodecs: ['opus'],
    });
    await flushAsync();
    const s = (hub as unknown as { sessions: Map<string, { totalAudioBytes: number }> }).sessions.get('s-huge')!;
    s.totalAudioBytes = REMOTE_VOICE_HTTP_ASR_MAX_AUDIO_BYTES - 10;
    hugeWs.emitInbound({
      type: 'voice.session.audio',
      sessionId: 's-huge',
      codec: 'opus',
      opusPacketsBase64: [Buffer.alloc(32, 0x48).toString('base64')],
    });
    expect(hugeWs.sent.some((f) => f.type === 'voice.session.error' && f.code === 'chunk_too_large')).toBe(true);

    hub.stop();
  });

  it('auto-decodes Opus to WAV and retries once on HTTP 400/415/422, caching unsupported service.id with TTL', async () => {
    const pcm = generateSpeechLikePcm(1.0);
    const { packets } = await encodePcmToOpusPackets(pcm);

    for (const rejectStatus of [400, 415, 422]) {
      clearHttpAsrOggUnsupportedCacheForTesting();
      const service: RuntimeServerAsrService = { ...TEST_SERVICE, id: `asr-wav-only-${rejectStatus}` };
      const attempts: Array<{ name: string; type: string; magic: string }> = [];
      const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const fd = init?.body as FormData;
        const file = fd.get('file') as File;
        const bytes = new Uint8Array(await file.arrayBuffer());
        attempts.push({ name: file.name, type: file.type, magic: String.fromCharCode(...bytes.subarray(0, 4)) });
        if (file.type === 'audio/ogg') {
          return new Response('unsupported format', { status: rejectStatus });
        }
        return new Response(JSON.stringify({ text: 'wav fallback ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });

      const res1 = await requestHttpAsrTranscription({
        fetchFn: fetchMock as unknown as typeof fetch,
        service,
        opusPackets: packets,
        sampleRate: REMOTE_VOICE_SAMPLE_RATE,
        timeoutMs: 5_000,
      });
      expect(res1).toEqual({ ok: true, text: 'wav fallback ok' });
      expect(attempts).toEqual([
        { name: 'audio.ogg', type: 'audio/ogg', magic: 'OggS' },
        { name: 'audio.wav', type: 'audio/wav', magic: 'RIFF' },
      ]);
      expect(isHttpAsrServiceOggUnsupported(service.id)).toBe(true);

      // Second request within TTL goes straight to WAV
      attempts.length = 0;
      const res2 = await requestHttpAsrTranscription({
        fetchFn: fetchMock as unknown as typeof fetch,
        service,
        opusPackets: packets,
        sampleRate: REMOTE_VOICE_SAMPLE_RATE,
        timeoutMs: 5_000,
      });
      expect(res2).toEqual({ ok: true, text: 'wav fallback ok' });
      expect(attempts).toEqual([{ name: 'audio.wav', type: 'audio/wav', magic: 'RIFF' }]);

      // Expired TTL re-probes OGG
      markHttpAsrServiceOggUnsupported(service.id, -1);
      expect(isHttpAsrServiceOggUnsupported(service.id)).toBe(false);
    }

    // Also verify encodePcm16MonoToOggOpus helper preserves exact trailing valid signal for BOTH aligned and short-tail inputs
    for (const sampleCount of [16_000 * 2, 16_000 * 2 + 137]) {
      const tailTone = Buffer.alloc(sampleCount * 2);
      // Put a strong 1kHz tone in the final 20ms (320 samples) so lookahead truncation would zero it out.
      for (let i = 0; i < sampleCount; i += 1) {
        const amp = i >= sampleCount - 320 ? 20_000 : 8_000;
        tailTone.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 1000 * i) / 16_000) * amp), i * 2);
      }
      const directOgg = await encodePcm16MonoToOggOpus(tailTone, REMOTE_VOICE_SAMPLE_RATE);
      expect(directOgg).not.toBeNull();
      expect(String.fromCharCode(...directOgg!.subarray(0, 4))).toBe('OggS');

      if (existsSync('/usr/bin/ffmpeg')) {
        const dir = mkdtempSync(join(tmpdir(), 'imcodes-opus-tail-'));
        try {
          const oggPath = join(dir, 'tail.ogg');
          const pcmPath = join(dir, 'tail.pcm');
          writeFileSync(oggPath, directOgg!);
          execFileSync('/usr/bin/ffmpeg', [
            '-v', 'error', '-y', '-i', oggPath, '-ar', '16000', '-ac', '1', '-f', 's16le', pcmPath,
          ]);
          const out = readFileSync(pcmPath);
          const outSamples = out.length / 2;
          expect(Math.abs(outSamples - sampleCount)).toBeLessThanOrEqual(4);
          // Final 6.5ms (104 samples = encoder lookahead) MUST retain strong energy.
          let tailEnergy = 0;
          const tailStart = Math.max(0, outSamples - 104);
          for (let i = tailStart; i < outSamples; i += 1) {
            const s = out.readInt16LE(i * 2);
            tailEnergy += s * s;
          }
          const tailRms = Math.sqrt(tailEnergy / (outSamples - tailStart));
          expect(tailRms).toBeGreaterThan(5_000);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    }
  });
});
