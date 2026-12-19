/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRemoteDesktopAccessApi,
  remoteDesktopGuestSessionStarter,
  remoteDesktopGuestSessionStateFromSnapshot,
  remoteDesktopManagementWebPrivacyCoordinator,
  requestRemoteDesktopAttendedDirectAccess,
  type RemoteDesktopGuestSessionState,
} from '../src/api/remote-desktop-access.js';
import { RemoteDesktopClient } from '../src/remote-desktop-client.js';
import { REMOTE_DESKTOP_ACTOR_SOURCE } from '../../shared/remote-desktop-access.js';
import { REMOTE_DESKTOP_ERROR, REMOTE_DESKTOP_STATE, REMOTE_DESKTOP_TERMINAL_REASON } from '../../shared/remote-desktop.js';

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
    expect(remoteDesktopGuestSessionStateFromSnapshot({
      state: REMOTE_DESKTOP_STATE.FAILED,
      error: REMOTE_DESKTOP_ERROR.DAEMON_OFFLINE,
    }, source)).toBe('device_offline');
    for (const err of [
      REMOTE_DESKTOP_ERROR.CAPABILITY_UNAVAILABLE,
      REMOTE_DESKTOP_ERROR.INTERNAL_ERROR,
      REMOTE_DESKTOP_TERMINAL_REASON.WORKER_FAILED,
      REMOTE_DESKTOP_TERMINAL_REASON.MEDIA_UNAVAILABLE,
      REMOTE_DESKTOP_TERMINAL_REASON.PEER_FAILED,
      REMOTE_DESKTOP_TERMINAL_REASON.PROTECTED_DESKTOP,
      'remote_desktop_bootstrap_failed',
    ]) {
      expect(remoteDesktopGuestSessionStateFromSnapshot({
        state: REMOTE_DESKTOP_STATE.FAILED,
        error: err,
      }, source)).toBe('failed');
    }
    expect(remoteDesktopGuestSessionStateFromSnapshot({
      state: REMOTE_DESKTOP_STATE.STOPPED,
      error: REMOTE_DESKTOP_TERMINAL_REASON.STOPPED_BY_LOCAL_USER,
    }, source)).toBe('cancelled');
    expect(remoteDesktopGuestSessionStateFromSnapshot({
      state: REMOTE_DESKTOP_STATE.STOPPED,
      error: null,
    }, source)).toBe('cancelled');
    expect(remoteDesktopGuestSessionStateFromSnapshot({
      state: REMOTE_DESKTOP_STATE.STOPPED,
      error: REMOTE_DESKTOP_TERMINAL_REASON.WORKER_FAILED,
    }, source)).toBe('failed');
  });

  it('publishes failed instead of cancelled when remoteDesktopGuestSessionStarter client.start rejects with real client.stop cleanup', async () => {
    vi.spyOn(RemoteDesktopClient.prototype, 'start').mockRejectedValueOnce(new Error('remote_desktop_bootstrap_failed'));
    const stopSpy = vi.spyOn(RemoteDesktopClient.prototype, 'stop');
    const states: RemoteDesktopGuestSessionState[] = [];
    await expect(remoteDesktopGuestSessionStarter.start({
      serverId: 'srv-boot-fail',
      hostId: 'host-boot-fail',
      mode: 'control',
      source: REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK,
      bootstrapProof: {
        ticket: 'A'.repeat(43),
        browserKeyThumbprint: 'thumb',
        signature: 'sig',
      },
      expiresAt: Date.now() + 30_000,
    }, (s) => states.push(s))).rejects.toThrow('remote_desktop_bootstrap_failed');
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(states).toEqual(['failed']);
  });

  it('preserves a prior specific terminal state when client.start rejects and real client.stop runs cleanup', async () => {
    vi.spyOn(RemoteDesktopClient.prototype, 'start').mockImplementationOnce(async function mockStart(this: RemoteDesktopClient) {
      (this as unknown as {
        publish(patch: { state: string; error: string }): void;
      }).publish({
        state: REMOTE_DESKTOP_STATE.FAILED,
        error: REMOTE_DESKTOP_ERROR.ACCESS_DENIED,
      });
      throw new Error('access_denied');
    });
    const stopSpy = vi.spyOn(RemoteDesktopClient.prototype, 'stop');
    const states: RemoteDesktopGuestSessionState[] = [];
    await expect(remoteDesktopGuestSessionStarter.start({
      serverId: 'srv-denied-fail',
      hostId: 'host-denied-fail',
      mode: 'control',
      source: REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK,
      bootstrapProof: {
        ticket: 'B'.repeat(43),
        browserKeyThumbprint: 'thumb',
        signature: 'sig',
      },
      expiresAt: Date.now() + 30_000,
    }, (s) => states.push(s))).rejects.toThrow('access_denied');
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(states).toEqual(['denied']);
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
        serverId: 'server-attended-1',
        hostId: 'host-attended-1',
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
      publicNodeId: 5123456789,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(result.status).toBe('ready');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe('/api/remote-desktop/guest/attended-request');
    const body = JSON.parse(String(requests[0]?.init?.body)) as Record<string, unknown>;
    expect(body.publicNodeId).toBe(5123456789);
    expect(typeof body.browserPublicKeySpki).toBe('string');
    expect(typeof body.browserKeyThumbprint).toBe('string');
    expect(body.password).toBeUndefined();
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
