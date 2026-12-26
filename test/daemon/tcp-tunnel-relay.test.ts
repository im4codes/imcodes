import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  TCP_TUNNEL_CLOSE_ABORT,
  TCP_TUNNEL_CLOSE_DRAINED,
  TCP_TUNNEL_LIMITS,
  TCP_TUNNEL_OP,
  isTcpTunnelAbortClose,
  isTcpTunnelDrainedClose,
  packDaemonTcpTunnelCloseAbortFrame,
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

  it('ignores non-0x05 binary frames and replies PONG to daemon PING', () => {
    const fake = createFakeLink();
    const handled = handleTcpTunnelBinaryFrame(Buffer.from([0x01, 0, 1, 2, 3]), fake.link);
    expect(handled).toBe(false);
    expect(fake.frames).toHaveLength(0);

    const pingHandled = handleTcpTunnelBinaryFrame(
      Buffer.from(packDaemonTcpTunnelFrame(0, TCP_TUNNEL_OP.PING)),
      fake.link,
    );
    expect(pingHandled).toBe(true);
    expect(fake.frames).toHaveLength(1);
    expect(fake.frames[0]!.op).toBe(TCP_TUNNEL_OP.PONG);
    expect(fake.frames[0]!.streamId).toBe(0);
    expect(fake.rawFrames[0]![0]).toBe(0x05);
    expect(fake.rawFrames[0]![1]).toBe(TCP_TUNNEL_OP.PONG);
  });

  it('emits OPENED on connect, relays raw TCP bytes to 127.0.0.1, and cleans up on half-close completion', async () => {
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
    const opened = await fake.waitForFrame((f) => f.streamId === 11 && f.op === TCP_TUNNEL_OP.OPENED);
    expect(opened.payload.byteLength).toBe(0);

    const payload = Buffer.from('hello loopback');
    const data = packDaemonTcpTunnelFrame(11, TCP_TUNNEL_OP.DATA, payload);
    expect(handleTcpTunnelBinaryFrame(Buffer.from(data), fake.link)).toBe(true);

    const reply = await fake.waitForFrame((f) => f.streamId === 11 && f.op === TCP_TUNNEL_OP.DATA);
    expect(Buffer.from(reply.payload).toString('utf8')).toBe('ECHO:hello loopback');
    expect(Buffer.concat(serverChunks).toString('utf8')).toBe('hello loopback');

    const close = packDaemonTcpTunnelFrame(11, TCP_TUNNEL_OP.CLOSE);
    expect(handleTcpTunnelBinaryFrame(Buffer.from(close), fake.link)).toBe(true);
    await fake.waitForFrame((f) => f.streamId === 11 && f.op === TCP_TUNNEL_OP.CLOSE);
    await new Promise((r) => setTimeout(r, 30));
    expect(serverClosed).toBe(true);
    expect(getActiveTcpTunnelCountForLink(fake.link)).toBe(0);
  });

  it('preserves full TCP half-close (EOF) response written by target server after reading EOF', async () => {
    const receivedParts: Buffer[] = [];
    const eofServer = net.createServer({ allowHalfOpen: true }, (socket) => {
      socket.on('data', (chunk) => {
        receivedParts.push(chunk);
      });
      socket.on('end', () => {
        const req = Buffer.concat(receivedParts).toString('utf8');
        setTimeout(() => {
          socket.write(`ACK_AFTER_EOF:${req}`);
          socket.end();
        }, 40);
      });
    });

    await new Promise<void>((resolve) => eofServer.listen(0, '127.0.0.1', resolve));
    const port = (eofServer.address() as net.AddressInfo).port;
    const fake = createFakeLink();
    cleanups.push(async () => {
      cleanupTcpTunnelsForLink(fake.link);
      await new Promise<void>((resolve) => eofServer.close(() => resolve()));
    });

    handleTcpTunnelBinaryFrame(Buffer.from(packDaemonTcpTunnelOpenFrame(15, port)), fake.link);
    await fake.waitForFrame((f) => f.streamId === 15 && f.op === TCP_TUNNEL_OP.OPENED);

    handleTcpTunnelBinaryFrame(
      Buffer.from(packDaemonTcpTunnelFrame(15, TCP_TUNNEL_OP.DATA, Buffer.from('req-body'))),
      fake.link,
    );
    // Client sends orderly FIN (empty CLOSE payload) immediately after writing request.
    handleTcpTunnelBinaryFrame(Buffer.from(packDaemonTcpTunnelFrame(15, TCP_TUNNEL_OP.CLOSE)), fake.link);

    const dataReply = await fake.waitForFrame((f) => f.streamId === 15 && f.op === TCP_TUNNEL_OP.DATA);
    expect(Buffer.from(dataReply.payload).toString('utf8')).toBe('ACK_AFTER_EOF:req-body');

    const finReply = await fake.waitForFrame((f) => f.streamId === 15 && f.op === TCP_TUNNEL_OP.CLOSE);
    expect(isTcpTunnelAbortClose(finReply.payload)).toBe(false);
    await new Promise((r) => setTimeout(r, 30));
    expect(getActiveTcpTunnelCountForLink(fake.link)).toBe(0);
  });

  it('destroys socket immediately on CLOSE ABORT without waiting for target EOF', async () => {
    const heldSockets: net.Socket[] = [];
    const holdServer = net.createServer({ allowHalfOpen: true }, (s) => heldSockets.push(s));
    await new Promise<void>((resolve) => holdServer.listen(0, '127.0.0.1', resolve));
    const holdPort = (holdServer.address() as net.AddressInfo).port;
    const fake = createFakeLink();
    cleanups.push(async () => {
      cleanupTcpTunnelsForLink(fake.link);
      for (const s of heldSockets) s.destroy();
      await new Promise<void>((resolve) => holdServer.close(() => resolve()));
    });

    handleTcpTunnelBinaryFrame(Buffer.from(packDaemonTcpTunnelOpenFrame(16, holdPort)), fake.link);
    await fake.waitForFrame((f) => f.streamId === 16 && f.op === TCP_TUNNEL_OP.OPENED);
    expect(getActiveTcpTunnelCountForLink(fake.link)).toBe(1);

    handleTcpTunnelBinaryFrame(Buffer.from(packDaemonTcpTunnelCloseAbortFrame(16)), fake.link);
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
    await fake.waitForFrame((f) => f.streamId === 21 && f.op === TCP_TUNNEL_OP.OPENED);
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
    await fake.waitForFrame((f) => f.streamId === 22 && f.op === TCP_TUNNEL_OP.OPENED);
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

  it('sends abort CLOSE when loopback port refuses connections and cleans up on disconnect', async () => {
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const closedPort = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const fake = createFakeLink();
    cleanups.push(() => cleanupTcpTunnelsForLink(fake.link));

    handleTcpTunnelBinaryFrame(Buffer.from(packDaemonTcpTunnelOpenFrame(31, closedPort)), fake.link);
    const closeFrame = await fake.waitForFrame((f) => f.streamId === 31 && f.op === TCP_TUNNEL_OP.CLOSE);
    expect(closeFrame.op).toBe(TCP_TUNNEL_OP.CLOSE);
    expect(Array.from(closeFrame.payload)).toEqual([TCP_TUNNEL_CLOSE_ABORT]);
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
    await fake.waitForFrame((f) => f.streamId === 32 && f.op === TCP_TUNNEL_OP.OPENED);
    expect(getActiveTcpTunnelCountForLink(fake.link)).toBe(1);
    cleanupTcpTunnelsForLink(fake.link);
    expect(getActiveTcpTunnelCountForLink(fake.link)).toBe(0);
  });

  it('retains dual-FIN draining sockets until slow reader finishes or server ABORT evicts them', async () => {
    const serverSockets: net.Socket[] = [];
    const slowServer = net.createServer((sock) => {
      sock.pause();
      serverSockets.push(sock);
      // Half-close server write side immediately while keeping read side paused.
      sock.end();
    });
    await new Promise<void>((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
    const port = (slowServer.address() as net.AddressInfo).port;
    const fake = createFakeLink();
    const clientSockets: net.Socket[] = [];
    const origCreateConnection = net.createConnection;
    const createConnectionSpy = vi.spyOn(net, 'createConnection').mockImplementation(((
      ...args: Parameters<typeof net.createConnection>
    ) => {
      const sock = origCreateConnection.apply(net, args);
      clientSockets.push(sock);
      return sock;
    }) as typeof net.createConnection);
    cleanups.push(async () => {
      createConnectionSpy.mockRestore();
      cleanupTcpTunnelsForLink(fake.link);
      for (const s of serverSockets) s.destroy();
      await new Promise<void>((resolve) => slowServer.close(() => resolve()));
    });

    const bigChunk = Buffer.alloc(64 * 1024, 0x61);
    const targetQueueBytes = 512 * 1024;
    const maxChunks = 150;

    async function fillDualFinWriteQueue(
      streamId: number,
      clientSock: net.Socket,
      link: TcpTunnelLink,
    ): Promise<number> {
      let sentBytes = 0;
      for (let i = 0; i < maxChunks; i++) {
        handleTcpTunnelBinaryFrame(
          Buffer.from(packDaemonTcpTunnelFrame(streamId, TCP_TUNNEL_OP.DATA, bigChunk)),
          link,
        );
        sentBytes += bigChunk.length;
        if (clientSock.writableLength >= targetQueueBytes || i % 16 === 15) {
          // Yield so libuv flushes into kernel buffers; stop only once Node retains >= targetQueueBytes.
          await new Promise((r) => setTimeout(r, 2));
          if (clientSock.writableLength >= targetQueueBytes) {
            break;
          }
        }
      }
      expect(clientSock.writableLength).toBeGreaterThan(0);
      expect(clientSock.writableLength).toBeLessThan(TCP_TUNNEL_LIMITS.MAX_SOCKET_WRITE_QUEUE_BYTES);
      return sentBytes;
    }

    async function openAndEnterDualFinDraining(streamId: number, socketIndex: number): Promise<number> {
      handleTcpTunnelBinaryFrame(Buffer.from(packDaemonTcpTunnelOpenFrame(streamId, port)), fake.link);
      await fake.waitForFrame((f) => f.streamId === streamId && f.op === TCP_TUNNEL_OP.OPENED);
      await fake.waitForFrame((f) => f.streamId === streamId && f.op === TCP_TUNNEL_OP.CLOSE);

      const clientSock = clientSockets[socketIndex];
      expect(clientSock).toBeDefined();
      const sentBytes = await fillDualFinWriteQueue(streamId, clientSock!, fake.link);

      // Client half-close after daemon already saw localReadEnded -> enters dual-FIN draining state.
      handleTcpTunnelBinaryFrame(
        Buffer.from(packDaemonTcpTunnelFrame(streamId, TCP_TUNNEL_OP.CLOSE)),
        fake.link,
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(clientSock!.writableLength).toBeGreaterThan(0);
      expect(getActiveTcpTunnelCountForLink(fake.link)).toBe(1);
      return sentBytes;
    }

    // Case A: dual-FIN socket remains tracked and is destroyed on ABORT while draining.
    await openAndEnterDualFinDraining(41, 0);

    const closedSockA = new Promise<void>((resolve) => {
      serverSockets[0]!.once('close', () => resolve());
    });
    handleTcpTunnelBinaryFrame(Buffer.from(packDaemonTcpTunnelCloseAbortFrame(41)), fake.link);
    expect(getActiveTcpTunnelCountForLink(fake.link)).toBe(0);
    // Resume server sock after abort to observe socket closure promptly.
    serverSockets[0]!.resume();
    await closedSockA;

    // Case B: slow reader drains cleanly -> emits CLOSE([0x02]) and drops count to 0.
    const sentBytesB = await openAndEnterDualFinDraining(42, 1);

    let drainedBytes = 0;
    const serverEndPromise = new Promise<void>((resolve) => {
      serverSockets[1]!.on('end', () => resolve());
    });
    serverSockets[1]!.on('data', (d) => {
      drainedBytes += d.length;
    });
    serverSockets[1]!.resume();

    const drainedFrame = await fake.waitForFrame(
      (f) => f.streamId === 42 && f.op === TCP_TUNNEL_OP.CLOSE && isTcpTunnelDrainedClose(f.payload),
    );
    await serverEndPromise;
    expect(Array.from(drainedFrame.payload)).toEqual([TCP_TUNNEL_CLOSE_DRAINED]);
    expect(drainedBytes).toBe(sentBytesB);
    expect(getActiveTcpTunnelCountForLink(fake.link)).toBe(0);
  });

  it('pauses and resumes local socket reads independently for server PAUSE/RESUME and WS backpressure', async () => {
    const serverSockets: net.Socket[] = [];
    const serverSocketWaiters = new Map<number, Array<(sock: net.Socket) => void>>();
    const waitForServerSocket = (index: number): Promise<net.Socket> => {
      const existing = serverSockets[index];
      if (existing) return Promise.resolve(existing);
      return new Promise<net.Socket>((resolve) => {
        const list = serverSocketWaiters.get(index) ?? [];
        list.push(resolve);
        serverSocketWaiters.set(index, list);
      });
    };
    const producerServer = net.createServer((sock) => {
      const index = serverSockets.length;
      serverSockets.push(sock);
      const waiters = serverSocketWaiters.get(index);
      if (waiters) {
        serverSocketWaiters.delete(index);
        for (const resolve of waiters) resolve(sock);
      }
    });
    await new Promise<void>((resolve) => producerServer.listen(0, '127.0.0.1', resolve));
    const port = (producerServer.address() as net.AddressInfo).port;
    const fake = createFakeLink();
    cleanups.push(async () => {
      cleanupTcpTunnelsForLink(fake.link);
      for (const s of serverSockets) s.destroy();
      await new Promise<void>((resolve) => producerServer.close(() => resolve()));
    });

    const clientSockets: net.Socket[] = [];
    const origCreateConnection = net.createConnection;
    const spy = vi.spyOn(net, 'createConnection').mockImplementation(((
      ...args: Parameters<typeof net.createConnection>
    ) => {
      const sock = origCreateConnection.apply(net, args);
      clientSockets.push(sock);
      return sock;
    }) as typeof net.createConnection);
    cleanups.push(() => spy.mockRestore());

    const dataBytesFor = (streamId: number) => fake.frames
      .filter((f) => f.streamId === streamId && f.op === TCP_TUNNEL_OP.DATA)
      .reduce((sum, f) => sum + f.payload.byteLength, 0);

    // Case 1: Server PAUSE halts reads; RESUME delivers all buffered bytes.
    handleTcpTunnelBinaryFrame(Buffer.from(packDaemonTcpTunnelOpenFrame(51, port)), fake.link);
    await fake.waitForFrame((f) => f.streamId === 51 && f.op === TCP_TUNNEL_OP.OPENED);
    const serverSock1 = await waitForServerSocket(0);
    const sock1 = clientSockets[0]!;
    expect(handleTcpTunnelBinaryFrame(Buffer.from(packDaemonTcpTunnelFrame(51, TCP_TUNNEL_OP.PAUSE)), fake.link)).toBe(true);
    expect(sock1.isPaused()).toBe(true);

    const payload1 = Buffer.alloc(32 * 1024, 0x42);
    serverSock1.write(payload1);
    await new Promise((r) => setTimeout(r, 40));
    expect(dataBytesFor(51)).toBe(0);

    expect(handleTcpTunnelBinaryFrame(Buffer.from(packDaemonTcpTunnelFrame(51, TCP_TUNNEL_OP.RESUME)), fake.link)).toBe(true);
    await vi.waitFor(() => expect(dataBytesFor(51)).toBe(payload1.length));

    // Case 2: Both pausedByBackpressure and pausedByServer active:
    // clearing WS bufferedAmount must NOT resume while pausedByServer is true,
    // and RESUME must NOT resume while pausedByBackpressure is still true.
    handleTcpTunnelBinaryFrame(Buffer.from(packDaemonTcpTunnelOpenFrame(52, port)), fake.link);
    await fake.waitForFrame((f) => f.streamId === 52 && f.op === TCP_TUNNEL_OP.OPENED);
    const serverSock2 = await waitForServerSocket(1);
    const sock2 = clientSockets[1]!;

    fake.setBufferedAmount(TCP_TUNNEL_LIMITS.MAX_WS_BUFFERED_BYTES + 1024);
    serverSock2.write(Buffer.alloc(16 * 1024, 0x43));
    await vi.waitFor(() => expect(dataBytesFor(52)).toBe(16 * 1024));
    expect(sock2.isPaused()).toBe(true);

    // Server sends PAUSE while local WS backpressure is active
    handleTcpTunnelBinaryFrame(Buffer.from(packDaemonTcpTunnelFrame(52, TCP_TUNNEL_OP.PAUSE)), fake.link);
    // Drain local WS buffer -> must remain paused because pausedByServer is still true
    fake.setBufferedAmount(0);
    await new Promise((r) => setTimeout(r, 60));
    expect(sock2.isPaused()).toBe(true);

    // Now send RESUME -> must resume and deliver next chunk
    handleTcpTunnelBinaryFrame(Buffer.from(packDaemonTcpTunnelFrame(52, TCP_TUNNEL_OP.RESUME)), fake.link);
    expect(sock2.isPaused()).toBe(false);
    serverSock2.write(Buffer.alloc(8 * 1024, 0x44));
    await vi.waitFor(() => expect(dataBytesFor(52)).toBe(24 * 1024));

    // Subcase 2b: RESUME while pausedByBackpressure is STILL active must NOT resume early
    fake.setBufferedAmount(TCP_TUNNEL_LIMITS.MAX_WS_BUFFERED_BYTES + 1024);
    serverSock2.write(Buffer.alloc(8 * 1024, 0x45));
    await vi.waitFor(() => expect(dataBytesFor(52)).toBe(32 * 1024));
    expect(sock2.isPaused()).toBe(true);

    handleTcpTunnelBinaryFrame(Buffer.from(packDaemonTcpTunnelFrame(52, TCP_TUNNEL_OP.PAUSE)), fake.link);
    handleTcpTunnelBinaryFrame(Buffer.from(packDaemonTcpTunnelFrame(52, TCP_TUNNEL_OP.RESUME)), fake.link);
    // pausedByBackpressure still above threshold -> must stay paused!
    expect(sock2.isPaused()).toBe(true);

    fake.setBufferedAmount(0);
    await vi.waitFor(() => expect(sock2.isPaused()).toBe(false), { timeout: 1000 });
  });
});
