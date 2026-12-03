import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  TCP_TUNNEL_OP,
  packDaemonTcpTunnelFrame,
  packDaemonTcpTunnelOpenFrame,
  parseDaemonTcpTunnelFrame,
  type ParsedDaemonTcpTunnelFrame,
} from '../../shared/local-tcp-tunnel.js';
import {
  cleanupTcpTunnelsForLink,
  getActiveTcpTunnelCountForLink,
  handleTcpTunnelBinaryFrame,
  type TcpTunnelLink,
} from '../../src/daemon/tcp-tunnel-relay.js';

function createFakeLink(): {
  link: TcpTunnelLink;
  frames: ParsedDaemonTcpTunnelFrame[];
  rawFrames: Buffer[];
  setBufferedAmount: (bytes: number) => void;
  waitForFrame: (pred: (f: ParsedDaemonTcpTunnelFrame) => boolean, timeoutMs?: number) => Promise<ParsedDaemonTcpTunnelFrame>;
} {
  const frames: ParsedDaemonTcpTunnelFrame[] = [];
  const rawFrames: Buffer[] = [];
  const waiters: Array<{
    pred: (f: ParsedDaemonTcpTunnelFrame) => boolean;
    resolve: (f: ParsedDaemonTcpTunnelFrame) => void;
  }> = [];
  let bufferedAmount = 0;

  const link: TcpTunnelLink = {
    trySendBinary(data: Buffer) {
      rawFrames.push(Buffer.from(data));
      const parsed = parseDaemonTcpTunnelFrame(data);
      if (parsed) {
        frames.push(parsed);
        for (let i = waiters.length - 1; i >= 0; i--) {
          const w = waiters[i]!;
          if (w.pred(parsed)) {
            waiters.splice(i, 1);
            w.resolve(parsed);
          }
        }
      }
      return true;
    },
    getWsBufferedAmount() {
      return bufferedAmount;
    },
  };

  return {
    link,
    frames,
    rawFrames,
    setBufferedAmount: (bytes: number) => {
      bufferedAmount = bytes;
    },
    waitForFrame(pred, timeoutMs = 3000) {
      const existing = frames.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const entry = { pred, resolve };
        waiters.push(entry);
        const t = setTimeout(() => {
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error('Timed out waiting for daemon tcp-tunnel frame'));
        }, timeoutMs);
        const origResolve = entry.resolve;
        entry.resolve = (f) => {
          clearTimeout(t);
          origResolve(f);
        };
      });
    },
  };
}

describe('daemon tcp-tunnel-relay', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('ignores non-0x05 binary frames', () => {
    const fake = createFakeLink();
    const handled = handleTcpTunnelBinaryFrame(Buffer.from([0x01, 0, 1, 2, 3]), fake.link);
    expect(handled).toBe(false);
    expect(fake.frames).toHaveLength(0);
  });

  it('relays raw TCP bytes to 127.0.0.1 and closes cleanly', async () => {
    const serverChunks: Buffer[] = [];
    let serverClosed = false;
    const echoServer = net.createServer((socket) => {
      socket.on('data', (chunk) => {
        serverChunks.push(chunk);
        socket.write(Buffer.concat([Buffer.from('ECHO:'), chunk]));
      });
      socket.on('end', () => {
        serverClosed = true;
      });
    });

    await new Promise<void>((resolve) => echoServer.listen(0, '127.0.0.1', resolve));
    const port = (echoServer.address() as net.AddressInfo).port;
    const fake = createFakeLink();
    cleanups.push(async () => {
      cleanupTcpTunnelsForLink(fake.link);
      await new Promise<void>((resolve) => echoServer.close(() => resolve()));
    });

    const open = packDaemonTcpTunnelOpenFrame(11, port);
    expect(handleTcpTunnelBinaryFrame(Buffer.from(open), fake.link)).toBe(true);

    const payload = Buffer.from('hello loopback');
    const data = packDaemonTcpTunnelFrame(11, TCP_TUNNEL_OP.DATA, payload);
    expect(handleTcpTunnelBinaryFrame(Buffer.from(data), fake.link)).toBe(true);

    const reply = await fake.waitForFrame((f) => f.streamId === 11 && f.op === TCP_TUNNEL_OP.DATA);
    expect(Buffer.from(reply.payload).toString('utf8')).toBe('ECHO:hello loopback');
    expect(Buffer.concat(serverChunks).toString('utf8')).toBe('hello loopback');

    const close = packDaemonTcpTunnelFrame(11, TCP_TUNNEL_OP.CLOSE);
    expect(handleTcpTunnelBinaryFrame(Buffer.from(close), fake.link)).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(serverClosed).toBe(true);
    expect(getActiveTcpTunnelCountForLink(fake.link)).toBe(0);
  });

  it('passes through HTTP/1.1 + WebSocket upgrade transparently without L7 inspection', async () => {
    const httpServer = http.createServer((req, res) => {
      if (req.url === '/hello') {
        res.writeHead(200, { 'Content-Type': 'text/plain', 'X-App': 'native' });
        res.end('ok-http');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ noServer: true });
    httpServer.on('upgrade', (req, socket, head) => {
      if (req.url === '/ws') {
        wss.handleUpgrade(req, socket, head, (ws) => {
          ws.on('message', (msg) => ws.send(`ws-echo:${msg.toString()}`));
        });
      } else {
        socket.destroy();
      }
    });

    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = (httpServer.address() as net.AddressInfo).port;
    const fake = createFakeLink();
    cleanups.push(async () => {
      cleanupTcpTunnelsForLink(fake.link);
      wss.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    });

    // 1. Raw HTTP request over stream 21
    handleTcpTunnelBinaryFrame(Buffer.from(packDaemonTcpTunnelOpenFrame(21, port)), fake.link);
    handleTcpTunnelBinaryFrame(
      Buffer.from(
        packDaemonTcpTunnelFrame(
          21,
          TCP_TUNNEL_OP.DATA,
          Buffer.from('GET /hello HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'),
        ),
      ),
      fake.link,
    );

    await fake.waitForFrame((f) => f.streamId === 21 && f.op === TCP_TUNNEL_OP.CLOSE);
    const httpBytes = Buffer.concat(
      fake.frames
        .filter((f) => f.streamId === 21 && f.op === TCP_TUNNEL_OP.DATA)
        .map((f) => Buffer.from(f.payload)),
    ).toString('utf8');
    expect(httpBytes).toContain('HTTP/1.1 200 OK');
    expect(httpBytes).toContain('X-App: native');
    expect(httpBytes).toContain('ok-http');

    // 2. Raw WebSocket handshake + frame over stream 22
    handleTcpTunnelBinaryFrame(Buffer.from(packDaemonTcpTunnelOpenFrame(22, port)), fake.link);
    handleTcpTunnelBinaryFrame(
      Buffer.from(
        packDaemonTcpTunnelFrame(
          22,
          TCP_TUNNEL_OP.DATA,
          Buffer.from(
            'GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
          ),
        ),
      ),
      fake.link,
    );

    const handshakeReply = await fake.waitForFrame((f) => f.streamId === 22 && f.op === TCP_TUNNEL_OP.DATA);
    expect(Buffer.from(handshakeReply.payload).toString('utf8')).toContain('101 Switching Protocols');
    cleanupTcpTunnelsForLink(fake.link);
    expect(getActiveTcpTunnelCountForLink(fake.link)).toBe(0);
  });

  it('sends CLOSE when loopback port refuses connections and cleans up on disconnect', async () => {
    // Allocate then immediately close an ephemeral port so connect refuses deterministically.
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const closedPort = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const fake = createFakeLink();
    cleanups.push(() => cleanupTcpTunnelsForLink(fake.link));

    handleTcpTunnelBinaryFrame(Buffer.from(packDaemonTcpTunnelOpenFrame(31, closedPort)), fake.link);
    const closeFrame = await fake.waitForFrame((f) => f.streamId === 31 && f.op === TCP_TUNNEL_OP.CLOSE);
    expect(closeFrame.op).toBe(TCP_TUNNEL_OP.CLOSE);
    expect(getActiveTcpTunnelCountForLink(fake.link)).toBe(0);

    // Also verify cleanupTcpTunnelsForLink destroys live streams.
    const heldSockets: net.Socket[] = [];
    const holdServer = net.createServer((s) => heldSockets.push(s));
    await new Promise<void>((resolve) => holdServer.listen(0, '127.0.0.1', resolve));
    const holdPort = (holdServer.address() as net.AddressInfo).port;
    cleanups.push(async () => {
      for (const s of heldSockets) s.destroy();
      await new Promise<void>((resolve) => holdServer.close(() => resolve()));
    });

    handleTcpTunnelBinaryFrame(Buffer.from(packDaemonTcpTunnelOpenFrame(32, holdPort)), fake.link);
    await new Promise((r) => setTimeout(r, 40));
    expect(getActiveTcpTunnelCountForLink(fake.link)).toBe(1);
    cleanupTcpTunnelsForLink(fake.link);
    expect(getActiveTcpTunnelCountForLink(fake.link)).toBe(0);
  });
});
