/**
 * Browser WebAudio I/O for Live Control:
 * - Captures 16kHz mono PCM chunks (AudioWorklet with ScriptProcessor fallback).
 * - Plays streaming 24kHz float32le or int16le PCM chunks with instant barge-in
 *   `interrupt()` and clean `dispose()`.
 */

export const LIVE_MIC_SAMPLE_RATE = 16_000;
export const LIVE_PLAYBACK_SAMPLE_RATE = 24_000;
const MIC_LEVEL_THROTTLE_MS = 100;

export type LivePcmEncoding = 'float32le' | 'int16le';

export interface LiveAudioCaptureOptions {
  sampleRate?: number;
  encoding?: LivePcmEncoding;
  shouldSuppressCapture?: () => boolean;
  onChunk: (pcmBase64: string, sampleRate: number) => void;
  onInputLevel?: (level: number, capturing: boolean) => void;
  onError?: (error: Error) => void;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function resampleFloat32(
  input: Float32Array,
  fromRate: number,
  toRate: number,
): Float32Array {
  if (fromRate === toRate || input.length === 0) return input;
  const ratio = fromRate / toRate;
  const outLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLen);
  if (fromRate > toRate) {
    for (let i = 0; i < outLen; i += 1) {
      const start = Math.floor(i * ratio);
      const end = Math.min(input.length, Math.floor((i + 1) * ratio));
      let sum = 0;
      let count = 0;
      for (let j = start; j < end; j += 1) {
        sum += input[j]!;
        count += 1;
      }
      out[i] = count > 0 ? sum / count : input[Math.min(start, input.length - 1)]!;
    }
    return out;
  }
  // Linear interpolation when upsampling (e.g. 16kHz -> 24kHz).
  for (let i = 0; i < outLen; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = input[Math.min(idx, input.length - 1)]!;
    const b = input[Math.min(idx + 1, input.length - 1)]!;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

function encodePcmBase64(samples: Float32Array, encoding: LivePcmEncoding): string {
  if (encoding === 'float32le') {
    const copy = new Float32Array(samples.length);
    copy.set(samples);
    return bytesToBase64(new Uint8Array(copy.buffer));
  }
  const int16 = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]!));
    int16[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return bytesToBase64(new Uint8Array(int16.buffer));
}

function decodePcmFloat32(base64: string, encoding: LivePcmEncoding): Float32Array<ArrayBuffer> {
  const bytes = base64ToBytes(base64);
  if (encoding === 'float32le') {
    const len = Math.floor(bytes.byteLength / 4);
    const view = new DataView(bytes.buffer, bytes.byteOffset, len * 4);
    const out = new Float32Array(new ArrayBuffer(len * 4));
    for (let i = 0; i < len; i += 1) out[i] = view.getFloat32(i * 4, true);
    return out;
  }
  const len = Math.floor(bytes.byteLength / 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, len * 2);
  const out = new Float32Array(new ArrayBuffer(len * 4));
  for (let i = 0; i < len; i += 1) out[i] = view.getInt16(i * 2, true) / 0x8000;
  return out;
}

export class LiveAudioIo {
  private captureCtx: AudioContext | null = null;
  private playbackCtx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private processorNode: ScriptProcessorNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private activeSources = new Set<AudioBufferSourceNode>();
  private nextPlaybackTime = 0;
  private hasEnqueuedPlayback = false;
  private scheduledEndWallMs = 0;
  private lastPlaybackEndedAtMs = 0;
  private tailSuppressed = false;
  private muted = false;
  private disposed = false;
  private onInputLevel: ((level: number, capturing: boolean) => void) | null = null;
  private lastLevelEmitMs = 0;
  private lastLevelActive = false;

  private emitMicLevel(level: number, capturing: boolean, force = false): void {
    const cb = this.onInputLevel;
    if (!cb) return;
    const now = Date.now();
    if (!force && (now - this.lastLevelEmitMs) < MIC_LEVEL_THROTTLE_MS) return;
    const clamped = capturing && Number.isFinite(level)
      ? Math.min(1, Math.max(0, level))
      : 0;
    this.lastLevelEmitMs = now;
    this.lastLevelActive = capturing;
    cb(clamped, capturing);
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) {
      this.emitMicLevel(0, false, true);
    }
  }

  isMuted(): boolean {
    return this.muted;
  }

  /** Resume suspended capture/playback AudioContexts when returning from background. */
  async resume(): Promise<void> {
    if (this.disposed) return;
    if (this.captureCtx && this.captureCtx.state === 'suspended') {
      await this.captureCtx.resume().catch(() => {});
    }
    if (this.playbackCtx && this.playbackCtx.state === 'suspended') {
      await this.playbackCtx.resume().catch(() => {});
    }
  }

  /**
   * Returns true while audio playback buffers are actively playing OR within
   * `tailMs` after playback completion to prevent speaker echo feedback.
   * Immediately cleared by `interrupt()`.
   */
  isPlaybackActive(tailMs = 350): boolean {
    if (this.disposed || this.tailSuppressed || !this.hasEnqueuedPlayback) return false;
    if (this.activeSources.size > 0) return true;
    const endWallMs = Math.max(this.scheduledEndWallMs, this.lastPlaybackEndedAtMs);
    if (endWallMs <= 0) return false;
    return Date.now() < endWallMs + Math.max(0, tailMs);
  }

  async startCapture(options: LiveAudioCaptureOptions): Promise<boolean> {
    if (this.disposed) return false;
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      options.onError?.(new Error('microphone_unsupported'));
      return false;
    }
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      options.onError?.(new Error('audio_context_unsupported'));
      return false;
    }

    const targetRate = options.sampleRate ?? LIVE_MIC_SAMPLE_RATE;
    const encoding = options.encoding ?? 'int16le';

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
      if (this.disposed) {
        for (const t of stream.getTracks()) t.stop();
        return false;
      }
      this.micStream = stream;
      const ctx = new AudioCtx({ sampleRate: targetRate });
      this.captureCtx = ctx;
      const source = ctx.createMediaStreamSource(stream);
      this.micSource = source;
      this.onInputLevel = options.onInputLevel ?? null;
      this.lastLevelEmitMs = 0;
      this.lastLevelActive = false;

      const emitSamples = (raw: Float32Array) => {
        if (this.disposed) return;
        if (this.muted || options.shouldSuppressCapture?.()) {
          if (this.lastLevelActive) {
            this.emitMicLevel(0, false, true);
          }
          return;
        }
        if (this.onInputLevel) {
          let sumSq = 0;
          for (let i = 0; i < raw.length; i += 1) {
            const sample = raw[i]!;
            sumSq += sample * sample;
          }
          const rms = Math.sqrt(sumSq / raw.length);
          this.emitMicLevel(rms * 4.5, true, false);
        }
        const pcm = resampleFloat32(raw, ctx.sampleRate, targetRate);
        options.onChunk(encodePcmBase64(pcm, encoding), targetRate);
      };

      // Use ScriptProcessorNode as universal zero-blob-CSP fallback when AudioWorklet isn't loaded.
      const processor = ctx.createScriptProcessor(4_096, 1, 1);
      processor.onaudioprocess = (event) => {
        const channel = event.inputBuffer.getChannelData(0);
        if (channel && channel.length > 0) emitSamples(channel);
      };
      source.connect(processor);
      processor.connect(ctx.destination);
      this.processorNode = processor;
      if (ctx.state === 'suspended') {
        await ctx.resume().catch(() => {});
      }
      return true;
    } catch (err) {
      options.onError?.(err instanceof Error ? err : new Error('microphone_denied'));
      return false;
    }
  }

  enqueuePlayback(
    pcmBase64: string,
    sampleRate = LIVE_PLAYBACK_SAMPLE_RATE,
    encoding: LivePcmEncoding = 'int16le',
  ): void {
    if (this.disposed || !pcmBase64) return;
    const AudioCtx = typeof window !== 'undefined'
      ? (window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
      : undefined;
    if (!AudioCtx) return;

    if (!this.playbackCtx || this.playbackCtx.state === 'closed') {
      this.playbackCtx = new AudioCtx({ sampleRate });
      this.nextPlaybackTime = this.playbackCtx.currentTime;
    }
    const ctx = this.playbackCtx;
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }

    const samples = decodePcmFloat32(pcmBase64, encoding);
    if (samples.length === 0) return;

    const buffer = ctx.createBuffer(1, samples.length, sampleRate);
    buffer.copyToChannel(samples, 0);
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(ctx.destination);
    const startAt = Math.max(ctx.currentTime, this.nextPlaybackTime);
    this.nextPlaybackTime = startAt + buffer.duration;
    this.hasEnqueuedPlayback = true;
    this.tailSuppressed = false;
    const remainingMs = Math.max(0, (this.nextPlaybackTime - ctx.currentTime) * 1_000);
    this.scheduledEndWallMs = Math.max(this.scheduledEndWallMs, Date.now() + remainingMs);
    this.activeSources.add(node);
    node.addEventListener('ended', () => {
      this.activeSources.delete(node);
      if (this.activeSources.size === 0 && !this.tailSuppressed) {
        this.lastPlaybackEndedAtMs = Date.now();
      }
    });
    node.start(startAt);
  }

  interrupt(): void {
    for (const node of this.activeSources) {
      try {
        node.stop();
        node.disconnect();
      } catch {
        // Ignore already-ended nodes.
      }
    }
    this.activeSources.clear();
    this.tailSuppressed = true;
    this.scheduledEndWallMs = 0;
    this.lastPlaybackEndedAtMs = 0;
    if (this.playbackCtx) {
      this.nextPlaybackTime = this.playbackCtx.currentTime;
    }
  }

  stopCapture(): void {
    this.emitMicLevel(0, false, true);
    this.onInputLevel = null;
    this.lastLevelEmitMs = 0;
    this.lastLevelActive = false;
    if (this.processorNode) {
      this.processorNode.onaudioprocess = null;
      try {
        this.processorNode.disconnect();
      } catch {
        // Ignore.
      }
      this.processorNode = null;
    }
    if (this.workletNode) {
      try {
        this.workletNode.disconnect();
      } catch {
        // Ignore.
      }
      this.workletNode = null;
    }
    if (this.micSource) {
      try {
        this.micSource.disconnect();
      } catch {
        // Ignore.
      }
      this.micSource = null;
    }
    if (this.micStream) {
      for (const track of this.micStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore.
        }
      }
      this.micStream = null;
    }
    if (this.captureCtx) {
      const ctx = this.captureCtx;
      this.captureCtx = null;
      void ctx.close().catch(() => {});
    }
  }

  dispose(): void {
    this.disposed = true;
    this.interrupt();
    this.stopCapture();
    if (this.playbackCtx) {
      const ctx = this.playbackCtx;
      this.playbackCtx = null;
      void ctx.close().catch(() => {});
    }
  }
}
