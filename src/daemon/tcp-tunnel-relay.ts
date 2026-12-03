import net from 'node:net';
import {
  TCP_TUNNEL_DAEMON_MAGIC,
  TCP_TUNNEL_LIMITS,
  TCP_TUNNEL_OP,
  packDaemonTcpTunnelFrame,
  parseDaemonTcpTunnelFrame,
  parseDaemonTcpTunnelOpenPort,
} from '../../shared/local-tcp-tunnel.js';
import logger from '../util/logger.js';

export interface TcpTunnelLink {
  trySendBinary(data: Buffer): boolean;
  getWsBufferedAmount(): number;
}

const LOOPBACK_HOST = '127.0.0.1';
const BACKPRESSURE_RESUME_THRESHOLD = Math.floor(TCP_TUNNEL_LIMITS.MAX_WS_BUFFERED_BYTES / 2);
const BACKPRESSURE_POLL_MS = 20;
const CLIENT_CLOSE_LINGER_MS = 2_000;
const MAX_SOCKET_WRITE_QUEUE_BYTES = 4 * 1024 * 1024;

type DaemonTcpStream = {
  streamId: number;
  port: number;
  link: TcpTunnelLink;
  socket: net.Socket;
  connected: boolean;
  closed: boolean;
  closeSent: boolean;
  clientClosed: boolean;
  pausedByBackpressure: boolean;
  connectTimer?: ReturnType<typeof setTimeout>;
  drainTimer?: ReturnType<typeof setTimeout>;
  lingerTimer?: ReturnType<typeof setTimeout>;
};

const activeTunnelsByLink = new WeakMap<TcpTunnelLink, Map<number, DaemonTcpStream>>();

function getOrCreateLinkStreams(link: TcpTunnelLink): Map<number, DaemonTcpStream> {
  let map = activeTunnelsByLink.get(link);
  if (!map) {
    map = new Map();
    activeTunnelsByLink.set(link, map);
  }
  return map;
}

function clearStreamTimers(stream: DaemonTcpStream): void {
  if (stream.connectTimer) {
    clearTimeout(stream.connectTimer);
    stream.connectTimer = undefined;
  }
  if (stream.drainTimer) {
    clearTimeout(stream.drainTimer);
    stream.drainTimer = undefined;
  }
  if (stream.lingerTimer) {
    clearTimeout(stream.lingerTimer);
    stream.lingerTimer = undefined;
  }
}

function sendCloseOnce(stream: DaemonTcpStream): void {
  if (stream.closeSent) return;
  stream.closeSent = true;
  const frame = packDaemonTcpTunnelFrame(stream.streamId, TCP_TUNNEL_OP.CLOSE);
  stream.link.trySendBinary(Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength));
}

function finishStream(stream: DaemonTcpStream, notifyServer: boolean): void {
  if (stream.closed) return;
  stream.closed = true;
  clearStreamTimers(stream);
  const streams = activeTunnelsByLink.get(stream.link);
  if (streams?.get(stream.streamId) === stream) {
    streams.delete(stream.streamId);
  }
  if (notifyServer && !stream.clientClosed) {
    sendCloseOnce(stream);
  }
}

function scheduleBackpressureResume(stream: DaemonTcpStream): void {
  if (stream.closed || stream.drainTimer) return;
  const timer = setTimeout(() => {
    stream.drainTimer = undefined;
    if (stream.closed) return;
    if (stream.link.getWsBufferedAmount() < BACKPRESSURE_RESUME_THRESHOLD) {
      stream.pausedByBackpressure = false;
      try {
        stream.socket.resume();
      } catch {
        // ignore destroyed socket
      }
      return;
    }
    scheduleBackpressureResume(stream);
  }, BACKPRESSURE_POLL_MS);
  try {
    (timer as { unref?: () => void }).unref?.();
  } catch {
    // ignore
  }
  stream.drainTimer = timer;
}

function forwardSocketChunk(stream: DaemonTcpStream, chunk: Buffer): void {
  let offset = 0;
  while (offset < chunk.length && !stream.closed) {
    const end = Math.min(chunk.length, offset + TCP_TUNNEL_LIMITS.MAX_CHUNK_BYTES);
    const slice = chunk.subarray(offset, end);
    const frame = packDaemonTcpTunnelFrame(stream.streamId, TCP_TUNNEL_OP.DATA, slice);
    const sent = stream.link.trySendBinary(
      Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength),
    );
    if (!sent) {
      finishStream(stream, false);
      stream.socket.destroy();
      return;
    }
    offset = end;
  }

  if (
    !stream.closed &&
    !stream.pausedByBackpressure &&
    stream.link.getWsBufferedAmount() >= TCP_TUNNEL_LIMITS.MAX_WS_BUFFERED_BYTES
  ) {
    stream.pausedByBackpressure = true;
    try {
      stream.socket.pause();
    } catch {
      // ignore
    }
    scheduleBackpressureResume(stream);
  }
}

function openTcpStream(streamId: number, port: number, link: TcpTunnelLink): void {
  const streams = getOrCreateLinkStreams(link);
  if (streams.has(streamId)) {
    logger.debug({ streamId, port }, 'tcp-tunnel: duplicate streamId open ignored');
    return;
  }
  if (streams.size >= TCP_TUNNEL_LIMITS.MAX_STREAMS_PER_BRIDGE) {
    logger.warn({ streamId, port, active: streams.size }, 'tcp-tunnel: stream limit exceeded');
    const closeFrame = packDaemonTcpTunnelFrame(streamId, TCP_TUNNEL_OP.CLOSE);
    link.trySendBinary(Buffer.from(closeFrame.buffer, closeFrame.byteOffset, closeFrame.byteLength));
    return;
  }

  const socket = net.createConnection({
    host: LOOPBACK_HOST,
    port,
  });
  socket.setNoDelay(true);

  const stream: DaemonTcpStream = {
    streamId,
    port,
    link,
    socket,
    connected: false,
    closed: false,
    closeSent: false,
    clientClosed: false,
    pausedByBackpressure: false,
  };

  streams.set(streamId, stream);

  const connectTimer = setTimeout(() => {
    stream.connectTimer = undefined;
    if (stream.connected || stream.closed) return;
    logger.debug({ streamId, port }, 'tcp-tunnel: loopback connect timeout');
    finishStream(stream, true);
    socket.destroy();
  }, TCP_TUNNEL_LIMITS.CONNECT_TIMEOUT_MS);
  try {
    (connectTimer as { unref?: () => void }).unref?.();
  } catch {
    // ignore
  }
  stream.connectTimer = connectTimer;

  socket.on('connect', () => {
    stream.connected = true;
    if (stream.connectTimer) {
      clearTimeout(stream.connectTimer);
      stream.connectTimer = undefined;
    }
  });

  socket.on('data', (chunk: Buffer) => {
    if (stream.closed || chunk.length === 0) return;
    forwardSocketChunk(stream, chunk);
  });

  socket.on('error', (err) => {
    logger.debug({ streamId, port, err: err.message }, 'tcp-tunnel: loopback socket error');
    finishStream(stream, true);
    socket.destroy();
  });

  socket.on('close', () => {
    finishStream(stream, true);
  });
}

function writeStreamData(stream: DaemonTcpStream, payload: Uint8Array): void {
  if (stream.closed || stream.clientClosed) return;
  const limit = stream.connected
    ? MAX_SOCKET_WRITE_QUEUE_BYTES
    : TCP_TUNNEL_LIMITS.MAX_PENDING_CONNECT_BYTES;
  if (stream.socket.writableLength + payload.byteLength > limit) {
    logger.warn({ streamId: stream.streamId, port: stream.port }, 'tcp-tunnel: write buffer overflow');
    finishStream(stream, true);
    stream.socket.destroy();
    return;
  }
  try {
    stream.socket.write(Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength));
  } catch {
    finishStream(stream, true);
    stream.socket.destroy();
  }
}

function closeStreamFromClient(stream: DaemonTcpStream): void {
  if (stream.closed) return;
  stream.clientClosed = true;
  finishStream(stream, false);
  // Gracefully flush any already-queued client writes before sending TCP FIN.
  try {
    stream.socket.end();
  } catch {
    stream.socket.destroy();
    return;
  }
  const linger = setTimeout(() => {
    stream.lingerTimer = undefined;
    try {
      stream.socket.destroy();
    } catch {
      // ignore
    }
  }, CLIENT_CLOSE_LINGER_MS);
  try {
    (linger as { unref?: () => void }).unref?.();
  } catch {
    // ignore
  }
  stream.lingerTimer = linger;
}

/**
 * Handle an incoming binary frame on the daemon WebSocket link.
 * Returns `true` if the frame belongs to the L4 TCP tunnel protocol (magic 0x05),
 * `false` for all other frame types (such as 0x01 terminal frames).
 */
export function handleTcpTunnelBinaryFrame(data: Buffer, link: TcpTunnelLink): boolean {
  if (data.length === 0 || data[0] !== TCP_TUNNEL_DAEMON_MAGIC) {
    return false;
  }

  const parsed = parseDaemonTcpTunnelFrame(data);
  if (!parsed) {
    logger.debug({ byteLength: data.length }, 'tcp-tunnel: ignoring malformed daemon frame');
    return true;
  }

  if (parsed.op === TCP_TUNNEL_OP.OPEN) {
    const port = parseDaemonTcpTunnelOpenPort(parsed.payload);
    if (port === null) {
      const closeFrame = packDaemonTcpTunnelFrame(parsed.streamId, TCP_TUNNEL_OP.CLOSE);
      link.trySendBinary(Buffer.from(closeFrame.buffer, closeFrame.byteOffset, closeFrame.byteLength));
      return true;
    }
    openTcpStream(parsed.streamId, port, link);
    return true;
  }

  const streams = activeTunnelsByLink.get(link);
  const stream = streams?.get(parsed.streamId);
  if (!stream) {
    return true;
  }

  if (parsed.op === TCP_TUNNEL_OP.DATA) {
    writeStreamData(stream, parsed.payload);
    return true;
  }

  if (parsed.op === TCP_TUNNEL_OP.CLOSE) {
    closeStreamFromClient(stream);
    return true;
  }

  return true;
}

/** Destroy all active L4 TCP tunnel sockets when the daemon link disconnects or cycles. */
export function cleanupTcpTunnelsForLink(link: TcpTunnelLink): void {
  const streams = activeTunnelsByLink.get(link);
  if (!streams || streams.size === 0) return;

  for (const stream of [...streams.values()]) {
    stream.closed = true;
    clearStreamTimers(stream);
    try {
      stream.socket.destroy();
    } catch {
      // ignore
    }
  }
  streams.clear();
  activeTunnelsByLink.delete(link);
}

export function getActiveTcpTunnelCountForLink(link: TcpTunnelLink): number {
  return activeTunnelsByLink.get(link)?.size ?? 0;
}
