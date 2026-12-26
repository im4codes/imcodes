import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import {
  TCP_TUNNEL_CLIENT_HEADER_BYTES,
  TCP_TUNNEL_CLOSE_ABORT,
  TCP_TUNNEL_CLOSE_DRAINED,
  TCP_TUNNEL_LIMITS,
  TCP_TUNNEL_MAX_PREFERRED_PORTS,
  TCP_TUNNEL_OP,
  isTcpTunnelAbortClose,
  packClientTcpTunnelCloseAbortFrame,
  packClientTcpTunnelFrame,
  parseClientTcpTunnelFrame,
} from '../../../shared/local-tcp-tunnel.js';
import {
  PC_APP_TCP_TUNNEL_CHANNELS,
  PC_APP_TCP_TUNNEL_CLOSE_ABORT,
  PC_APP_TCP_TUNNEL_CLOSE_DRAINED,
  PC_APP_TCP_TUNNEL_HEADER_BYTES,
  PC_APP_TCP_TUNNEL_MAX_CHUNK_BYTES,
  PC_APP_TCP_TUNNEL_MAX_PREFERRED_PORTS,
  PC_APP_TCP_TUNNEL_MAX_STREAMS,
  PC_APP_TCP_TUNNEL_OP,
  appendLoopbackFrameSrcToCsp,
  createPcAppTcpTunnelController,
  validateTunnelWsUrl,
  type PcAppTcpTunnelOpenResult,
  type TcpTunnelWebSocketLike,
} from '../src/tcp-tunnel-ipc.js';
import type { PcAppIpcFrameLike, PcAppIpcInvokeEventLike } from '../src/voice-ipc.js';

describe('pc-app tcp-tunnel-ipc', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('keeps wire constants aligned with shared/local-tcp-tunnel.ts', () => {
    expect(PC_APP_TCP_TUNNEL_OP).toEqual({
      OPEN: TCP_TUNNEL_OP.OPEN,
      OPENED: TCP_TUNNEL_OP.OPENED,
      DATA: TCP_TUNNEL_OP.DATA,
      CLOSE: TCP_TUNNEL_OP.CLOSE,
      PING: TCP_TUNNEL_OP.PING,
      PONG: TCP_TUNNEL_OP.PONG,
    });
    expect('PAUSE' in PC_APP_TCP_TUNNEL_OP).toBe(false);
    expect('RESUME' in PC_APP_TCP_TUNNEL_OP).toBe(false);
    expect(PC_APP_TCP_TUNNEL_CLOSE_ABORT).toBe(TCP_TUNNEL_CLOSE_ABORT);
    expect(PC_APP_TCP_TUNNEL_CLOSE_DRAINED).toBe(TCP_TUNNEL_CLOSE_DRAINED);
    expect(PC_APP_TCP_TUNNEL_HEADER_BYTES).toBe(TCP_TUNNEL_CLIENT_HEADER_BYTES);
    expect(PC_APP_TCP_TUNNEL_MAX_CHUNK_BYTES).toBe(TCP_TUNNEL_LIMITS.MAX_CHUNK_BYTES);
    expect(PC_APP_TCP_TUNNEL_MAX_STREAMS).toBe(TCP_TUNNEL_LIMITS.MAX_STREAMS_PER_SESSION);
    expect(PC_APP_TCP_TUNNEL_MAX_PREFERRED_PORTS).toBe(TCP_TUNNEL_MAX_PREFERRED_PORTS);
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

    expect(
      validateTunnelWsUrl(
        'ws://app.im.codes/api/server/srv-1/tcp-tunnel?ticket=t123',
        'https://app.im.codes',
        trusted,
      ),
    ).toBeNull();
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

  it('opens loopback 127.0.0.1 server returning localUrl, sequences OPEN/OPENED, supports half-close EOF, and notifies on WS drop', async () => {
    const httpSrv = http.createServer();
    const wss = new WebSocketServer({ noServer: true });
    httpSrv.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        const halfOpenTargetBuffers = new Map<number, Buffer[]>();
        ws.on('message', (raw) => {
          const parsed = parseClientTcpTunnelFrame(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
          if (!parsed) return;
          if (parsed.op === TCP_TUNNEL_OP.PING) {
            ws.send(packClientTcpTunnelFrame(0, TCP_TUNNEL_OP.PONG));
            return;
          }
          if (parsed.op === TCP_TUNNEL_OP.OPEN) {
            halfOpenTargetBuffers.set(parsed.connId, []);
            ws.send(packClientTcpTunnelFrame(parsed.connId, TCP_TUNNEL_OP.OPENED));
            return;
          }
          if (parsed.op === TCP_TUNNEL_OP.DATA) {
            const chunks = halfOpenTargetBuffers.get(parsed.connId);
            if (!chunks) return;
            chunks.push(Buffer.from(parsed.payload));
            return;
          }
          if (parsed.op === TCP_TUNNEL_OP.CLOSE && !isTcpTunnelAbortClose(parsed.payload)) {
            const chunks = halfOpenTargetBuffers.get(parsed.connId) ?? [];
            const full = Buffer.concat(chunks).toString('utf8');
            halfOpenTargetBuffers.delete(parsed.connId);
            setTimeout(() => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(packClientTcpTunnelFrame(parsed.connId, TCP_TUNNEL_OP.DATA, Buffer.from(`EOF_RESP:${full}`)));
                ws.send(packClientTcpTunnelFrame(parsed.connId, TCP_TUNNEL_OP.CLOSE));
              }
            }, 30);
          }
        });
      });
    });

    await new Promise<void>((resolve) => httpSrv.listen(0, '127.0.0.1', resolve));
    const port = (httpSrv.address() as net.AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;
    cleanups.push(async () => {
      for (const client of wss.clients) client.terminate();
      httpSrv.closeAllConnections?.();
      await new Promise<void>((resolve) => wss.close(() => httpSrv.close(() => resolve())));
    });

    const closedNotices: Array<{ tunnelId: string; reason: string }> = [];
    let trusted = true;
    const handlers = new Map<string, (ev: PcAppIpcInvokeEventLike, arg: unknown) => Promise<unknown>>();
    const controller = createPcAppTcpTunnelController({
      isTrustedSender: () => trusted,
      getActiveOrigin: () => origin,
      getTrustedOrigins: () => new Set([origin]),
      createWebSocket: (url) => new WebSocket(url) as unknown as TcpTunnelWebSocketLike,
      onTunnelClosed: (payload) => closedNotices.push(payload),
    });
    controller.registerIpc({
      handle: (ch, fn) => handlers.set(ch, fn),
      removeHandler: (ch) => handlers.delete(ch),
    });
    cleanups.push(() => controller.dispose());

    const senderObj = { id: 'win-1' };
    const event = { sender: senderObj } as unknown as PcAppIpcInvokeEventLike;

    // Untrusted sender rejected
    trusted = false;
    await expect(
      handlers.get(PC_APP_TCP_TUNNEL_CHANNELS.open)!(event, {
        wsUrl: `ws://127.0.0.1:${port}/api/server/srv-1/tcp-tunnel?ticket=t1`,
      }),
    ).rejects.toThrow('untrusted_sender');

    trusted = true;
    const opened = (await handlers.get(PC_APP_TCP_TUNNEL_CHANNELS.open)!(event, {
      wsUrl: `ws://127.0.0.1:${port}/api/server/srv-1/tcp-tunnel?ticket=t1`,
    })) as PcAppTcpTunnelOpenResult;
    expect(opened.localPort).toBeGreaterThan(0);
    expect(opened.localUrl).toBe(`http://127.0.0.1:${opened.localPort}`);
    expect(controller.isAllowedLoopbackUrl(`http://127.0.0.1:${opened.localPort}/app`)).toBe(true);
    expect(controller.isAllowedLoopbackUrl(`http://127.0.0.1:${opened.localPort + 1}/app`)).toBe(false);

    // Real TCP half-open client writes request + calls end(), then reads EOF-triggered server response
    const eofResult = await new Promise<string>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: opened.localPort });
      const parts: Buffer[] = [];
      sock.on('data', (chunk) => parts.push(chunk));
      sock.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
      sock.on('error', reject);
      sock.end('hello-eof');
    });
    expect(eofResult).toBe('EOF_RESP:hello-eof');

    // Unsolicited WS drop notifies renderer immediately
    for (const c of wss.clients) c.close(1001, 'dropped');
    await new Promise((r) => setTimeout(r, 60));
    expect(closedNotices.some((n) => n.tunnelId === opened.tunnelId)).toBe(true);
    expect(controller.getActiveTunnelCount()).toBe(0);
  });

  it('aborts pending handshake cleanly on closeAll/navigation/origin-change and enforces capacity including pending opens', async () => {
    const delayedSockets: Array<{ ws: TcpTunnelWebSocketLike; triggerOpen: () => void }> = [];
    let currentOrigin: string | null = 'https://app.im.codes';
    const handlers = new Map<string, (ev: PcAppIpcInvokeEventLike, arg: unknown) => Promise<unknown>>();

    const controller = createPcAppTcpTunnelController({
      isTrustedSender: () => true,
      getActiveOrigin: () => currentOrigin,
      getTrustedOrigins: () => new Set(['https://app.im.codes']),
      maxTunnels: 2,
      connectTimeoutMs: 5000,
      createWebSocket: () => {
        const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
        const ws: TcpTunnelWebSocketLike = {
          readyState: 0,
          send: () => {},
          close: () => {
            (ws as { readyState: number }).readyState = 3;
          },
          addEventListener: (type, fn) => {
            (listeners[type] ??= []).push(fn);
          },
        };
        delayedSockets.push({
          ws,
          triggerOpen: () => {
            (ws as { readyState: number }).readyState = 1;
            for (const fn of listeners['open'] ?? []) fn();
          },
        });
        return ws;
      },
    });
    controller.registerIpc({
      handle: (ch, fn) => handlers.set(ch, fn),
      removeHandler: (ch) => handlers.delete(ch),
    });
    cleanups.push(() => controller.dispose());

    const senderObj = { id: 'win-1' };
    const event = { sender: senderObj } as unknown as PcAppIpcInvokeEventLike;
    const wsUrl = 'wss://app.im.codes/api/server/srv-1/tcp-tunnel?ticket=t1';

    const p1 = handlers.get(PC_APP_TCP_TUNNEL_CHANNELS.open)!(event, { wsUrl });
    const p2 = handlers.get(PC_APP_TCP_TUNNEL_CHANNELS.open)!(event, { wsUrl });
    // Capacity counted while pending!
    await expect(handlers.get(PC_APP_TCP_TUNNEL_CHANNELS.open)!(event, { wsUrl })).rejects.toThrow(
      'tunnel_limit_exceeded',
    );
    expect(controller.getActiveTunnelCount()).toBe(2);

    // Navigation calls closeAll() while p1 and p2 are still handshaking
    await controller.closeAll();
    await expect(p1).rejects.toThrow();
    await expect(p2).rejects.toThrow();
    expect(controller.getActiveTunnelCount()).toBe(0);

    // Delayed ws open firing after closeAll must not revive anything
    for (const d of delayedSockets) d.triggerOpen();
    expect(controller.getActiveTunnelCount()).toBe(0);

    // Origin switch during pending open aborts without leaking
    const p3 = handlers.get(PC_APP_TCP_TUNNEL_CHANNELS.open)!(event, { wsUrl });
    currentOrigin = null;
    delayedSockets[delayedSockets.length - 1]!.triggerOpen();
    await expect(p3).rejects.toThrow('tunnel_aborted');
    expect(controller.getActiveTunnelCount()).toBe(0);
  });

  it('aborts downlink slow-consumer streams when writableLength exceeds maxSocketWriteQueueBytes', async () => {
    const httpSrv = http.createServer();
    const wss = new WebSocketServer({ noServer: true });
    let resolveAbort!: () => void;
    const abortObservedPromise = new Promise<void>((r) => { resolveAbort = r; });
    let openWs: WebSocket | null = null;
    httpSrv.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        openWs = ws;
        ws.on('message', (raw) => {
          const parsed = parseClientTcpTunnelFrame(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
          if (!parsed) return;
          if (parsed.op === TCP_TUNNEL_OP.OPEN) {
            ws.send(packClientTcpTunnelFrame(parsed.connId, TCP_TUNNEL_OP.OPENED));
            ws.send(packClientTcpTunnelFrame(parsed.connId, TCP_TUNNEL_OP.DATA, Buffer.alloc(1024, 0x41)));
            ws.send(packClientTcpTunnelFrame(parsed.connId, TCP_TUNNEL_OP.DATA, Buffer.alloc(1024, 0x42)));
            return;
          }
          if (parsed.op === TCP_TUNNEL_OP.CLOSE && isTcpTunnelAbortClose(parsed.payload)) {
            resolveAbort();
          }
        });
      });
    });

    await new Promise<void>((resolve) => httpSrv.listen(0, '127.0.0.1', resolve));
    const port = (httpSrv.address() as net.AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;
    cleanups.push(async () => {
      openWs?.terminate();
      httpSrv.closeAllConnections?.();
      await new Promise<void>((resolve) => wss.close(() => httpSrv.close(() => resolve())));
    });

    const handlers = new Map<string, (ev: PcAppIpcInvokeEventLike, arg: unknown) => Promise<unknown>>();
    const controller = createPcAppTcpTunnelController({
      isTrustedSender: () => true,
      getActiveOrigin: () => origin,
      getTrustedOrigins: () => new Set([origin]),
      maxSocketWriteQueueBytes: 512,
      createWebSocket: (url) => new WebSocket(url) as unknown as TcpTunnelWebSocketLike,
    });
    controller.registerIpc({
      handle: (ch, fn) => handlers.set(ch, fn),
      removeHandler: (ch) => handlers.delete(ch),
    });
    cleanups.push(() => controller.dispose());

    const res = (await handlers.get(PC_APP_TCP_TUNNEL_CHANNELS.open)!(
      { sender: { id: 'w1' } } as unknown as PcAppIpcInvokeEventLike,
      { wsUrl: `ws://127.0.0.1:${port}/api/server/srv-1/tcp-tunnel?ticket=t1` },
    )) as PcAppTcpTunnelOpenResult;

    const sock = net.createConnection({ host: '127.0.0.1', port: res.localPort });
    sock.pause();
    sock.on('error', () => {});
    cleanups.push(() => sock.destroy());
    await abortObservedPromise;
    expect(controller.getActiveTunnelCount()).toBe(1);
  });

  it('navigates ONLY the matching loopback preview subframe via navigate IPC without touching mainFrame or unrelated frames', async () => {
    const handlers = new Map<string, (ev: PcAppIpcInvokeEventLike, arg: unknown) => Promise<unknown>>();
    const mainExec = vi.fn(async () => undefined);
    const otherSubExec = vi.fn(async () => undefined);
    const previewSubExec = vi.fn(async () => undefined);

    const controller = createPcAppTcpTunnelController({
      isTrustedSender: () => true,
      getActiveOrigin: () => 'https://app.im.codes',
      getTrustedOrigins: () => new Set(['https://app.im.codes']),
      createWebSocket: () => {
        const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
        const ws: TcpTunnelWebSocketLike = {
          readyState: 1,
          send: () => {},
          close: () => {},
          addEventListener: (type, fn) => {
            (listeners[type] ??= []).push(fn);
            if (type === 'open') setTimeout(() => fn(), 0);
          },
        };
        return ws;
      },
    });
    controller.registerIpc({
      handle: (ch, fn) => handlers.set(ch, fn),
      removeHandler: (ch) => handlers.delete(ch),
    });
    cleanups.push(() => controller.dispose());

    const sender: { mainFrame?: PcAppIpcFrameLike } = {};
    const event = { sender } as unknown as PcAppIpcInvokeEventLike;
    const opened = (await handlers.get(PC_APP_TCP_TUNNEL_CHANNELS.open)!(event, {
      wsUrl: 'wss://app.im.codes/api/server/srv-1/tcp-tunnel?ticket=t1',
    })) as PcAppTcpTunnelOpenResult;

    const previewFrame: PcAppIpcFrameLike = {
      origin: `http://127.0.0.1:${opened.localPort}`,
      url: `http://127.0.0.1:${opened.localPort}/subpage`,
      isDestroyed: () => false,
      executeJavaScript: previewSubExec,
    };
    const otherFrame: PcAppIpcFrameLike = {
      origin: 'https://other.example',
      url: 'https://other.example/doc',
      isDestroyed: () => false,
      executeJavaScript: otherSubExec,
    };
    const mainFrame: PcAppIpcFrameLike = {
      origin: 'https://app.im.codes',
      url: 'https://app.im.codes/',
      isDestroyed: () => false,
      executeJavaScript: mainExec,
    };
    mainFrame.framesInSubtree = [mainFrame, otherFrame, previewFrame];
    sender.mainFrame = mainFrame;

    const backOk = await handlers.get(PC_APP_TCP_TUNNEL_CHANNELS.navigate)!(event, {
      tunnelId: opened.tunnelId,
      delta: -1,
    });
    expect(backOk).toBe(true);
    expect(previewSubExec).toHaveBeenCalledWith('window.history.back()', true);
    expect(mainExec).not.toHaveBeenCalled();
    expect(otherSubExec).not.toHaveBeenCalled();

    const fwdOk = await handlers.get(PC_APP_TCP_TUNNEL_CHANNELS.navigate)!(event, {
      tunnelId: opened.tunnelId,
      delta: 1,
    });
    expect(fwdOk).toBe(true);
    expect(previewSubExec).toHaveBeenCalledWith('window.history.forward()', true);
  });

  it('retains dual-FIN draining sockets in tunnel.sockets and destroys them on tunnel close', async () => {
    const handlers = new Map<string, (ev: PcAppIpcInvokeEventLike, arg: unknown) => Promise<unknown>>();
    let serverWs: WebSocket | null = null;
    let firstConnId = 0;
    let openedSent = false;
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    const port = (wss.address() as net.AddressInfo).port;
    cleanups.push(async () => {
      serverWs?.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    });

    const openedConnPromise = new Promise<number>((resolve) => {
      wss.on('connection', (ws) => {
        serverWs = ws;
        ws.on('message', (raw) => {
          const parsed = parseClientTcpTunnelFrame(new Uint8Array(Buffer.from(raw as Buffer)));
          if (!parsed) return;
          if (parsed.op === TCP_TUNNEL_OP.OPEN && !openedSent) {
            openedSent = true;
            firstConnId = parsed.connId;
            ws.send(packClientTcpTunnelFrame(parsed.connId, TCP_TUNNEL_OP.OPENED));
            resolve(parsed.connId);
          }
        });
      });
    });

    const origin = `http://127.0.0.1:${port}`;
    const controller = createPcAppTcpTunnelController({
      isTrustedSender: () => true,
      getActiveOrigin: () => origin,
      getTrustedOrigins: () => new Set([origin]),
      createWebSocket: (url) => new WebSocket(url) as unknown as TcpTunnelWebSocketLike,
    });
    controller.registerIpc({
      handle: (ch, fn) => handlers.set(ch, fn),
      removeHandler: (ch) => handlers.delete(ch),
    });
    cleanups.push(() => controller.dispose());

    const res = (await handlers.get(PC_APP_TCP_TUNNEL_CHANNELS.open)!(
      { sender: { id: 'w1' } } as unknown as PcAppIpcInvokeEventLike,
      { wsUrl: `ws://127.0.0.1:${port}/api/server/srv-1/tcp-tunnel?ticket=t1` },
    )) as PcAppTcpTunnelOpenResult;

    const sock = net.createConnection({ host: '127.0.0.1', port: res.localPort });
    sock.pause();
    sock.on('error', () => {});
    cleanups.push(() => sock.destroy());

    const connId = await openedConnPromise;
    expect(connId).toBe(firstConnId);

    // Send client half-close (localReadEnded = true) while reading stays paused.
    sock.end();

    // Wait briefly for daemon-side CLOSE from client FIN to reach serverWs, then push enough DATA + CLOSE (remoteWriteEnded = true)
    // so Node keeps writableLength > 0 behind the paused local reader.
    const chunk = Buffer.alloc(64 * 1024, 0x62);
    for (let i = 0; i < 85; i++) {
      serverWs!.send(packClientTcpTunnelFrame(connId, TCP_TUNNEL_OP.DATA, chunk));
      if (i % 16 === 15) await new Promise((r) => setTimeout(r, 2));
    }
    serverWs!.send(packClientTcpTunnelFrame(connId, TCP_TUNNEL_OP.CLOSE));

    await new Promise((r) => setTimeout(r, 80));

    let sockClosed = false;
    const sockClosePromise = new Promise<void>((resolve) => {
      sock.once('close', () => {
        sockClosed = true;
        resolve();
      });
    });
    expect(sockClosed).toBe(false);
    let drainedBytes = 0;
    sock.on('data', (d) => {
      drainedBytes += d.length;
    });

    // Closing the tunnel must destroy the tracked draining socket immediately instead of leaving all 85 chunks to drain.
    await handlers.get(PC_APP_TCP_TUNNEL_CHANNELS.close)!(
      { sender: { id: 'w1' } } as unknown as PcAppIpcInvokeEventLike,
      { tunnelId: res.tunnelId },
    );
    sock.resume();
    await sockClosePromise;
    expect(drainedBytes).toBeLessThan(85 * 64 * 1024);
    expect(controller.getActiveTunnelCount()).toBe(0);
  });

  it('binds exact free preferredPorts, falls back on occupied candidates, ignores invalid/privileged ports, and isolates concurrent same-port servers', async () => {
    const pickFreePort = async (): Promise<number> => {
      const s = net.createServer();
      await new Promise<void>((resolve) => s.listen({ host: '127.0.0.1', port: 0 }, resolve));
      const p = (s.address() as net.AddressInfo).port;
      await new Promise<void>((resolve) => s.close(() => resolve()));
      return p;
    };

    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    const wsPort = (wss.address() as net.AddressInfo).port;
    cleanups.push(async () => {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    });

    const handlers = new Map<string, (ev: PcAppIpcInvokeEventLike, arg: unknown) => Promise<unknown>>();
    const origin = `http://127.0.0.1:${wsPort}`;
    const controller = createPcAppTcpTunnelController({
      isTrustedSender: () => true,
      getActiveOrigin: () => origin,
      getTrustedOrigins: () => new Set([origin]),
      createWebSocket: (url) => new WebSocket(url) as unknown as TcpTunnelWebSocketLike,
    });
    controller.registerIpc({
      handle: (ch, fn) => handlers.set(ch, fn),
      removeHandler: (ch) => handlers.delete(ch),
    });
    cleanups.push(() => controller.dispose());
    const ev = { sender: { id: 'w1' } } as unknown as PcAppIpcInvokeEventLike;
    const wsUrl = `ws://127.0.0.1:${wsPort}/api/server/srv-1/tcp-tunnel?ticket=t1`;

    // 1. Free preferredPort binds exact port (and ignores invalid/privileged leading entries)
    const free1 = await pickFreePort();
    const res1 = (await handlers.get(PC_APP_TCP_TUNNEL_CHANNELS.open)!(ev, {
      wsUrl,
      preferredPorts: [0, -1, 80, 1023, 70000, Number.NaN, 3.5, '9999', free1],
    })) as PcAppTcpTunnelOpenResult;
    expect(res1.localPort).toBe(free1);
    expect(res1.localUrl).toBe(`http://127.0.0.1:${free1}`);

    // 2. Occupied candidate #1 falls back cleanly to free candidate #2 (simulating two servers targeting same port)
    const free2 = await pickFreePort();
    const res2 = (await handlers.get(PC_APP_TCP_TUNNEL_CHANNELS.open)!(ev, {
      wsUrl: `ws://127.0.0.1:${wsPort}/api/server/srv-2/tcp-tunnel?ticket=t2`,
      preferredPorts: [free1, free2],
    })) as PcAppTcpTunnelOpenResult;
    expect(res2.localPort).toBe(free2);
    expect(res2.localPort).not.toBe(res1.localPort);

    // 3. All candidates occupied falls back seamlessly to ephemeral port 0
    const res3 = (await handlers.get(PC_APP_TCP_TUNNEL_CHANNELS.open)!(ev, {
      wsUrl: `ws://127.0.0.1:${wsPort}/api/server/srv-3/tcp-tunnel?ticket=t3`,
      preferredPorts: [free1, free2],
    })) as PcAppTcpTunnelOpenResult;
    expect(res3.localPort).toBeGreaterThan(0);
    expect(res3.localPort).not.toBe(free1);
    expect(res3.localPort).not.toBe(free2);

    await controller.closeAll();
    expect(controller.getActiveTunnelCount()).toBe(0);
  });
});
