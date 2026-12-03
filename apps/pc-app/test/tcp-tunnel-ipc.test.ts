import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import {
  TCP_TUNNEL_CLIENT_HEADER_BYTES,
  TCP_TUNNEL_LIMITS,
  TCP_TUNNEL_OP,
  packClientTcpTunnelFrame,
  parseClientTcpTunnelFrame,
} from '../../../shared/local-tcp-tunnel.js';
import {
  PC_APP_TCP_TUNNEL_CHANNELS,
  PC_APP_TCP_TUNNEL_HEADER_BYTES,
  PC_APP_TCP_TUNNEL_MAX_CHUNK_BYTES,
  PC_APP_TCP_TUNNEL_MAX_STREAMS,
  PC_APP_TCP_TUNNEL_OP,
  appendLoopbackFrameSrcToCsp,
  createPcAppTcpTunnelController,
  validateTunnelWsUrl,
} from '../src/tcp-tunnel-ipc.js';

describe('pc-app tcp-tunnel-ipc', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('keeps wire constants aligned with shared/local-tcp-tunnel.ts', () => {
    expect(PC_APP_TCP_TUNNEL_OP).toEqual(TCP_TUNNEL_OP);
    expect(PC_APP_TCP_TUNNEL_HEADER_BYTES).toBe(TCP_TUNNEL_CLIENT_HEADER_BYTES);
    expect(PC_APP_TCP_TUNNEL_MAX_CHUNK_BYTES).toBe(TCP_TUNNEL_LIMITS.MAX_CHUNK_BYTES);
    expect(PC_APP_TCP_TUNNEL_MAX_STREAMS).toBe(TCP_TUNNEL_LIMITS.MAX_STREAMS_PER_SESSION);
  });

  it('validates tunnel WebSocket URLs strictly against active trusted origin', () => {
    const trusted = new Set(['https://app.im.codes', 'http://127.0.0.1:19138']);

    expect(
      validateTunnelWsUrl(
        'wss://app.im.codes/api/server/srv-1/tcp-tunnel?ticket=t123',
        'https://app.im.codes',
        trusted,
      )?.toString(),
    ).toBe('wss://app.im.codes/api/server/srv-1/tcp-tunnel?ticket=t123');

    expect(
      validateTunnelWsUrl(
        'ws://127.0.0.1:19138/api/server/srv-1/tcp-tunnel?ticket=t123',
        'http://127.0.0.1:19138',
        trusted,
      )?.toString(),
    ).toBe('ws://127.0.0.1:19138/api/server/srv-1/tcp-tunnel?ticket=t123');

    // Scheme downgrade rejected
    expect(
      validateTunnelWsUrl(
        'ws://app.im.codes/api/server/srv-1/tcp-tunnel?ticket=t123',
        'https://app.im.codes',
        trusted,
      ),
    ).toBeNull();

    // Cross-host / untrusted origin rejected
    expect(
      validateTunnelWsUrl(
        'wss://evil.example/api/server/srv-1/tcp-tunnel?ticket=t123',
        'https://app.im.codes',
        trusted,
      ),
    ).toBeNull();
    expect(
      validateTunnelWsUrl(
        'wss://app.im.codes/api/server/srv-1/tcp-tunnel?ticket=t123',
        'https://untrusted.example',
        trusted,
      ),
    ).toBeNull();

    // Non-tunnel path or missing ticket or embedded credentials rejected
    expect(
      validateTunnelWsUrl(
        'wss://app.im.codes/api/server/srv-1/ws?ticket=t123',
        'https://app.im.codes',
        trusted,
      ),
    ).toBeNull();
    expect(
      validateTunnelWsUrl(
        'wss://app.im.codes/api/server/srv-1/tcp-tunnel',
        'https://app.im.codes',
        trusted,
      ),
    ).toBeNull();
    expect(
      validateTunnelWsUrl(
        'wss://user:pass@app.im.codes/api/server/srv-1/tcp-tunnel?ticket=t123',
        'https://app.im.codes',
        trusted,
      ),
    ).toBeNull();
  });

  it('appends http://127.0.0.1:* to CSP frame-src cleanly', () => {
    expect(appendLoopbackFrameSrcToCsp("default-src 'self'; script-src 'self'")).toBe(
      "default-src 'self'; script-src 'self'; frame-src 'self' http://127.0.0.1:*",
    );
    expect(appendLoopbackFrameSrcToCsp("default-src 'self'; frame-src 'self' https://docs.example")).toBe(
      "default-src 'self'; frame-src 'self' https://docs.example http://127.0.0.1:*",
    );
    expect(appendLoopbackFrameSrcToCsp("frame-src 'self' http://127.0.0.1:*")).toBe(
      "frame-src 'self' http://127.0.0.1:*",
    );
  });

  it('opens loopback 127.0.0.1 server, relays HTTP & raw TCP via 5-byte WS frames, rejects untrusted senders, and cleans up', async () => {
    const httpSrv = http.createServer();
    const wss = new WebSocketServer({ server: httpSrv, path: '/api/server/srv-1/tcp-tunnel' });

    wss.on('connection', (ws) => {
      const reqBuffers = new Map<number, Buffer[]>();
      ws.on('message', (raw) => {
        const parsed = parseClientTcpTunnelFrame(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
        if (!parsed) return;
        if (parsed.op === TCP_TUNNEL_OP.OPEN) {
          reqBuffers.set(parsed.connId, []);
          return;
        }
        if (parsed.op === TCP_TUNNEL_OP.DATA) {
          const list = reqBuffers.get(parsed.connId);
          if (!list) return;
          list.push(Buffer.from(parsed.payload));
          const joined = Buffer.concat(list).toString('utf8');
          if (joined.includes('\r\n\r\n')) {
            const resp =
              'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 8\r\nConnection: close\r\n\r\nloop-ok!';
            ws.send(packClientTcpTunnelFrame(parsed.connId, TCP_TUNNEL_OP.DATA, Buffer.from(resp)));
            ws.send(packClientTcpTunnelFrame(parsed.connId, TCP_TUNNEL_OP.CLOSE));
          }
          return;
        }
        if (parsed.op === TCP_TUNNEL_OP.CLOSE) {
          reqBuffers.delete(parsed.connId);
        }
      });
    });

    await new Promise<void>((resolve) => httpSrv.listen(0, '127.0.0.1', resolve));
    const serverPort = (httpSrv.address() as net.AddressInfo).port;
    const origin = `http://127.0.0.1:${serverPort}`;

    cleanups.push(async () => {
      for (const client of wss.clients) client.terminate();
      httpSrv.closeAllConnections?.();
      await new Promise<void>((resolve) => wss.close(() => httpSrv.close(() => resolve())));
    });

    let trusted = true;
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    const controller = createPcAppTcpTunnelController({
      isTrustedSender: () => trusted,
      getActiveOrigin: () => origin,
      getTrustedOrigins: () => new Set([origin]),
      createWebSocket: (url) => new WebSocket(url) as never,
    });
    cleanups.push(() => controller.dispose());

    controller.registerIpc({
      handle: (channel, fn) => handlers.set(channel, fn as never),
      removeHandler: (channel) => handlers.delete(channel),
    });

    const openHandler = handlers.get(PC_APP_TCP_TUNNEL_CHANNELS.open)!;
    const closeHandler = handlers.get(PC_APP_TCP_TUNNEL_CHANNELS.close)!;

    // Untrusted sender rejected
    trusted = false;
    await expect(
      openHandler({ sender: {} }, { wsUrl: `ws://127.0.0.1:${serverPort}/api/server/srv-1/tcp-tunnel?ticket=t1` }),
    ).rejects.toThrow('untrusted_sender');

    // Trusted sender opens loopback tunnel
    trusted = true;
    const opened = (await openHandler(
      { sender: {} },
      { wsUrl: `ws://127.0.0.1:${serverPort}/api/server/srv-1/tcp-tunnel?ticket=t1` },
    )) as { tunnelId: string; localPort: number };

    expect(opened.localPort).toBeGreaterThan(0);
    expect(controller.getActiveTunnelCount()).toBe(1);
    expect(controller.isAllowedLoopbackUrl(`http://127.0.0.1:${opened.localPort}/app`)).toBe(true);
    expect(controller.isAllowedLoopbackUrl(`http://127.0.0.1:${opened.localPort + 1}/app`)).toBe(false);

    // Fetch real HTTP over the 127.0.0.1 loopback server
    const body = await new Promise<string>((resolve, reject) => {
      http
        .get(`http://127.0.0.1:${opened.localPort}/index.html`, (res) => {
          let chunks = '';
          res.setEncoding('utf8');
          res.on('data', (c) => {
            chunks += c;
          });
          res.on('end', () => resolve(chunks));
        })
        .on('error', reject);
    });
    expect(body).toBe('loop-ok!');

    // Close removes tunnel and loopback listener
    expect(await closeHandler({ sender: {} }, { tunnelId: opened.tunnelId })).toBe(true);
    expect(controller.getActiveTunnelCount()).toBe(0);
    expect(controller.isAllowedLoopbackUrl(`http://127.0.0.1:${opened.localPort}/app`)).toBe(false);
  });

  it('allows subframe redirects to active tunnel ports while blocking top-level navigation to loopback', async () => {
    const { attachChildWindowSecurityGuards } = await import('../src/security.js');
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const wc = {
      getURL: () => 'https://app.im.codes/',
      on: (ev: string, fn: (...args: unknown[]) => void) => {
        listeners.set(ev, fn);
      },
      setWindowOpenHandler: () => {},
    };

    let allowedPort = 43210;
    attachChildWindowSecurityGuards({
      webContents: wc as never,
      getActiveOrigin: () => 'https://app.im.codes',
      getTrustedOrigins: () => new Set(['https://app.im.codes']),
      openExternal: () => {},
      isAllowedSubframeUrl: (url) => url.startsWith(`http://127.0.0.1:${allowedPort}/`),
    });

    const onRedirect = listeners.get('will-redirect')!;
    const mainPrevented = { count: 0 };
    onRedirect({ preventDefault: () => { mainPrevented.count += 1; }, isMainFrame: true }, 'http://127.0.0.1:43210/dash');
    expect(mainPrevented.count).toBe(1);

    const subframePrevented = { count: 0 };
    onRedirect({ preventDefault: () => { subframePrevented.count += 1; }, isMainFrame: false }, 'http://127.0.0.1:43210/dash');
    expect(subframePrevented.count).toBe(0);

    allowedPort = 99999;
    const wrongPortPrevented = { count: 0 };
    onRedirect({ preventDefault: () => { wrongPortPrevented.count += 1; }, isMainFrame: false }, 'http://127.0.0.1:43210/dash');
    expect(wrongPortPrevented.count).toBe(1);
  });
});
