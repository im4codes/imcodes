import { describe, expect, it } from 'vitest';
import {
  buildOpusHeadPacket,
  buildOpusTagsPacket,
  muxOpusPacketsToOgg,
  oggCrc32,
} from '../../shared/ogg-opus.js';
import {
  REMOTE_VOICE_ERROR_CODES,
  REMOTE_VOICE_OPUS_MAX_PACKET_BYTES,
  REMOTE_VOICE_OPUS_MAX_PACKETS_PER_FRAME,
  inspectOpusPacketDurationMs,
  negotiateRemoteVoiceCodec,
  parseRemoteVoiceInboundFrame,
  sanitizeRemoteVoiceSupportedCodecs,
} from '../../shared/remote-voice.js';

interface ParsedOggPage {
  version: number;
  headerType: number;
  granulePos: bigint;
  serial: number;
  pageSeq: number;
  storedCrc: number;
  computedCrc: number;
  segments: number[];
  body: Uint8Array;
}

function parseOggPages(ogg: Uint8Array): ParsedOggPage[] {
  const pages: ParsedOggPage[] = [];
  const view = new DataView(ogg.buffer, ogg.byteOffset, ogg.byteLength);
  let offset = 0;
  while (offset < ogg.byteLength) {
    expect(String.fromCharCode(ogg[offset]!, ogg[offset + 1]!, ogg[offset + 2]!, ogg[offset + 3]!)).toBe('OggS');
    const version = ogg[offset + 4]!;
    const headerType = ogg[offset + 5]!;
    const granulePos = view.getBigInt64(offset + 6, true);
    const serial = view.getUint32(offset + 14, true);
    const pageSeq = view.getUint32(offset + 18, true);
    const storedCrc = view.getUint32(offset + 22, true);
    const segCount = ogg[offset + 26]!;
    const segments: number[] = [];
    let bodyLen = 0;
    for (let i = 0; i < segCount; i += 1) {
      const s = ogg[offset + 27 + i]!;
      segments.push(s);
      bodyLen += s;
    }
    const pageLen = 27 + segCount + bodyLen;
    const rawPageCopy = new Uint8Array(ogg.subarray(offset, offset + pageLen));
    rawPageCopy[22] = 0;
    rawPageCopy[23] = 0;
    rawPageCopy[24] = 0;
    rawPageCopy[25] = 0;
    const computedCrc = oggCrc32(rawPageCopy);
    const body = ogg.subarray(offset + 27 + segCount, offset + pageLen);
    pages.push({ version, headerType, granulePos, serial, pageSeq, storedCrc, computedCrc, segments, body });
    offset += pageLen;
  }
  expect(offset).toBe(ogg.byteLength);
  return pages;
}

describe('shared/ogg-opus RFC 7845 / RFC 3533 muxer', () => {
  it('computes standard non-reflected OGG CRC32 (poly 0x04c11db7)', () => {
    // OGG RFC 3533 uses poly 0x04c11db7, init 0, xor 0 ("123456789" -> 0x89a1897f).
    // With init 0xffffffff it equals CRC-32/MPEG-2 ("123456789" -> 0x0376e6e7).
    const vec = new TextEncoder().encode('123456789');
    expect(oggCrc32(vec)).toBe(0x89a1897f);
    expect(oggCrc32(vec, 0xffffffff)).toBe(0x0376e6e7);
  });

  it('builds valid OpusHead and OpusTags header packets', () => {
    const head = buildOpusHeadPacket({ channels: 1, preSkip: 312, inputSampleRate: 16_000 });
    expect(head.byteLength).toBe(19);
    expect(new TextDecoder().decode(head.subarray(0, 8))).toBe('OpusHead');
    expect(head[8]).toBe(1);
    expect(head[9]).toBe(1);
    const headView = new DataView(head.buffer, head.byteOffset, head.byteLength);
    expect(headView.getUint16(10, true)).toBe(312);
    expect(headView.getUint32(12, true)).toBe(16_000);
    expect(headView.getInt16(16, true)).toBe(0);
    expect(head[18]).toBe(0);

    const tags = buildOpusTagsPacket('imcodes-test');
    expect(new TextDecoder().decode(tags.subarray(0, 8))).toBe('OpusTags');
    const tagsView = new DataView(tags.buffer, tags.byteOffset, tags.byteLength);
    const vendorLen = tagsView.getUint32(8, true);
    expect(new TextDecoder().decode(tags.subarray(12, 12 + vendorLen))).toBe('imcodes-test');
    expect(tagsView.getUint32(12 + vendorLen, true)).toBe(0);
  });

  it('returns empty buffer when given no valid packets', () => {
    expect(muxOpusPacketsToOgg([]).byteLength).toBe(0);
    expect(muxOpusPacketsToOgg([new Uint8Array(0)]).byteLength).toBe(0);
  });

  it('muxes short streams with valid BOS, OpusHead, OpusTags, granule ticks, CRCs, and EOS', () => {
    const packets = [
      new Uint8Array(60).fill(0x48),
      new Uint8Array(62).fill(0x49),
      new Uint8Array(58).fill(0x4a),
    ];
    const ogg = muxOpusPacketsToOgg(packets, {
      inputSampleRate: 16_000,
      channels: 1,
      preSkip: 312,
      frameDurationMs: 20,
      serialNumber: 0x12345678,
    });
    const pages = parseOggPages(ogg);
    expect(pages).toHaveLength(3);

    expect(pages[0]!.headerType).toBe(0x02); // BOS
    expect(pages[0]!.granulePos).toBe(0n);
    expect(pages[0]!.pageSeq).toBe(0);
    expect(pages[0]!.serial).toBe(0x12345678);
    expect(pages[0]!.storedCrc).toBe(pages[0]!.computedCrc);
    expect(new TextDecoder().decode(pages[0]!.body.subarray(0, 8))).toBe('OpusHead');

    expect(pages[1]!.headerType).toBe(0x00);
    expect(pages[1]!.granulePos).toBe(0n);
    expect(pages[1]!.pageSeq).toBe(1);
    expect(pages[1]!.storedCrc).toBe(pages[1]!.computedCrc);
    expect(new TextDecoder().decode(pages[1]!.body.subarray(0, 8))).toBe('OpusTags');

    expect(pages[2]!.headerType).toBe(0x04); // EOS
    // Stream has 3 x 960 = 2880 decoded 48kHz samples; granule must NOT exceed capacity.
    expect(pages[2]!.granulePos).toBe(BigInt(3 * 960));
    expect(pages[2]!.pageSeq).toBe(2);
    expect(pages[2]!.storedCrc).toBe(pages[2]!.computedCrc);
    expect(pages[2]!.segments).toEqual([60, 62, 58]);

    // When caller provides totalSamples48k + lookahead flush packet, EOS trims cleanly to preSkip + totalSamples48k <= capacity.
    const flushedOgg = muxOpusPacketsToOgg(packets, {
      inputSampleRate: 16_000,
      channels: 1,
      preSkip: 312,
      frameDurationMs: 20,
      totalSamples48k: 2000,
    });
    const flushedPages = parseOggPages(flushedOgg);
    expect(flushedPages[2]!.granulePos).toBe(BigInt(312 + 2000));

    // When caller claims more samples than encoded packets hold, EOS is clamped to actual capacity.
    const clampedOgg = muxOpusPacketsToOgg(packets, {
      inputSampleRate: 16_000,
      channels: 1,
      preSkip: 312,
      frameDurationMs: 20,
      totalSamples48k: 3 * 960,
    });
    const clampedPages = parseOggPages(clampedOgg);
    expect(clampedPages[2]!.granulePos).toBe(BigInt(3 * 960));
  });

  it('splits >255 lacing segments (13.5s = 675 packets) across multiple pages cleanly', () => {
    const packets = Array.from({ length: 675 }, (_, i) => {
      const p = new Uint8Array(60);
      p[0] = 0x48; // 20ms SILK WB mono
      p[1] = i & 0xff;
      return p;
    });
    const start = performance.now();
    const ogg = muxOpusPacketsToOgg(packets, {
      inputSampleRate: 16_000,
      channels: 1,
      preSkip: 312,
      frameDurationMs: 20,
    });
    const elapsedMs = performance.now() - start;

    const pages = parseOggPages(ogg);
    expect(pages.length).toBeGreaterThanOrEqual(5); // OpusHead + OpusTags + 3 audio pages
    let prevGranule = 0n;
    for (let i = 0; i < pages.length; i += 1) {
      const p = pages[i]!;
      expect(p.pageSeq).toBe(i);
      expect(p.segments.length).toBeLessThanOrEqual(255);
      expect(p.storedCrc).toBe(p.computedCrc);
      if (i >= 2) {
        expect(p.granulePos).toBeGreaterThan(prevGranule);
        expect(p.granulePos).toBeLessThanOrEqual(BigInt(675 * 960));
        prevGranule = p.granulePos;
      }
      if (i === pages.length - 1) {
        expect((p.headerType & 0x04) !== 0).toBe(true);
      } else {
        expect((p.headerType & 0x04) !== 0).toBe(false);
      }
    }
    expect(pages[pages.length - 1]!.granulePos).toBe(BigInt(675 * 960));
    expect(elapsedMs).toBeLessThan(20);
  });

  it('handles exact 255-byte packets and packets spanning page boundaries with continuation flag', () => {
    const exact255 = new Uint8Array(255).fill(0x48);
    // Span >2 full pages so page 3 carries only middle slices of `huge` (no packet completes -> granule -1).
    const huge = new Uint8Array(255 * 520 + 17).fill(0x48);
    const ogg = muxOpusPacketsToOgg([exact255, huge], {
      inputSampleRate: 16_000,
      channels: 1,
      preSkip: 312,
      frameDurationMs: 20,
    });
    const pages = parseOggPages(ogg);
    expect(pages.length).toBeGreaterThanOrEqual(5);
    expect(pages[2]!.segments.slice(0, 2)).toEqual([255, 0]);
    expect(pages[2]!.granulePos).toBe(BigInt(960)); // exact255 completed on page 2
    expect((pages[3]!.headerType & 0x01) !== 0).toBe(true); // continuation of huge packet
    expect(pages[3]!.granulePos).toBe(-1n); // no packet ended on page 3
    expect((pages[4]!.headerType & 0x01) !== 0).toBe(true); // continuation of huge packet
    expect(pages[pages.length - 1]!.granulePos).toBe(BigInt(2 * 960));
    for (const p of pages) {
      expect(p.storedCrc).toBe(p.computedCrc);
    }
  });
});

describe('shared/remote-voice codec negotiation and frame parsing', () => {
  it('filters unknown codecs safely and negotiates across the full version-skew matrix', () => {
    expect(sanitizeRemoteVoiceSupportedCodecs(undefined)).toBeUndefined();
    expect(sanitizeRemoteVoiceSupportedCodecs('opus')).toBeUndefined();
    expect(sanitizeRemoteVoiceSupportedCodecs(['aac', 'opus', 'opus', 'pcm16'])).toEqual(['opus', 'pcm16']);
    expect(sanitizeRemoteVoiceSupportedCodecs(['flac'])).toEqual([]);

    expect(negotiateRemoteVoiceCodec(undefined, ['opus', 'pcm16'])).toBe('pcm16');
    expect(negotiateRemoteVoiceCodec(['opus', 'pcm16'], undefined)).toBe('pcm16');
    expect(negotiateRemoteVoiceCodec(['pcm16'], ['opus', 'pcm16'])).toBe('pcm16');
    expect(negotiateRemoteVoiceCodec(['opus', 'pcm16'], ['opus', 'pcm16'])).toBe('opus');
  });

  it('parses provider.register, session.start, session.ready with optional codec fields', () => {
    const reg = parseRemoteVoiceInboundFrame({
      type: 'voice.provider.register',
      deviceId: 'dev-1',
      model: 'qwen3-1.7b',
      modelLabel: 'Qwen3-ASR 1.7B',
      ready: true,
      supportedCodecs: ['opus', 'unknown-v2', 'pcm16'],
    });
    expect(reg.ok).toBe(true);
    if (reg.ok && reg.frame.type === 'voice.provider.register') {
      expect(reg.frame.supportedCodecs).toEqual(['opus', 'pcm16']);
    }

    const start = parseRemoteVoiceInboundFrame({
      type: 'voice.session.start',
      sessionId: 's-1',
      targetDeviceId: 'dev-1',
      sampleRate: 16_000,
      supportedCodecs: ['opus', 'pcm16'],
    });
    expect(start.ok).toBe(true);
    if (start.ok && start.frame.type === 'voice.session.start') {
      expect(start.frame.supportedCodecs).toEqual(['opus', 'pcm16']);
    }

    const readyOpus = parseRemoteVoiceInboundFrame({ type: 'voice.session.ready', sessionId: 's-1', codec: 'opus' });
    expect(readyOpus.ok).toBe(true);
    if (readyOpus.ok && readyOpus.frame.type === 'voice.session.ready') {
      expect(readyOpus.frame.codec).toBe('opus');
    }

    const readyOld = parseRemoteVoiceInboundFrame({ type: 'voice.session.ready', sessionId: 's-1' });
    expect(readyOld.ok).toBe(true);
    if (readyOld.ok && readyOld.frame.type === 'voice.session.ready') {
      expect(readyOld.frame.codec).toBeUndefined();
    }
  });

  it('validates opus voice.session.audio frames strictly at 20ms using raw TOC bytes and rejects malformed/oversized inputs', () => {
    // Valid 20ms TOC bytes (RFC 6716 Section 3.1)
    expect(inspectOpusPacketDurationMs(new Uint8Array([0x48, 0x00]))).toBe(20); // SILK WB 20ms, 1 frame
    expect(inspectOpusPacketDurationMs(new Uint8Array([0x08, 0x00]))).toBe(20); // SILK NB 20ms, 1 frame
    expect(inspectOpusPacketDurationMs(new Uint8Array([0x78, 0x00]))).toBe(20); // Hybrid FB 20ms, 1 frame
    expect(inspectOpusPacketDurationMs(new Uint8Array([0xf8, 0x00]))).toBe(20); // CELT FB 20ms, 1 frame
    expect(inspectOpusPacketDurationMs(new Uint8Array([0x40, 0x00]))).toBe(10); // SILK WB 10ms
    expect(inspectOpusPacketDurationMs(new Uint8Array([0x50, 0x00]))).toBe(40); // SILK WB 40ms
    expect(inspectOpusPacketDurationMs(new Uint8Array([0x55, 0x00]))).toBe(80); // SILK 40ms x 2
    expect(inspectOpusPacketDurationMs(new Uint8Array([0x4b, 0x02]))).toBe(40); // code=3, 2 x 20ms
    expect(inspectOpusPacketDurationMs(new Uint8Array([0x4b]))).toBeNull(); // truncated code=3

    const validPkt = Buffer.alloc(60, 0x48).toString('base64');
    const pkt10ms = Buffer.alloc(30, 0x40).toString('base64');
    const pkt40ms = Buffer.alloc(60, 0x50).toString('base64');
    const pkt80ms = Buffer.alloc(60, 0x55).toString('base64');
    const ok = parseRemoteVoiceInboundFrame({
      type: 'voice.session.audio',
      sessionId: 's-1',
      codec: 'opus',
      opusPacketsBase64: [validPkt, validPkt],
      frameDurationMs: 20,
    });
    expect(ok.ok).toBe(true);
    if (ok.ok && ok.frame.type === 'voice.session.audio' && ok.frame.codec === 'opus') {
      expect(ok.frame.opusPacketsBase64).toHaveLength(2);
      expect(ok.frame.frameDurationMs).toBe(20);
    }

    // Empty packet list
    const empty = parseRemoteVoiceInboundFrame({
      type: 'voice.session.audio',
      sessionId: 's-1',
      codec: 'opus',
      opusPacketsBase64: [],
    });
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.code).toBe(REMOTE_VOICE_ERROR_CODES.INVALID_FRAME);

    // Too many packets
    const tooMany = parseRemoteVoiceInboundFrame({
      type: 'voice.session.audio',
      sessionId: 's-1',
      codec: 'opus',
      opusPacketsBase64: Array(REMOTE_VOICE_OPUS_MAX_PACKETS_PER_FRAME + 1).fill(validPkt),
    });
    expect(tooMany.ok).toBe(false);
    if (!tooMany.ok) expect(tooMany.code).toBe(REMOTE_VOICE_ERROR_CODES.CHUNK_TOO_LARGE);

    // Single oversized packet
    const oversizedPkt = Buffer.alloc(REMOTE_VOICE_OPUS_MAX_PACKET_BYTES + 1, 0x48).toString('base64');
    const tooBig = parseRemoteVoiceInboundFrame({
      type: 'voice.session.audio',
      sessionId: 's-1',
      codec: 'opus',
      opusPacketsBase64: [oversizedPkt],
    });
    expect(tooBig.ok).toBe(false);
    if (!tooBig.ok) expect(tooBig.code).toBe(REMOTE_VOICE_ERROR_CODES.CHUNK_TOO_LARGE);

    // Total bytes > 64KB
    const nearMaxPkt = Buffer.alloc(3_500, 0x48).toString('base64');
    const totalTooBig = parseRemoteVoiceInboundFrame({
      type: 'voice.session.audio',
      sessionId: 's-1',
      codec: 'opus',
      opusPacketsBase64: Array(20).fill(nearMaxPkt),
    });
    expect(totalTooBig.ok).toBe(false);
    if (!totalTooBig.ok) expect(totalTooBig.code).toBe(REMOTE_VOICE_ERROR_CODES.CHUNK_TOO_LARGE);

    // Invalid base64
    const badB64 = parseRemoteVoiceInboundFrame({
      type: 'voice.session.audio',
      sessionId: 's-1',
      codec: 'opus',
      opusPacketsBase64: ['!!!not-base64!!!'],
    });
    expect(badB64.ok).toBe(false);
    if (!badB64.ok) expect(badB64.code).toBe(REMOTE_VOICE_ERROR_CODES.INVALID_FRAME);

    // Non-20ms declared frameDurationMs (even standard Opus durations 10/40/60) rejected
    for (const dur of [2.5, 5, 10, 17, 40, 60]) {
      const badDur = parseRemoteVoiceInboundFrame({
        type: 'voice.session.audio',
        sessionId: 's-1',
        codec: 'opus',
        opusPacketsBase64: [validPkt],
        frameDurationMs: dur,
      });
      expect(badDur.ok).toBe(false);
      if (!badDur.ok) expect(badDur.code).toBe(REMOTE_VOICE_ERROR_CODES.INVALID_FRAME);
    }

    // Packets claiming frameDurationMs=20 whose actual RFC 6716 TOC is 10/40/80ms rejected atomically
    for (const mismatched of [[pkt10ms], [pkt40ms], [pkt80ms], [validPkt, pkt40ms]]) {
      const spoofed = parseRemoteVoiceInboundFrame({
        type: 'voice.session.audio',
        sessionId: 's-1',
        codec: 'opus',
        opusPacketsBase64: mismatched,
        frameDurationMs: 20,
      });
      expect(spoofed.ok).toBe(false);
      if (!spoofed.ok) expect(spoofed.code).toBe(REMOTE_VOICE_ERROR_CODES.INVALID_FRAME);
    }

    // Unsupported codec
    const badCodec = parseRemoteVoiceInboundFrame({
      type: 'voice.session.audio',
      sessionId: 's-1',
      codec: 'mp3',
      pcmBase64: 'AAAA',
    });
    expect(badCodec.ok).toBe(false);
    if (!badCodec.ok) expect(badCodec.code).toBe(REMOTE_VOICE_ERROR_CODES.INVALID_FRAME);
  });
});
