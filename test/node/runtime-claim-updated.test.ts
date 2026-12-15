import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { encodeQrMatrix, encodeQrSvgGeometry } from '../../shared/qr-code.js';
import { QR_AUTH_MSG, SERVER_CLAIM_STATE } from '../../shared/anonymous-qr-auth.js';
import {
  createQrAuthSession,
  enrollAnonymous,
  exchangeQrAuthSession,
  normalizedCredentialClaimState,
  pollQrAuthSession,
} from '../../src/node/enrollment.js';
import { createControlledNodeRuntime } from '../../src/node/runtime.js';

class FakeWs extends EventEmitter {
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  closeCalls = 0;

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    this.closeCalls += 1;
    this.readyState = 3;
    this.emit('close', 1000, Buffer.from(''));
  }

  terminate(): void {
    this.readyState = 3;
    this.emit('close', 1006, Buffer.from(''));
  }
}

describe('QR matrix parity & anonymous enrollment helpers', () => {
  it('encodes standard ISO QR matrices with finder patterns and compact SVG path geometry', () => {
    const cases: Array<[string, number]> = [
      ['a', 21],
      ['https://app.im.codes/qr-auth?s=1234567890&t=abcdefghij', 33],
      ['https://im.codes/claim/abcdef0123456789?token=xyz_12345678901234567890', 37],
      ['https://example.com/' + 'x'.repeat(100), 45],
    ];
    for (const [url, expectedSize] of cases) {
      const ours = encodeQrMatrix(url);
      expect(ours.size).toBe(expectedSize);
      // Verify 7x7 finder corners are dark outer ring with dark 3x3 center
      for (const [ox, oy] of [[0, 0], [ours.size - 7, 0], [0, ours.size - 7]] as const) {
        expect(ours.modules[oy]![ox]).toBe(true);
        expect(ours.modules[oy + 6]![ox + 6]).toBe(true);
        expect(ours.modules[oy + 3]![ox + 3]).toBe(true);
        expect(ours.modules[oy + 1]![ox + 1]).toBe(false);
      }
      const svg = encodeQrSvgGeometry(url, 2);
      expect(svg.viewBoxSize).toBe(ours.size + 4);
      expect(svg.path.startsWith('M')).toBe(true);
    }
  });

  it('encodes ASCII and multi-byte UTF-8 identically when global Buffer is undefined (browser-safe)', () => {
    const samples = [
      'https://example.com/qr-auth?s=1234567890&t=abcdefghij',
      'https://example.com/bind?name=中文测试&emoji=🚀',
    ];
    const expected = samples.map((sample) => ({
      sample,
      matrix: encodeQrMatrix(sample),
      svg: encodeQrSvgGeometry(sample, 2),
    }));

    vi.stubGlobal('Buffer', undefined);
    try {
      for (const { sample, matrix, svg } of expected) {
        expect(encodeQrMatrix(sample)).toEqual(matrix);
        expect(encodeQrSvgGeometry(sample, 2)).toEqual(svg);
      }
      expect(() => encodeQrMatrix('x'.repeat(3000))).toThrowError(new RangeError('qr_payload_too_long'));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('supports enrollAnonymous, createQrAuthSession, pollQrAuthSession, and exchangeQrAuthSession', async () => {
    const jsonRes = (body: unknown, status: number, url: string) => {
      const res = new Response(JSON.stringify(body), { status });
      Object.defineProperty(res, 'url', { value: url });
      return res;
    };
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (url.endsWith('/api/enroll/anonymous')) {
        return jsonRes({
          serverId: 'srv_anon_1',
          token: 'tok_anon_1',
          nodeId: '1234567890',
          serverUrl: 'https://app.im.codes',
          claimState: 'unclaimed',
          nodeRole: 'controlled',
          anonymousExpiresAt: 9999999999999,
        }, 201, url);
      }
      if (url.endsWith('/api/qr-auth/create')) {
        expect(headers.Authorization).toBe('Bearer tok_anon_1');
        expect(headers['X-Server-Id']).toBe('srv_anon_1');
        return jsonRes({
          sessionId: 'sess_1234567890abcdef',
          qrSecret: 'qr_sec_abcdefghijklmnopqrstuvwxyz',
          pollSecret: 'poll_sec_abcdefghijklmnopqrstuvwxyz',
          qrUrl: 'https://app.im.codes/qr-auth?s=sess_1234567890abcdef&t=qr_sec_abcdefghijklmnopqrstuvwxyz',
          expiresAt: 9999999999999,
          mode: 'claim_only',
        }, 201, url);
      }
      if (url.endsWith('/api/qr-auth/poll')) {
        return jsonRes({
          ok: true,
          status: 'confirmed',
          claimed: true,
          serverId: 'srv_anon_1',
          nodeId: '1234567890',
          loginExchangeCode: 'exch_1234567890abcdefghijklmnopqrstuvwxyz',
        }, 200, url);
      }
      if (url.endsWith('/api/qr-auth/exchange')) {
        return jsonRes({
          ok: true,
          apiKey: 'deck_key_123',
          userId: 'usr_1',
          keyId: 'key_1',
          serverId: 'srv_anon_1',
          nodeId: '1234567890',
        }, 200, url);
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const cred = await enrollAnonymous({
      serverUrl: 'https://app.im.codes',
      platform: 'linux',
      arch: 'x64',
      deviceName: 'box-1',
      fetchFn: fetchMock,
    });
    expect(normalizedCredentialClaimState(cred)).toBe(SERVER_CLAIM_STATE.UNCLAIMED);
    expect(normalizedCredentialClaimState({ claimState: undefined })).toBe(SERVER_CLAIM_STATE.CLAIMED);

    const created = await createQrAuthSession({
      serverUrl: 'https://app.im.codes',
      mode: 'claim_only',
      credential: cred,
      fetchFn: fetchMock,
    });
    const polled = await pollQrAuthSession({
      serverUrl: 'https://app.im.codes',
      sessionId: created.sessionId,
      pollSecret: created.pollSecret,
      fetchFn: fetchMock,
    });
    expect(polled.status).toBe('confirmed');
    const exchanged = await exchangeQrAuthSession({
      serverUrl: 'https://app.im.codes',
      sessionId: created.sessionId,
      pollSecret: created.pollSecret,
      loginExchangeCode: polled.loginExchangeCode!,
      fetchFn: fetchMock,
    });
    expect(exchanged.apiKey).toBe('deck_key_123');
  });
});

describe('ControlledNodeRuntime daemon.claim_updated live WS handling', () => {
  it('invokes onClaimUpdated without dropping WebSocket or altering nodeId and rejects mismatches', async () => {
    const ws = new FakeWs();
    const claims: Array<Record<string, unknown>> = [];
    const runtime = createControlledNodeRuntime(
      {
        serverId: 'srv_live_claim',
        nodeId: '1234567890',
        token: 'tok_live',
        serverUrl: 'https://app.im.codes',
        nodeRole: 'controlled',
        claimState: 'unclaimed',
      },
      (() => ws as unknown) as never,
      {
        onClaimUpdated: (msg) => {
          claims.push(msg as unknown as Record<string, unknown>);
        },
      },
    );

    runtime.start();
    ws.emit('open');
    await new Promise((r) => setTimeout(r, 20));

    // Authenticate via strict heartbeat_ack first
    ws.emit('message', JSON.stringify({
      type: 'heartbeat_ack',
      abiProfile: 'modern',
      serverId: 'srv_live_claim',
      nodeId: '1234567890',
    }));
    await new Promise((r) => setTimeout(r, 20));

    // Mismatched serverId or nodeId must be ignored
    ws.emit('message', JSON.stringify({
      type: QR_AUTH_MSG.CLAIMED,
      claimState: SERVER_CLAIM_STATE.CLAIMED,
      serverId: 'srv_other',
      userId: 'usr_1',
      nodeId: '1234567890',
    }));
    ws.emit('message', JSON.stringify({
      type: QR_AUTH_MSG.CLAIMED,
      claimState: SERVER_CLAIM_STATE.CLAIMED,
      serverId: 'srv_live_claim',
      userId: 'usr_1',
      nodeId: '9999999999',
    }));
    await new Promise((r) => setTimeout(r, 15));
    expect(claims).toHaveLength(0);

    // Valid daemon.claim_updated fires onClaimUpdated and leaves WS open
    ws.emit('message', JSON.stringify({
      type: QR_AUTH_MSG.CLAIMED,
      claimState: SERVER_CLAIM_STATE.CLAIMED,
      serverId: 'srv_live_claim',
      userId: 'usr_1',
      nodeId: '1234567890',
      serverName: 'Claimed Desktop',
    }));
    await new Promise((r) => setTimeout(r, 15));
    expect(claims).toHaveLength(1);
    expect(claims[0]!.serverName).toBe('Claimed Desktop');
    expect(ws.closeCalls).toBe(0);

    runtime.stop();
  });
});
