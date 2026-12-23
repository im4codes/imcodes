/**
 * Pure TypeScript, zero-dependency RFC 3533 (OGG) / RFC 7845 (Ogg Opus) muxer.
 *
 * Works identically in Node, browsers (including iOS WKWebView), and Electron
 * without requiring native bindings or external binaries such as ffmpeg.
 */

export const OGG_OPUS_INTERNAL_SAMPLE_RATE = 48_000;
export const OGG_OPUS_DEFAULT_INPUT_SAMPLE_RATE = 16_000;
export const OGG_OPUS_DEFAULT_CHANNELS = 1;
export const OGG_OPUS_DEFAULT_PRE_SKIP = 312; // Standard 6.5ms libopus lookahead at 48 kHz
export const OGG_OPUS_DEFAULT_FRAME_DURATION_MS = 20;
export const OGG_OPUS_DEFAULT_VENDOR = 'imcodes';

const OGG_PAGE_HEADER_SIZE = 27;
const OGG_MAX_SEGMENTS_PER_PAGE = 255;
const OGG_HEADER_TYPE_CONTINUATION = 0x01;
const OGG_HEADER_TYPE_BOS = 0x02;
const OGG_HEADER_TYPE_EOS = 0x04;
const OGG_DEFAULT_SERIAL = 0x494d434f; // 'IMCO'

// Precomputed table for standard non-reflected OGG CRC32 (polynomial 0x04c11db7, init 0, xor 0).
const OGG_CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let r = i << 24;
  for (let j = 0; j < 8; j += 1) {
    r = (r & 0x80000000) !== 0 ? ((r << 1) ^ 0x04c11db7) : (r << 1);
  }
  OGG_CRC32_TABLE[i] = r >>> 0;
}

/**
 * Compute the RFC 3533 non-reflected CRC-32 checksum over `data`.
 */
export function oggCrc32(data: Uint8Array, initial = 0): number {
  let crc = initial >>> 0;
  for (let i = 0; i < data.length; i += 1) {
    const idx = ((crc >>> 24) ^ data[i]!) & 0xff;
    crc = (((crc << 8) >>> 0) ^ OGG_CRC32_TABLE[idx]!) >>> 0;
  }
  return crc >>> 0;
}

function writeUInt16LE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >>> 8) & 0xff;
}

function writeUInt32LE(buf: Uint8Array, offset: number, value: number): void {
  const v = value >>> 0;
  buf[offset] = v & 0xff;
  buf[offset + 1] = (v >>> 8) & 0xff;
  buf[offset + 2] = (v >>> 16) & 0xff;
  buf[offset + 3] = (v >>> 24) & 0xff;
}

function writeInt64GranuleLE(buf: Uint8Array, offset: number, value: number): void {
  if (value < 0) {
    // RFC 3533 -1 (0xffffffffffffffff) indicates no packet finished on this page.
    buf.fill(0xff, offset, offset + 8);
    return;
  }
  const safe = Math.max(0, Math.floor(value));
  const lo = safe >>> 0;
  const hi = Math.floor(safe / 0x100000000) >>> 0;
  writeUInt32LE(buf, offset, lo);
  writeUInt32LE(buf, offset + 4, hi);
}

function encodeAscii(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i += 1) {
    out[i] = str.charCodeAt(i) & 0x7f;
  }
  return out;
}

const textEncoder = new TextEncoder();

export function buildOpusHeadPacket(options?: {
  channels?: number;
  preSkip?: number;
  inputSampleRate?: number;
  outputGain?: number;
}): Uint8Array {
  const channels = Math.max(1, Math.min(255, Math.trunc(options?.channels ?? OGG_OPUS_DEFAULT_CHANNELS)));
  const preSkip = Math.max(0, Math.min(0xffff, Math.trunc(options?.preSkip ?? OGG_OPUS_DEFAULT_PRE_SKIP)));
  const inputSampleRate = Math.max(0, Math.trunc(options?.inputSampleRate ?? OGG_OPUS_DEFAULT_INPUT_SAMPLE_RATE));
  const outputGain = Math.max(-32768, Math.min(32767, Math.trunc(options?.outputGain ?? 0)));

  const packet = new Uint8Array(19);
  packet.set(encodeAscii('OpusHead'), 0);
  packet[8] = 1; // Version
  packet[9] = channels;
  writeUInt16LE(packet, 10, preSkip);
  writeUInt32LE(packet, 12, inputSampleRate);
  writeUInt16LE(packet, 16, outputGain & 0xffff);
  packet[18] = 0; // Channel mapping family 0 (mono / stereo)
  return packet;
}

export function buildOpusTagsPacket(vendor = OGG_OPUS_DEFAULT_VENDOR): Uint8Array {
  const vendorBytes = textEncoder.encode(vendor);
  const packet = new Uint8Array(8 + 4 + vendorBytes.length + 4);
  packet.set(encodeAscii('OpusTags'), 0);
  writeUInt32LE(packet, 8, vendorBytes.length);
  packet.set(vendorBytes, 12);
  writeUInt32LE(packet, 12 + vendorBytes.length, 0); // 0 user comments
  return packet;
}

function buildOggPage(
  segments: readonly number[],
  bodySlices: readonly Uint8Array[],
  bodyByteLength: number,
  headerType: number,
  granulePos: number,
  serialNumber: number,
  pageSequence: number,
): Uint8Array {
  const segCount = segments.length;
  const headerLen = OGG_PAGE_HEADER_SIZE + segCount;
  const page = new Uint8Array(headerLen + bodyByteLength);

  // 'OggS'
  page[0] = 0x4f;
  page[1] = 0x67;
  page[2] = 0x67;
  page[3] = 0x53;
  page[4] = 0; // Stream structure version
  page[5] = headerType & 0xff;
  writeInt64GranuleLE(page, 6, granulePos);
  writeUInt32LE(page, 14, serialNumber);
  writeUInt32LE(page, 18, pageSequence);
  // Checksum bytes 22..25 stay 0 while computing CRC.
  page[26] = segCount;
  for (let i = 0; i < segCount; i += 1) {
    page[OGG_PAGE_HEADER_SIZE + i] = segments[i]!;
  }
  let cursor = headerLen;
  for (let i = 0; i < bodySlices.length; i += 1) {
    const slice = bodySlices[i]!;
    page.set(slice, cursor);
    cursor += slice.byteLength;
  }
  writeUInt32LE(page, 22, oggCrc32(page));
  return page;
}

export interface MuxOpusToOggOptions {
  /** Original capture sample rate written to OpusHead (default 16000). */
  inputSampleRate?: number;
  /** Number of channels written to OpusHead (default 1). */
  channels?: number;
  /** Pre-skip in 48 kHz samples written to OpusHead (default 312). */
  preSkip?: number;
  /** Per-packet audio duration in ms used for 48 kHz granule progression (default 20). */
  frameDurationMs?: number;
  /** OGG bitstream serial number (default 'IMCO'). */
  serialNumber?: number;
  /** Vendor string written to OpusTags (default 'imcodes'). */
  vendor?: string;
  /** Optional explicit total granule position (48 kHz samples, excluding pre-skip). */
  totalSamples48k?: number;
}

/**
 * Mux raw Opus packets into a complete, RFC 7845 / RFC 3533 compliant OGG/Opus stream.
 *
 * Properly emits:
 * - BOS page containing `OpusHead`
 * - `OpusTags` page
 * - One or more audio pages respecting the 255 lacing segment per-page limit
 * - Continuation header flags & `-1` granule position when a packet spans page boundaries
 * - EOS flag on the final page with 48 kHz granule position including `preSkip`
 */
export function muxOpusPacketsToOgg(
  packets: readonly Uint8Array[],
  options: MuxOpusToOggOptions = {},
): Uint8Array {
  const validPackets: Uint8Array[] = [];
  for (let i = 0; i < packets.length; i += 1) {
    const pkt = packets[i];
    if (pkt && pkt.byteLength > 0) {
      validPackets.push(pkt);
    }
  }
  if (validPackets.length === 0) {
    return new Uint8Array(0);
  }

  const inputSampleRate = options.inputSampleRate ?? OGG_OPUS_DEFAULT_INPUT_SAMPLE_RATE;
  const channels = options.channels ?? OGG_OPUS_DEFAULT_CHANNELS;
  const preSkip = Math.max(0, Math.trunc(options.preSkip ?? OGG_OPUS_DEFAULT_PRE_SKIP));
  const frameDurationMs = options.frameDurationMs ?? OGG_OPUS_DEFAULT_FRAME_DURATION_MS;
  const serialNumber = options.serialNumber ?? OGG_DEFAULT_SERIAL;
  const vendor = options.vendor ?? OGG_OPUS_DEFAULT_VENDOR;

  const granulePerPacket = Math.max(1, Math.round((frameDurationMs * OGG_OPUS_INTERNAL_SAMPLE_RATE) / 1000));

  const pages: Uint8Array[] = [];
  let pageSeq = 0;

  // Page 0: OpusHead (BOS)
  const opusHead = buildOpusHeadPacket({ channels, preSkip, inputSampleRate });
  pages.push(
    buildOggPage(
      [opusHead.byteLength],
      [opusHead],
      opusHead.byteLength,
      OGG_HEADER_TYPE_BOS,
      0,
      serialNumber,
      pageSeq++,
    ),
  );

  // Page 1: OpusTags
  const opusTags = buildOpusTagsPacket(vendor);
  pages.push(
    buildOggPage(
      [opusTags.byteLength],
      [opusTags],
      opusTags.byteLength,
      0,
      0,
      serialNumber,
      pageSeq++,
    ),
  );

  // Page 2+: Audio packets (strictly <= 255 lacing segments per page)
  let segs: number[] = [];
  let slices: Uint8Array[] = [];
  let bodyLen = 0;
  let pageStartsWithContinuation = false;
  let pageHasCompletedPacket = false;
  let pageGranule = 0;
  let cumulativeSamples48k = 0;

  const flushAudioPage = (isEos: boolean): void => {
    if (segs.length === 0) return;
    let headerType = 0;
    if (pageStartsWithContinuation) headerType |= OGG_HEADER_TYPE_CONTINUATION;
    if (isEos) headerType |= OGG_HEADER_TYPE_EOS;
    // RFC 7845 Section 4: granule position MUST NOT exceed the actual decoded 48 kHz samples
    // carried by packets completed up to this page.
    let granule: number;
    if (!pageHasCompletedPacket) {
      granule = -1;
    } else if (isEos && options.totalSamples48k !== undefined) {
      const requested = preSkip + Math.max(0, Math.trunc(options.totalSamples48k));
      granule = Math.min(cumulativeSamples48k, requested);
    } else {
      granule = pageGranule;
    }
    pages.push(
      buildOggPage(
        segs,
        slices,
        bodyLen,
        headerType,
        granule,
        serialNumber,
        pageSeq++,
      ),
    );
    segs = [];
    slices = [];
    bodyLen = 0;
    pageHasCompletedPacket = false;
  };

  for (let p = 0; p < validPackets.length; p += 1) {
    const packet = validPackets[p]!;
    const isLastPacket = p === validPackets.length - 1;
    cumulativeSamples48k += granulePerPacket;

    let offset = 0;
    let firstSliceOfPacket = true;
    while (true) {
      if (segs.length >= OGG_MAX_SEGMENTS_PER_PAGE) {
        flushAudioPage(false);
        pageStartsWithContinuation = !firstSliceOfPacket;
      }

      const remaining = packet.byteLength - offset;
      if (remaining >= 255) {
        segs.push(255);
        slices.push(packet.subarray(offset, offset + 255));
        bodyLen += 255;
        offset += 255;
        firstSliceOfPacket = false;
      } else {
        segs.push(remaining);
        if (remaining > 0) {
          slices.push(packet.subarray(offset, offset + remaining));
          bodyLen += remaining;
        }
        pageHasCompletedPacket = true;
        pageGranule = cumulativeSamples48k;
        break;
      }
    }

    if (isLastPacket) {
      flushAudioPage(true);
    }
  }

  let totalBytes = 0;
  for (let i = 0; i < pages.length; i += 1) {
    totalBytes += pages[i]!.byteLength;
  }
  const out = new Uint8Array(totalBytes);
  let cursor = 0;
  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i]!;
    out.set(page, cursor);
    cursor += page.byteLength;
  }
  return out;
}
