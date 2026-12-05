/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('local TCP tunnel API helpers', () => {
  beforeEach(() => {
    vi.resetModules();
    document.cookie = 'rcc_csrf=test-csrf';
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.cookie = 'rcc_csrf=; Max-Age=0; path=/';
  });

  it('requests a single-use ticket from /api/server/:id/tcp-tunnel/ticket', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          ticket: 'ticket-abc-123',
          serverId: 'server-1',
          port: 3000,
          wsPath: '/api/server/server-1/tcp-tunnel',
          expiresAt: 1_800_000_000_000,
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );

    const { requestLocalTcpTunnelTicket } = await import('../src/api.js');
    const result = await requestLocalTcpTunnelTicket('server-1', 3000);

    expect(result).toEqual({
      ok: true,
      ticket: 'ticket-abc-123',
      serverId: 'server-1',
      port: 3000,
      wsPath: '/api/server/server-1/tcp-tunnel',
      expiresAt: 1_800_000_000_000,
    });
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('/api/server/server-1/tcp-tunnel/ticket');
  });

  it('builds ws:// or wss:// tunnel WebSocket URL from configured server base URL', async () => {
    const { buildLocalTcpTunnelWsUrl, configure } = await import('../src/api.js');
    configure('https://app.im.codes/');
    expect(buildLocalTcpTunnelWsUrl('/api/server/srv%201/tcp-tunnel', 't+1')).toBe(
      'wss://app.im.codes/api/server/srv%201/tcp-tunnel?ticket=t%2B1',
    );
    configure('http://127.0.0.1:19138/');
    expect(buildLocalTcpTunnelWsUrl('/api/server/srv1/tcp-tunnel', 't2')).toBe(
      'ws://127.0.0.1:19138/api/server/srv1/tcp-tunnel?ticket=t2',
    );
  });
});
