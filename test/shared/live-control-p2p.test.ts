import { describe, expect, it } from 'vitest';
import {
  LIVE_CONTROL_P2P_CAPABILITY,
  LIVE_CONTROL_P2P_CHANNEL,
  LIVE_CONTROL_P2P_DEFAULT_PORT,
  LIVE_CONTROL_P2P_DEFAULT_SUBPROTOCOL,
  LIVE_CONTROL_P2P_DEFAULT_WS_PATH,
  LIVE_CONTROL_P2P_FRAME_HEADER_BYTES,
  LIVE_CONTROL_P2P_FRAME_TYPE,
  LIVE_CONTROL_P2P_FRAME_VERSION,
  LIVE_CONTROL_P2P_MAX_CHUNK_BYTES,
  LIVE_CONTROL_P2P_MAX_CONCURRENT_MESSAGES,
  LIVE_CONTROL_P2P_MAX_MESSAGE_BYTES,
  LIVE_CONTROL_P2P_MAX_PAYLOAD_BYTES,
  LIVE_CONTROL_P2P_MSG,
  LIVE_CONTROL_P2P_REASSEMBLY_TTL_MS,
  LIVE_CONTROL_P2P_SHARED_HOSTS_PATH,
  LIVE_CONTROL_P2P_SIGNALING_PATH,
  LIVE_CONTROL_P2P_TICKET_PATH,
  LiveControlP2pReassembler,
  buildLiveControlP2pLoopbackUrl,
  decodeLiveControlP2pFrame,
  decodeLiveControlP2pUtf8,
  encodeLiveControlP2pControlFrame,
  encodeLiveControlP2pFrame,
  encodeLiveControlP2pTextChunks,
  validateLiveControlP2pLocalPort,
  validateLiveControlP2pSubprotocol,
  validateLiveControlP2pWsPath,
} from '../../shared/live-control-p2p.js';
import {
  parseStoredLiveControlConfig,
  sanitizeLiveControlConfigUpdate,
} from '../../shared/live-control.js';

describe('shared/live-control-p2p', () => {
  it('exports canonical protocol constants', () => {
    expect(LIVE_CONTROL_P2P_CAPABILITY).toBe('live.control.p2p.v1');
    expect(LIVE_CONTROL_P2P_SIGNALING_PATH).toBe('/api/live-control/p2p/ws');
    expect(LIVE_CONTROL_P2P_TICKET_PATH).toBe('/api/live-control/p2p/ticket');
    expect(LIVE_CONTROL_P2P_SHARED_HOSTS_PATH).toBe('/api/live-control/shared-hosts');
    expect(LIVE_CONTROL_P2P_CHANNEL).toBe('imcodes-lc-realtime');
    expect(LIVE_CONTROL_P2P_DEFAULT_PORT).toBe(8066);
    expect(LIVE_CONTROL_P2P_DEFAULT_WS_PATH).toBe('/v1/realtime');
    expect(LIVE_CONTROL_P2P_DEFAULT_SUBPROTOCOL).toBe('map.realtime');
    expect(Object.values(LIVE_CONTROL_P2P_MSG).every((m) => m.startsWith('live_control_p2p.'))).toBe(true);
    expect(LIVE_CONTROL_P2P_FRAME_HEADER_BYTES).toBe(10);
    expect(LIVE_CONTROL_P2P_MAX_CHUNK_BYTES).toBe(16_384);
    expect(LIVE_CONTROL_P2P_MAX_PAYLOAD_BYTES).toBe(16_374);
  });

  it('encodes binary header byte-identically for TS/Rust interop', () => {
    const payload = new Uint8Array([0x61, 0x62, 0x63]);
    const frame = encodeLiveControlP2pFrame(LIVE_CONTROL_P2P_FRAME_TYPE.TEXT, 0x01020304, 2, 5, payload);
    expect(Array.from(frame)).toEqual([
      LIVE_CONTROL_P2P_FRAME_VERSION,
      LIVE_CONTROL_P2P_FRAME_TYPE.TEXT,
      0x01, 0x02, 0x03, 0x04,
      0x00, 0x02,
      0x00, 0x05,
      0x61, 0x62, 0x63,
    ]);
    const decoded = decodeLiveControlP2pFrame(frame);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.frame.msgId).toBe(0x01020304);
      expect(decoded.frame.chunkIdx).toBe(2);
      expect(decoded.frame.totalChunks).toBe(5);
      expect(Array.from(decoded.frame.payload)).toEqual([0x61, 0x62, 0x63]);
    }
  });

  it('chunks and reassembles >150KB and 200KB JSON payloads including out-of-order and duplicates', () => {
    const bigPayload = JSON.stringify({
      type: 'response.audio_and_vision',
      image: 'A'.repeat(180_000),
      pcm: 'B'.repeat(25_000),
      note: '你好世界-emoji-🚀',
    });
    const chunks = encodeLiveControlP2pTextChunks(bigPayload, 42);
    expect(chunks.length).toBeGreaterThan(12);
    for (const chunk of chunks) {
      expect(chunk.byteLength).toBeLessThanOrEqual(LIVE_CONTROL_P2P_MAX_CHUNK_BYTES);
    }

    const reassembler = new LiveControlP2pReassembler();
    const reversed = [...chunks].reverse();
    // Duplicate an early chunk to confirm idempotency without double-counting bytes.
    const sequence = [reversed[0]!, reversed[0]!, ...reversed.slice(1)];
    let assembledText: string | null = null;
    for (let i = 0; i < sequence.length; i += 1) {
      const res = reassembler.push(sequence[i]!, 1_000);
      if (i < sequence.length - 1) {
        expect(res.kind).toBe('pending');
      } else {
        expect(res.kind).toBe('complete');
        if (res.kind === 'complete') {
          const textRes = decodeLiveControlP2pUtf8(res.message.payload);
          expect(textRes.ok).toBe(true);
          if (textRes.ok) assembledText = textRes.text;
        }
      }
    }
    expect(assembledText).toBe(bigPayload);
    expect(reassembler.pendingCount).toBe(0);
  });

  it('handles empty text and control frames in single chunks', () => {
    const reassembler = new LiveControlP2pReassembler();
    const emptyChunks = encodeLiveControlP2pTextChunks('', 1);
    expect(emptyChunks).toHaveLength(1);
    const emptyRes = reassembler.push(emptyChunks[0]!);
    expect(emptyRes.kind).toBe('complete');
    if (emptyRes.kind === 'complete') {
      expect(decodeLiveControlP2pUtf8(emptyRes.message.payload)).toEqual({ ok: true, text: '' });
    }

    for (const ft of [
      LIVE_CONTROL_P2P_FRAME_TYPE.RESET_UPSTREAM,
      LIVE_CONTROL_P2P_FRAME_TYPE.PING,
      LIVE_CONTROL_P2P_FRAME_TYPE.PONG,
      LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_CLOSED,
      LIVE_CONTROL_P2P_FRAME_TYPE.UPSTREAM_READY,
    ] as const) {
      const ctrl = encodeLiveControlP2pControlFrame(ft, 7, 'ok');
      const res = reassembler.push(ctrl);
      expect(res.kind).toBe('complete');
      if (res.kind === 'complete') {
        expect(res.message.frameType).toBe(ft);
        expect(decodeLiveControlP2pUtf8(res.message.payload)).toEqual({ ok: true, text: 'ok' });
      }
    }
  });

  it('drops malformed, oversized, expired, and over-concurrency chunks safely', () => {
    const reassembler = new LiveControlP2pReassembler({
      maxMessageBytes: 20,
      ttlMs: LIVE_CONTROL_P2P_REASSEMBLY_TTL_MS,
      maxConcurrent: LIVE_CONTROL_P2P_MAX_CONCURRENT_MESSAGES,
    });

    // Short / wrong version / unknown type / bad bounds
    expect(reassembler.push(new Uint8Array(5)).kind).toBe('dropped');
    const badVer = encodeLiveControlP2pControlFrame(LIVE_CONTROL_P2P_FRAME_TYPE.PING, 1);
    badVer[0] = 0x99;
    expect(reassembler.push(badVer).kind).toBe('dropped');
    const badType = encodeLiveControlP2pControlFrame(LIVE_CONTROL_P2P_FRAME_TYPE.PING, 1);
    badType[1] = 0x7f;
    expect(reassembler.push(badType).kind).toBe('dropped');
    const badTotal = encodeLiveControlP2pControlFrame(LIVE_CONTROL_P2P_FRAME_TYPE.PING, 1);
    badTotal[9] = 0;
    expect(reassembler.push(badTotal).kind).toBe('dropped');

    // Fragmented control frame rejected
    const fragCtrl = encodeLiveControlP2pFrame(LIVE_CONTROL_P2P_FRAME_TYPE.RESET_UPSTREAM, 9, 0, 2);
    expect(reassembler.push(fragCtrl).kind).toBe('dropped');

    // Cumulative size overflow drops pending entry
    const c0 = encodeLiveControlP2pFrame(LIVE_CONTROL_P2P_FRAME_TYPE.TEXT, 10, 0, 2, new Uint8Array(12));
    const c1 = encodeLiveControlP2pFrame(LIVE_CONTROL_P2P_FRAME_TYPE.TEXT, 10, 1, 2, new Uint8Array(12));
    expect(reassembler.push(c0, 100).kind).toBe('pending');
    expect(reassembler.push(c1, 101).kind).toBe('dropped');
    expect(reassembler.pendingCount).toBe(0);

    // Concurrency cap & TTL eviction
    const now = 10_000;
    for (let id = 1; id <= LIVE_CONTROL_P2P_MAX_CONCURRENT_MESSAGES; id += 1) {
      const f = encodeLiveControlP2pFrame(LIVE_CONTROL_P2P_FRAME_TYPE.TEXT, id, 0, 2, new Uint8Array(1));
      expect(reassembler.push(f, now).kind).toBe('pending');
    }
    const overflow = encodeLiveControlP2pFrame(LIVE_CONTROL_P2P_FRAME_TYPE.TEXT, 999, 0, 2, new Uint8Array(1));
    expect(reassembler.push(overflow, now + 10).kind).toBe('dropped');
    // After TTL passes, old entries are evicted and the new message is accepted.
    expect(reassembler.push(overflow, now + LIVE_CONTROL_P2P_REASSEMBLY_TTL_MS + 1).kind).toBe('pending');
    expect(reassembler.pendingCount).toBe(1);

    // Reject encoding >8MiB message
    expect(() => encodeLiveControlP2pTextChunks('x'.repeat(LIVE_CONTROL_P2P_MAX_MESSAGE_BYTES + 1), 1)).toThrow();
  });

  it('enforces strict loopback port, path, and subprotocol validation against SSRF', () => {
    expect(validateLiveControlP2pLocalPort(8066)).toEqual({ ok: true, port: 8066 });
    expect(validateLiveControlP2pLocalPort(1024).ok).toBe(true);
    expect(validateLiveControlP2pLocalPort(65535).ok).toBe(true);
    expect(validateLiveControlP2pLocalPort(1023).ok).toBe(false);
    expect(validateLiveControlP2pLocalPort(80).ok).toBe(false);
    expect(validateLiveControlP2pLocalPort(65536).ok).toBe(false);
    expect(validateLiveControlP2pLocalPort(8066.5).ok).toBe(false);
    expect(validateLiveControlP2pLocalPort('8066').ok).toBe(false);

    expect(validateLiveControlP2pWsPath('/v1/realtime')).toEqual({ ok: true, path: '/v1/realtime' });
    expect(validateLiveControlP2pWsPath('/v1/realtime?mode=full')).toEqual({ ok: true, path: '/v1/realtime?mode=full' });
    expect(validateLiveControlP2pWsPath('').ok).toBe(false);
    expect(validateLiveControlP2pWsPath('v1/realtime').ok).toBe(false);
    expect(validateLiveControlP2pWsPath('//evil.com/v1').ok).toBe(false);
    expect(validateLiveControlP2pWsPath('/@evil.com/v1').ok).toBe(false);
    expect(validateLiveControlP2pWsPath('/v1/../secret').ok).toBe(false);
    expect(validateLiveControlP2pWsPath('/v1/%2e%2e/secret').ok).toBe(false);
    expect(validateLiveControlP2pWsPath('/v1\\evil').ok).toBe(false);
    expect(validateLiveControlP2pWsPath('/v1\nHeader: evil').ok).toBe(false);
    expect(validateLiveControlP2pWsPath('/v1 has space').ok).toBe(false);
    expect(validateLiveControlP2pWsPath('/v1#frag').ok).toBe(false);
    expect(validateLiveControlP2pWsPath(`/${'a'.repeat(256)}`).ok).toBe(false);

    expect(validateLiveControlP2pSubprotocol(undefined)).toEqual({ ok: true, subprotocol: null });
    expect(validateLiveControlP2pSubprotocol('map.realtime')).toEqual({ ok: true, subprotocol: 'map.realtime' });
    expect(validateLiveControlP2pSubprotocol('map.realtime, evil').ok).toBe(false);
    expect(validateLiveControlP2pSubprotocol('bad\r\n').ok).toBe(false);
    expect(validateLiveControlP2pSubprotocol('a'.repeat(65)).ok).toBe(false);

    expect(buildLiveControlP2pLoopbackUrl(8066, '/v1/realtime')).toBe('ws://127.0.0.1:8066/v1/realtime');
    expect(() => buildLiveControlP2pLoopbackUrl(80, '/v1/realtime')).toThrow();
    expect(() => buildLiveControlP2pLoopbackUrl(8066, '//evil.com')).toThrow();
  });

  it('keeps legacy direct profiles compatible and normalizes p2p profiles', () => {
    const legacy = parseStoredLiveControlConfig({
      activeProfileId: 'legacy-1',
      profiles: [{
        id: 'legacy-1',
        name: 'Legacy Direct',
        provider: 'minicpm-o',
        endpointUrl: 'ws://192.168.1.10:8066/v1/realtime',
        model: 'minicpm-o-5.5',
      }],
    });
    expect(legacy.profiles).toHaveLength(1);
    expect(legacy.profiles[0]?.transport).toBe('direct');
    expect(legacy.profiles[0]?.endpointUrl).toBe('ws://192.168.1.10:8066/v1/realtime');

    // P2P profile allows omitting endpointUrl and always normalizes to loopback.
    const updated = sanitizeLiveControlConfigUpdate({
      activeProfileId: 'p2p-1',
      profiles: [{
        id: 'p2p-1',
        name: 'Shared Alpha',
        provider: 'minicpm-o',
        model: 'minicpm-o-5.5',
        transport: 'p2p',
        hostServerId: '9000000001',
        hostDisplayName: 'alpha-host',
        localPort: 8066,
        wsPath: '/v1/realtime',
        endpointUrl: 'wss://evil.example.com/override',
      }],
    }, legacy);
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.profiles[0]).toMatchObject({
        transport: 'p2p',
        hostServerId: '9000000001',
        hostDisplayName: 'alpha-host',
        localPort: 8066,
        wsPath: '/v1/realtime',
        endpointUrl: 'ws://127.0.0.1:8066/v1/realtime',
      });
    }

    // Missing hostServerId or invalid port/path rejected for p2p.
    expect(sanitizeLiveControlConfigUpdate({
      profiles: [{
        id: 'bad-1',
        name: 'Bad',
        provider: 'minicpm-o',
        model: 'minicpm-o-5.5',
        transport: 'p2p',
      }],
    }, legacy).ok).toBe(false);
    expect(sanitizeLiveControlConfigUpdate({
      profiles: [{
        id: 'bad-2',
        name: 'Bad Port',
        provider: 'minicpm-o',
        model: 'minicpm-o-5.5',
        transport: 'p2p',
        hostServerId: '9000000001',
        localPort: 22,
      }],
    }, legacy).ok).toBe(false);
    expect(sanitizeLiveControlConfigUpdate({
      profiles: [{
        id: 'bad-3',
        name: 'Bad Path',
        provider: 'minicpm-o',
        model: 'minicpm-o-5.5',
        transport: 'p2p',
        hostServerId: '9000000001',
        wsPath: '//evil.com/x',
      }],
    }, legacy).ok).toBe(false);
  });
});
