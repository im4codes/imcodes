/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRemoteDesktopAccessApi,
  remoteDesktopGuestSessionStateFromSnapshot,
  remoteDesktopManagementWebPrivacyCoordinator,
  requestRemoteDesktopAttendedDirectAccess,
} from '../src/api/remote-desktop-access.js';
import { REMOTE_DESKTOP_ACTOR_SOURCE } from '../../shared/remote-desktop-access.js';
import { REMOTE_DESKTOP_ERROR, REMOTE_DESKTOP_STATE } from '../../shared/remote-desktop.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('remote desktop management Web privacy API', () => {
  it('keeps denied, timeout and cancelled consent outcomes distinct', () => {
    const source = REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK;
    expect(remoteDesktopGuestSessionStateFromSnapshot({
      state: REMOTE_DESKTOP_STATE.FAILED,
      error: REMOTE_DESKTOP_ERROR.ACCESS_DENIED,
    }, source)).toBe('denied');
    expect(remoteDesktopGuestSessionStateFromSnapshot({
      state: REMOTE_DESKTOP_STATE.FAILED,
      error: REMOTE_DESKTOP_ERROR.NEGOTIATION_TIMEOUT,
    }, source)).toBe('timeout');
    expect(remoteDesktopGuestSessionStateFromSnapshot({
      state: REMOTE_DESKTOP_STATE.FAILED,
      error: REMOTE_DESKTOP_ERROR.CONSENT_CANCELLED,
    }, source)).toBe('cancelled');
  });

  it('uses the production begin/end routes and carries only the opaque epoch ref', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      requests.push({ url, init });
      if (url.endsWith('/privacy/begin')) {
        return new Response(JSON.stringify({ epochId: 'epoch_00000000001', revision: 7 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ status: 'ended' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }));

    const epoch = await remoteDesktopManagementWebPrivacyCoordinator.begin('host_00000000001');
    expect(epoch).toEqual({ epochId: 'epoch_00000000001', revision: 7 });
    await remoteDesktopManagementWebPrivacyCoordinator.end('host_00000000001', epoch);

    expect(requests.map((request) => request.url)).toEqual([
      '/api/remote-desktop/guest/privacy/begin',
      '/api/remote-desktop/guest/privacy/end',
    ]);
    expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({ hostId: 'host_00000000001' });
    expect(JSON.parse(String(requests[1]?.init?.body))).toEqual({
      hostId: 'host_00000000001',
      epochId: 'epoch_00000000001',
      revision: 7,
    });
  });

  it('rejects a widened or malformed epoch response instead of enabling secret UI', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      epochId: 'epoch_00000000001',
      revision: 1,
      accountSession: 'must-not-cross',
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));
    await expect(createRemoteDesktopAccessApi().beginPrivacy('host_00000000001'))
      .rejects.toThrow('invalid_remote_desktop_privacy_epoch');
  });

  it('requests direct attended access via /api/remote-desktop/guest/attended-request with browser key proof', async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({
        status: 'ready',
        bootstrapTicket: 'A'.repeat(43),
        expiresAt: Date.now() + 30_000,
        mode: 'control',
        source: REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK,
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const result = await requestRemoteDesktopAttendedDirectAccess({
      publicNodeId: 4668926325,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(result.status).toBe('ready');
    if (result.status === 'ready') {
      expect(result.serverId).toBeUndefined();
      expect(result.hostId).toBeUndefined();
    }
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe('/api/remote-desktop/guest/attended-request');
    const body = JSON.parse(String(requests[0]?.init?.body)) as Record<string, unknown>;
    expect(body.publicNodeId).toBe(4668926325);
    expect(typeof body.browserPublicKeySpki).toBe('string');
    expect(typeof body.browserKeyThumbprint).toBe('string');
    expect(body.password).toBeUndefined();
  });

  it('connects RemoteDesktopClient over opaque /api/remote-desktop/ws without serverId query param for pre-consent attended sessions', async () => {
    const { RemoteDesktopClient } = await import('../src/remote-desktop-client.js');
    const openedUrls: string[] = [];
    class FakeWs {
      binaryType = 'arraybuffer';
      readyState = 1;
      private listeners = new Map<string, Array<(ev: unknown) => void>>();
      addEventListener(type: string, cb: (ev: unknown) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(cb);
        this.listeners.set(type, list);
        if (type === 'open') queueMicrotask(() => cb({}));
      }
      removeEventListener(type: string, cb: (ev: unknown) => void) {
        this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== cb));
      }
      send(payload: string) {
        const parsed = JSON.parse(payload) as { ticket?: string; type?: string };
        if (parsed.ticket) {
          queueMicrotask(() => {
            for (const cb of [...(this.listeners.get('message') ?? [])]) {
              cb({ data: JSON.stringify({ type: 'remote_desktop.bootstrap_redeemed' }) });
            }
          });
        }
      }
      close() {}
    }
    const client = new RemoteDesktopClient(undefined, { onSnapshot: () => {} }, {
      guestBootstrapProof: {
        ticket: 'B'.repeat(43),
        browserKeyThumbprint: 'c'.repeat(43),
        signature: 'd'.repeat(86),
      },
      createSocket: (url) => {
        openedUrls.push(url);
        return new FakeWs() as unknown as WebSocket;
      },
      createPeer: () => ({
        addEventListener() {},
        createOffer: async () => ({ type: 'offer', sdp: 'v=0' }),
        setLocalDescription: async () => {},
        createDataChannel: () => ({
          readyState: 'open',
          binaryType: 'arraybuffer',
          addEventListener() {},
          send() {},
          close() {},
        }),
        close() {},
      }) as unknown as RTCPeerConnection,
    });
    await client.start();
    expect(openedUrls).toHaveLength(1);
    expect(openedUrls[0]).toMatch(/\/api\/remote-desktop\/ws$/);
    expect(openedUrls[0]).not.toContain('serverId=');
    client.stop('user_stop');
  });

  it('maps 401/429/404 responses cleanly for requestRemoteDesktopAttendedDirectAccess', async () => {
    const mockStatus = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    }));

    expect(await requestRemoteDesktopAttendedDirectAccess({
      publicNodeId: 5123456789,
      fetchImpl: mockStatus(401, { error: 'auth_required' }) as unknown as typeof fetch,
    })).toEqual({ status: 'auth_required' });

    expect(await requestRemoteDesktopAttendedDirectAccess({
      publicNodeId: 5123456789,
      fetchImpl: mockStatus(429, { status: 'rate_limited' }) as unknown as typeof fetch,
    })).toEqual({ status: 'rate_limited' });

    expect(await requestRemoteDesktopAttendedDirectAccess({
      publicNodeId: 5123456789,
      fetchImpl: mockStatus(404, { status: 'device_offline' }) as unknown as typeof fetch,
    })).toEqual({ status: 'device_offline' });
  });
});
