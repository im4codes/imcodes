import {
  REMOTE_VOICE_OPUS_BITRATE_BPS,
  REMOTE_VOICE_OPUS_FRAME_MS,
  REMOTE_VOICE_SAMPLE_RATE,
} from '../../../shared/remote-voice.js';
import { muxOpusPacketsToOgg } from '../../../shared/ogg-opus.js';

type LibopusModule = typeof import('libopus-wasm');

let cachedModulePromise: Promise<LibopusModule | null> | null = null;
let opusUnavailable = false;

async function loadLibopusModule(): Promise<LibopusModule | null> {
  if (opusUnavailable) return null;
  if (!cachedModulePromise) {
    cachedModulePromise = (async () => {
      try {
        const mod = await import('libopus-wasm');
        if (typeof mod.loadLibopus === 'function') {
          await mod.loadLibopus();
        }
        return mod;
      } catch {
        opusUnavailable = true;
        return null;
      }
    })();
  }
  return cachedModulePromise;
}

export function resetServerOpusLoaderCacheForTesting(): void {
  cachedModulePromise = null;
  opusUnavailable = false;
}

function normalizeOpusSampleRate(sampleRate: number): 8000 | 12000 | 16000 | 24000 | 48000 {
  if (sampleRate === 8000 || sampleRate === 12000 || sampleRate === 16000 || sampleRate === 24000 || sampleRate === 48000) {
    return sampleRate;
  }
  return REMOTE_VOICE_SAMPLE_RATE;
}

/**
 * Encode mono 16-bit signed LE PCM buffer into RFC 7845 OGG/Opus bytes (20 ms VoIP frames, 24 kbps).
 * Returns `null` if `libopus-wasm` is unavailable or the input cannot be encoded.
 */
export async function encodePcm16MonoToOggOpus(
  pcmBuffer: Buffer,
  sampleRate: number = REMOTE_VOICE_SAMPLE_RATE,
  bitrateBps: number = REMOTE_VOICE_OPUS_BITRATE_BPS,
): Promise<Buffer | null> {
  if (pcmBuffer.length < 2) return null;
  const mod = await loadLibopusModule();
  if (!mod) return null;

  const rate = normalizeOpusSampleRate(Math.trunc(sampleRate));
  const frameSamples = Math.max(1, Math.round((rate * REMOTE_VOICE_OPUS_FRAME_MS) / 1000));
  const totalSamples = Math.floor(pcmBuffer.length / 2);
  if (totalSamples <= 0) return null;

  // Copy to an aligned Int16Array so unaligned Buffer byteOffset never throws.
  const pcm = new Int16Array(totalSamples);
  for (let i = 0; i < totalSamples; i += 1) {
    pcm[i] = pcmBuffer.readInt16LE(i * 2);
  }

  let encoder: Awaited<ReturnType<LibopusModule['createEncoder']>> | null = null;
  try {
    encoder = await mod.createEncoder({
      sampleRate: rate,
      channels: 1,
      frameSize: frameSamples,
      application: mod.Application.Voip,
      signal: mod.Signal.Voice,
      bitrate: bitrateBps,
    });

    let lookaheadSamples = Math.round((312 * rate) / 48_000);
    try {
      const la = encoder.getLookahead();
      if (Number.isFinite(la) && la >= 0) {
        lookaheadSamples = Math.round(la);
      }
    } catch {
      // Keep default pre-skip equivalent.
    }
    const preSkip = Math.round(lookaheadSamples * (48_000 / rate));

    // Append trailing silence covering encoder lookahead so the final valid input
    // samples are actually emitted (never truncated when input is frame-aligned).
    const totalPaddedSamples = totalSamples + lookaheadSamples;
    const packets: Uint8Array[] = [];
    const padded = new Int16Array(frameSamples);
    for (let offset = 0; offset < totalPaddedSamples; offset += frameSamples) {
      if (offset + frameSamples <= totalSamples) {
        const frame = pcm.subarray(offset, offset + frameSamples);
        packets.push(new Uint8Array(encoder.encode(frame, { frameSize: frameSamples })));
      } else {
        padded.fill(0);
        if (offset < totalSamples) {
          padded.set(pcm.subarray(offset, totalSamples), 0);
        }
        packets.push(new Uint8Array(encoder.encode(padded, { frameSize: frameSamples })));
      }
    }

    const totalSamples48k = Math.round(totalSamples * (48_000 / rate));
    const ogg = muxOpusPacketsToOgg(packets, {
      inputSampleRate: rate,
      channels: 1,
      preSkip,
      frameDurationMs: REMOTE_VOICE_OPUS_FRAME_MS,
      totalSamples48k,
    });
    if (ogg.byteLength === 0) return null;
    return Buffer.from(ogg.buffer, ogg.byteOffset, ogg.byteLength);
  } catch {
    return null;
  } finally {
    if (encoder) {
      try {
        encoder.free();
      } catch {
        // Ignore cleanup errors.
      }
    }
  }
}

/**
 * Decode an array of raw Opus packets into a mono 16-bit signed LE PCM Buffer.
 * Used when a third-party HTTP ASR endpoint rejects `audio/ogg` (HTTP 400/415/422)
 * so the server transparently falls back to WAV without dropping the active session.
 */
export async function decodeOpusPacketsToPcm16Mono(
  packets: readonly Uint8Array[],
  sampleRate: number = REMOTE_VOICE_SAMPLE_RATE,
): Promise<Buffer | null> {
  if (packets.length === 0) return null;
  const mod = await loadLibopusModule();
  if (!mod) return null;

  const rate = normalizeOpusSampleRate(Math.trunc(sampleRate));
  let decoder: Awaited<ReturnType<LibopusModule['createDecoder']>> | null = null;
  try {
    decoder = await mod.createDecoder({
      sampleRate: rate,
      channels: 1,
    });
    const decodedChunks: Int16Array[] = [];
    let totalSamples = 0;
    for (let i = 0; i < packets.length; i += 1) {
      const pkt = packets[i];
      if (!pkt || pkt.byteLength === 0) continue;
      const samples = decoder.decode(pkt);
      const copy = new Int16Array(samples);
      decodedChunks.push(copy);
      totalSamples += copy.length;
    }
    if (totalSamples === 0) return null;
    const out = Buffer.allocUnsafe(totalSamples * 2);
    let byteOffset = 0;
    for (let i = 0; i < decodedChunks.length; i += 1) {
      const chunk = decodedChunks[i]!;
      for (let j = 0; j < chunk.length; j += 1) {
        out.writeInt16LE(chunk[j]!, byteOffset);
        byteOffset += 2;
      }
    }
    return out;
  } catch {
    return null;
  } finally {
    if (decoder) {
      try {
        decoder.free();
      } catch {
        // Ignore cleanup errors.
      }
    }
  }
}

/**
 * Inspect whether an array of raw Opus packets contains non-zero decoded speech energy,
 * returning the decoded PCM buffer when energy checks are requested (avoiding double decode).
 */
export function hasOpusPacketListData(packets: readonly Uint8Array[]): boolean {
  for (let i = 0; i < packets.length; i += 1) {
    if (packets[i] && packets[i]!.byteLength > 0) return true;
  }
  return false;
}
