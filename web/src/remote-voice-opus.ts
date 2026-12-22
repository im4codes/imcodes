import {
  REMOTE_VOICE_OPUS_BITRATE_BPS,
  REMOTE_VOICE_OPUS_FRAME_MS,
  REMOTE_VOICE_OPUS_FRAME_SAMPLES,
  REMOTE_VOICE_SAMPLE_RATE,
} from '@shared/remote-voice.js';

export interface RemoteVoiceOpusEncoder {
  readonly sampleRate: number;
  readonly frameSamples: number;
  readonly frameDurationMs: number;
  readonly lookaheadInputSamples: number;
  readonly lookahead48k: number;
  /** Encode a complete 20ms mono Int16 frame (320 samples at 16 kHz) to a raw Opus packet. */
  encodeFrame(frame: Int16Array): Uint8Array;
  /** Zero-pad a short trailing frame (<320 samples) to 20ms and encode it. */
  encodePaddedTail(tail: Int16Array): Uint8Array;
  /**
   * Flush trailing samples plus encoder lookahead as zero-padded 20ms packets so
   * even frame-aligned inputs preserve 100% of their final valid samples.
   */
  flushWithLookahead(tail: Int16Array): Uint8Array[];
  free(): void;
}

export interface RemoteVoiceOpusDecoder {
  readonly sampleRate: number;
  /** Decode a raw Opus packet into mono 16 kHz Int16 PCM samples. */
  decodePacket(packet: Uint8Array): Int16Array;
  free(): void;
}

type LibopusModule = typeof import('libopus-wasm');

let cachedModulePromise: Promise<LibopusModule | null> | null = null;
let opusUnavailableForSession = false;

/**
 * Lazily load `libopus-wasm` via dynamic `import()` so Opus stays out of the
 * initial synchronous web bundle. Never throws on unsupported environments.
 */
async function loadLibopusModule(): Promise<LibopusModule | null> {
  if (opusUnavailableForSession) return null;
  if (!cachedModulePromise) {
    cachedModulePromise = (async () => {
      try {
        const mod = await import('libopus-wasm');
        if (typeof mod.loadLibopus === 'function') {
          await mod.loadLibopus();
        }
        return mod;
      } catch {
        opusUnavailableForSession = true;
        return null;
      }
    })();
  }
  return cachedModulePromise;
}

export function resetOpusLoaderCacheForTesting(): void {
  cachedModulePromise = null;
  opusUnavailableForSession = false;
}

/**
 * Create a 16 kHz mono 24 kbps VoIP Opus encoder (20 ms frames = 320 samples).
 * Returns `null` if WASM/Opus cannot be initialized in the current runtime.
 */
export async function createRemoteVoiceOpusEncoder(options?: {
  bitrateBps?: number;
  sampleRate?: 16000;
}): Promise<RemoteVoiceOpusEncoder | null> {
  const mod = await loadLibopusModule();
  if (!mod) return null;

  const sampleRate = options?.sampleRate ?? REMOTE_VOICE_SAMPLE_RATE;
  const frameSamples = REMOTE_VOICE_OPUS_FRAME_SAMPLES;
  const bitrateBps = options?.bitrateBps ?? REMOTE_VOICE_OPUS_BITRATE_BPS;

  let handle: ReturnType<LibopusModule['createEncoder']> extends Promise<infer T> ? T : never;
  try {
    handle = await mod.createEncoder({
      sampleRate: sampleRate as 16000,
      channels: 1,
      frameSize: frameSamples,
      application: mod.Application.Voip,
      signal: mod.Signal.Voice,
      bitrate: bitrateBps,
    });
  } catch {
    return null;
  }

  let freed = false;
  let lookaheadInputSamples = Math.round((312 * sampleRate) / 48_000);
  try {
    const la = handle.getLookahead();
    if (Number.isFinite(la) && la >= 0) {
      lookaheadInputSamples = Math.round(la);
    }
  } catch {
    // Keep default RFC 7845 pre-skip fallback.
  }
  const lookahead48k = Math.round(lookaheadInputSamples * (48_000 / sampleRate));

  const reusableTail = new Int16Array(frameSamples);

  return {
    sampleRate,
    frameSamples,
    frameDurationMs: REMOTE_VOICE_OPUS_FRAME_MS,
    lookaheadInputSamples,
    lookahead48k,
    encodeFrame(frame: Int16Array): Uint8Array {
      if (freed) {
        throw new Error('opus_encoder_freed');
      }
      if (frame.length !== frameSamples) {
        throw new Error(`opus_invalid_frame_length:${frame.length}`);
      }
      // Copy out of WASM linear memory view so subsequent encode calls cannot overwrite queued packets.
      const encoded = handle.encode(frame, { frameSize: frameSamples });
      return new Uint8Array(encoded);
    },
    encodePaddedTail(tail: Int16Array): Uint8Array {
      if (freed) {
        throw new Error('opus_encoder_freed');
      }
      reusableTail.fill(0);
      const copyLen = Math.min(tail.length, frameSamples);
      for (let i = 0; i < copyLen; i += 1) {
        reusableTail[i] = tail[i]!;
      }
      const encoded = handle.encode(reusableTail, { frameSize: frameSamples });
      return new Uint8Array(encoded);
    },
    flushWithLookahead(tail: Int16Array): Uint8Array[] {
      if (freed) {
        throw new Error('opus_encoder_freed');
      }
      const out: Uint8Array[] = [];
      const totalPadded = tail.length + lookaheadInputSamples;
      if (totalPadded <= 0) return out;
      const numFrames = Math.ceil(totalPadded / frameSamples);
      for (let f = 0; f < numFrames; f += 1) {
        const start = f * frameSamples;
        reusableTail.fill(0);
        if (start < tail.length) {
          const copyLen = Math.min(frameSamples, tail.length - start);
          for (let i = 0; i < copyLen; i += 1) {
            reusableTail[i] = tail[start + i]!;
          }
        }
        const encoded = handle.encode(reusableTail, { frameSize: frameSamples });
        out.push(new Uint8Array(encoded));
      }
      return out;
    },
    free(): void {
      if (freed) return;
      freed = true;
      try {
        handle.free();
      } catch {
        // Ignore cleanup failures.
      }
    },
  };
}

/**
 * Create a 16 kHz mono Opus decoder. Returns `null` if WASM/Opus is unavailable.
 */
export async function createRemoteVoiceOpusDecoder(options?: {
  sampleRate?: 16000;
}): Promise<RemoteVoiceOpusDecoder | null> {
  const mod = await loadLibopusModule();
  if (!mod) return null;

  const sampleRate = options?.sampleRate ?? REMOTE_VOICE_SAMPLE_RATE;
  let handle: ReturnType<LibopusModule['createDecoder']> extends Promise<infer T> ? T : never;
  try {
    handle = await mod.createDecoder({
      sampleRate: sampleRate as 16000,
      channels: 1,
    });
  } catch {
    return null;
  }

  let freed = false;
  return {
    sampleRate,
    decodePacket(packet: Uint8Array): Int16Array {
      if (freed) {
        throw new Error('opus_decoder_freed');
      }
      const decoded = handle.decode(packet);
      return new Int16Array(decoded);
    },
    free(): void {
      if (freed) return;
      freed = true;
      try {
        handle.free();
      } catch {
        // Ignore cleanup failures.
      }
    },
  };
}

/**
 * Lightweight runtime probe for whether lazy WASM Opus can initialize.
 * Does NOT permanently block retries if called during transient issues.
 */
export async function probeRemoteVoiceOpusAvailable(): Promise<boolean> {
  const mod = await loadLibopusModule();
  return mod !== null;
}

export function encodeBytesToBase64(bytes: Uint8Array): string {
  if (typeof btoa === 'function') {
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + chunkSize)));
    }
    return btoa(binary);
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

export function decodeBase64ToBytes(base64: string): Uint8Array {
  if (typeof atob === 'function') {
    const binary = atob(base64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  }
  const buf = Buffer.from(base64, 'base64');
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export function concatInt16Arrays(chunks: readonly Int16Array[]): Int16Array {
  if (chunks.length === 0) return new Int16Array(0);
  if (chunks.length === 1) return chunks[0]!;
  let total = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    total += chunks[i]!.length;
  }
  const out = new Int16Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    const c = chunks[i]!;
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}
